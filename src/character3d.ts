/**
 * 3D characters: compose a rigged, animated GLB from a "rig3d" library (e.g. libraries/kaykit).
 *
 * A request picks one part per slot (body, arms, legs, head, headwear, cape, accessory,
 * right_hand, left_hand), optional colours and animation sets. Colours are applied here by
 * tinting the part's palette cells (gradient-preserving, integer maths) into a private copy
 * of its texture; Blender then binds every part to one skeleton, attaches the clips and
 * exports a single GLB (scripts/characters3d/compose_character.py).
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { encodeApng } from "./apng.ts";
import { CreditsFileSchema, formatZodError, libraryDir, libraryKind, own, readJson, type Credit } from "./config.ts";
import { createImage, parseHex, readPng, writePng, type RgbaImage } from "./image.ts";
import { luma } from "./palette.ts";
import { buildCreditsMarkdown, groupCredits } from "./sprite.ts";

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB");

const PartSchema = z.object({
  file: z.string(),
  objects: z.array(z.string()).min(1),
  texture: z.string().nullable(),
  cells: z.array(z.object({ cell: z.number().int().nonnegative(), share: z.number(), colour: hex })),
});

export const RigManifestSchema = z.object({
  kind: z.literal("rig3d"),
  rig: z.string(),
  bones: z.array(z.string()),
  palette: z.object({ grid: z.array(z.number().int().positive()).length(2) }),
  slots: z.array(z.object({
    id: z.string(),
    required: z.boolean().optional(),
    /** Props: bone they are held by, at the bone's origin ("head") or end ("tail"). */
    bone: z.string().optional(),
    attach: z.enum(["head", "tail"]).optional(),
  })),
  defaults: z.object({ parts: z.record(z.string(), z.string()), animations: z.array(z.string()) }),
  parts: z.record(z.string(), z.record(z.string(), PartSchema)),
  animationSets: z.record(z.string(), z.object({ file: z.string(), clips: z.array(z.object({ name: z.string(), frames: z.number().int() })) })),
});

export type RigManifest = z.infer<typeof RigManifestSchema>;

export interface RigLibrary {
  id: string;
  root: string;
  manifest: RigManifest;
  credit: Credit | null;
}

export function openRigLibrary(root: string, library: string): RigLibrary {
  const dir = libraryDir(root, library);
  if (libraryKind(root, library) !== "rig3d") throw new Error(`Library "${library}" is not a 3D character library`);
  const path = join(dir, "manifest.json");
  const parsed = RigManifestSchema.safeParse(readJson(path));
  if (!parsed.success) throw formatZodError(path, parsed.error);
  const creditsPath = join(dir, "assets", "credits.json");
  const credit = existsSync(creditsPath) ? (CreditsFileSchema.parse(readJson(creditsPath)).default ?? null) : null;
  return { id: library, root: dir, manifest: parsed.data, credit };
}

export function listCharacterParts(lib: RigLibrary) {
  const m = lib.manifest;
  return {
    library: lib.id,
    kind: "rig3d",
    rig: m.rig,
    slots: m.slots.map((s) => ({
      id: s.id,
      required: !!s.required,
      default: m.defaults.parts[s.id] ?? null,
      parts: Object.entries(m.parts[s.id] ?? {}).map(([id, p]) => ({ id, cells: p.cells })),
    })),
    animationSets: Object.fromEntries(Object.entries(m.animationSets).map(([id, s]) => [id, s.clips.map((c) => c.name)])),
    defaultAnimations: m.defaults.animations,
    licenses: lib.credit?.licenses ?? [],
  };
}

export const ColourSchema = z.union([hex, z.object({ color: hex, cells: z.array(z.number().int().nonnegative()).min(1).optional() })]);

export const Character3dInputSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/),
  outputDir: z.string().min(1),
  /** slot -> part id; null removes an optional slot. Omitted slots use the library defaults. */
  parts: z.record(z.string(), z.string().nullable()).optional(),
  /** slot -> colour. A plain colour tints the part's main palette cell; `cells` picks cells explicitly. */
  colors: z.record(z.string(), ColourSchema).optional(),
  /** Animation set ids (see listCharacterParts), or ["all"]. */
  animations: z.array(z.string()).optional(),
  preview: z.object({
    animation: z.string(),
    frames: z.number().int().min(1).max(32).default(8),
    size: z.number().int().min(64).max(1024).default(256),
  }).optional(),
});
export type Character3dInput = z.input<typeof Character3dInputSchema>;

export interface ResolvedPart {
  slot: string;
  id: string;
  file: string;
  objects: string[];
  texture: string | null;
  bone: string | null;
  attach: "head" | "tail";
  tint: { color: string; cells: number[] } | null;
}

/** Validates a request against the library: parts per slot, colours and animation sets. */
export function resolveCharacter(lib: RigLibrary, input: Pick<Character3dInput, "parts" | "colors" | "animations">) {
  const m = lib.manifest;
  const slotIds = m.slots.map((s) => s.id);
  for (const key of [...Object.keys(input.parts ?? {}), ...Object.keys(input.colors ?? {})]) {
    if (!slotIds.includes(key)) throw new Error(`Unknown slot "${key}". Slots: ${slotIds.join(", ")}`);
  }
  const parts: ResolvedPart[] = [];
  for (const slot of m.slots) {
    const requested = input.parts && Object.hasOwn(input.parts, slot.id) ? input.parts[slot.id]! : m.defaults.parts[slot.id] ?? null;
    if (requested === null) {
      if (slot.required) throw new Error(`Slot "${slot.id}" is required`);
      if (input.colors && Object.hasOwn(input.colors, slot.id)) throw new Error(`Colour given for empty slot "${slot.id}"`);
      continue;
    }
    const part = own(m.parts[slot.id] ?? {}, requested);
    if (!part) {
      throw new Error(`Unknown part "${requested}" for slot "${slot.id}". Available: ${Object.keys(m.parts[slot.id] ?? {}).join(", ")}`);
    }
    let tint: ResolvedPart["tint"] = null;
    const colour = input.colors && Object.hasOwn(input.colors, slot.id) ? input.colors[slot.id]! : null;
    if (colour !== null) {
      if (!part.texture) throw new Error(`Part "${requested}" in slot "${slot.id}" has no palette texture to recolour`);
      const spec = typeof colour === "string" ? { color: colour } : colour;
      const cells = spec.cells ?? (part.cells[0] ? [part.cells[0].cell] : []);
      const known = new Set(part.cells.map((c) => c.cell));
      const unknown = cells.filter((c) => !known.has(c));
      if (unknown.length) {
        throw new Error(`Part "${requested}" does not use palette cells ${unknown.join(", ")}; it uses ${[...known].join(", ")}`);
      }
      tint = { color: spec.color.toLowerCase(), cells };
    }
    parts.push({
      slot: slot.id,
      id: requested,
      file: join(lib.root, "assets", part.file),
      objects: part.objects,
      texture: part.texture ? join(lib.root, "assets", part.texture) : null,
      bone: slot.bone ?? null,
      attach: slot.attach ?? "head",
      tint,
    });
  }
  const sets = input.animations?.includes("all") ? Object.keys(m.animationSets) : input.animations ?? m.defaults.animations;
  for (const s of sets) {
    if (!Object.hasOwn(m.animationSets, s)) throw new Error(`Unknown animation set "${s}". Sets: ${Object.keys(m.animationSets).join(", ")}`);
  }
  const animations = [...new Set(sets)].map((s) => ({ set: s, file: join(lib.root, "assets", m.animationSets[s]!.file), clips: m.animationSets[s]!.clips }));
  return { parts, animations };
}

/**
 * Tints palette cells towards `color`, keeping each pixel's brightness relative to the cell's
 * mean so the swatch's light-to-dark gradient (and therefore the shading) survives.
 */
export function tintCells(texture: RgbaImage, grid: [number, number], cells: number[], color: string): RgbaImage {
  const [cols, rows] = grid;
  const out = createImage(texture.width, texture.height);
  out.data.set(texture.data);
  const target = parseHex(color);
  const cw = Math.floor(texture.width / cols);
  const ch = Math.floor(texture.height / rows);
  for (const cell of cells) {
    const x0 = (cell % cols) * cw;
    const y0 = Math.floor(cell / cols) * ch;
    let sum = 0;
    for (let y = y0; y < y0 + ch; y++)
      for (let x = x0; x < x0 + cw; x++) {
        const i = (y * texture.width + x) * 4;
        sum += luma(texture.data[i]!, texture.data[i + 1]!, texture.data[i + 2]!);
      }
    const mean = Math.max(1, Math.round(sum / (cw * ch)));
    for (let y = y0; y < y0 + ch; y++)
      for (let x = x0; x < x0 + cw; x++) {
        const i = (y * texture.width + x) * 4;
        const l = luma(texture.data[i]!, texture.data[i + 1]!, texture.data[i + 2]!);
        for (let c = 0; c < 3; c++) out.data[i + c] = Math.min(255, Math.round((target[c]! * l) / mean));
      }
  }
  return out;
}

/** Runs Blender; resolves with stdout, rejects with the tail of stderr. */
async function runBlender(blender: string, script: string, args: string[], timeoutMs: number) {
  const proc = Bun.spawn([blender, "--background", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", ...args], {
    stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL",
  });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (proc.signalCode === "SIGKILL") {
    output.catch(() => {});
    throw new Error(`Blender did not finish within ${timeoutMs} ms`);
  }
  const [stdout, stderr] = await output;
  if (code !== 0) {
    const reason = /COMPOSE_ERROR: (.+)$/m.exec(stdout + stderr)?.[1];
    throw new Error(reason ?? (stderr || stdout).trim().slice(-3000));
  }
  return stdout;
}

export interface Character3dOptions {
  blender: string;
  timeoutMs?: number;
}

export async function composeCharacter3d(lib: RigLibrary, raw: Character3dInput, opts: Character3dOptions) {
  const input = Character3dInputSchema.parse(raw);
  const { parts, animations } = resolveCharacter(lib, input);
  if (input.preview && !animations.some((a) => a.clips.some((c) => c.name === input.preview!.animation))) {
    throw new Error(`Preview animation "${input.preview.animation}" is not in the selected sets (${animations.map((a) => a.set).join(", ")})`);
  }
  const work = mkdtempSync(join(tmpdir(), "character3d-"));
  try {
    // Private recoloured textures for tinted parts; untinted parts keep their original texture.
    const grid = lib.manifest.palette.grid as [number, number];
    const blenderParts = parts.map((p) => {
      let texture = p.texture;
      if (p.tint && p.texture) {
        texture = join(work, `${p.slot}.png`);
        writePng(texture, tintCells(readPng(p.texture), grid, p.tint.cells, p.tint.color));
      }
      return { slot: p.slot, file: p.file, objects: p.objects, texture: p.tint ? texture : null, bone: p.bone, attach: p.attach };
    });
    const glb = join(work, `${input.name}.glb`);
    const spec = {
      parts: blenderParts,
      animations: animations.map((a) => ({ file: a.file, clips: a.clips.map((c) => c.name) })),
      out: glb,
      preview: input.preview ? { dir: join(work, "frames"), action: input.preview.animation, frames: input.preview.frames, size: input.preview.size } : null,
    };
    writeFileSync(join(work, "spec.json"), JSON.stringify(spec, null, 1));
    const script = resolve(import.meta.dir, "..", "scripts", "characters3d", "compose_character.py");
    await runBlender(opts.blender, script, [join(work, "spec.json")], opts.timeoutMs ?? 600_000);

    const outputDir = resolve(input.outputDir);
    mkdirSync(outputDir, { recursive: true });
    const glbPath = join(outputDir, `${input.name}.glb`);
    copyFileSync(glb, glbPath);
    let previewPath: string | null = null;
    if (input.preview) {
      const dir = join(work, "frames");
      const frames = readdirSync(dir).filter((f) => f.endsWith(".png")).sort().map((f) => readPng(join(dir, f)));
      previewPath = join(outputDir, `${input.name}_preview.png`);
      writeFileSync(previewPath, encodeApng(frames.map(onBackdrop), Math.min(12, input.preview.frames)));
    }
    let creditsPath: string | null = null;
    if (lib.credit) {
      const credits = groupCredits(parts.map((p) => ({
        part: `${p.slot}/${p.id}`,
        credit: lib.credit!,
        modified: p.tint ? `recoloured (${p.tint.color}) and combined into ${input.name}.glb` : `combined into ${input.name}.glb`,
      })));
      creditsPath = join(outputDir, `${input.name}_CREDITS.md`);
      writeFileSync(creditsPath, buildCreditsMarkdown(input.name, `${input.name}.glb`, credits));
    }
    const bytes = readFileSync(glbPath);
    return {
      library: lib.id,
      glbPath,
      previewPath,
      creditsPath,
      parts: parts.map((p) => ({ slot: p.slot, part: p.id, ...(p.tint ? { color: p.tint.color, cells: p.tint.cells } : {}) })),
      animations: animations.flatMap((a) => a.clips.map((c) => c.name)),
      animationSets: animations.map((a) => a.set),
      licenses: lib.credit?.licenses ?? [],
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Composites a transparent preview frame over a neutral backdrop (APNG frames are opaque). */
function onBackdrop(frame: RgbaImage): RgbaImage {
  const out = createImage(frame.width, frame.height);
  for (let i = 0; i < frame.data.length; i += 4) {
    const a = frame.data[i + 3]!;
    for (let c = 0; c < 3; c++) out.data[i + c] = Math.round((frame.data[i + c]! * a + [36, 40, 48][c]! * (255 - a)) / 255);
    out.data[i + 3] = 255;
  }
  return out;
}
