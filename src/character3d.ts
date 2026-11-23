/**
 * 3D characters: compose a rigged, animated GLB from a "rig3d" library (e.g. libraries/kaykit).
 *
 * A request picks one part per slot (body, arms, legs, head, headwear, cape, accessory,
 * right_hand, left_hand), optional colours and animation sets. Colours are applied here by
 * tinting the part's palette cells (gradient-preserving, integer maths) into a private copy
 * of its texture; Blender then binds every part to one skeleton, attaches the clips and
 * exports a single GLB (scripts/characters3d/compose_character.py).
 *
 * Optionally the same character is pre-rendered into a 2D sprite sheet: every chosen clip
 * from 4 or 8 directions under one fixed orthographic camera, with a matching normal-map
 * sheet and a Godot 4 SpriteFrames .tres (for 3D-looking characters in a 2D world).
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
import { buildSpriteFramesTres, godotResourcePath, type TresAnimation, type TresFrame } from "./tres.ts";

/** Largest sprite sheet side written (Godot handles up to 16384). */
export const MAX_SHEET_SIDE = 8192;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB");

const PartSchema = z.object({
  file: z.string(),
  objects: z.array(z.string()).min(1),
  texture: z.string().nullable(),
  cells: z.array(z.object({ cell: z.number().int().nonnegative(), share: z.number(), colour: hex })),
  /** Palette cells that are this character's hair / skin (detected at import). */
  roles: z.object({ hair: z.array(z.number().int()).optional(), skin: z.array(z.number().int()).optional() }).optional(),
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
  /** Slot that also offers the procedural headwear styles, fitted to the `fit` slot's meshes and held by `bone`. */
  procedural: z.object({ slot: z.string(), bone: z.string(), fit: z.string() }).optional(),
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

/**
 * Headwear generated in Blender (scripts/characters3d/headwear.py), sized to the chosen head so
 * it fits any character of any rig3d library. `color` is the default main colour.
 */
export const PROCEDURAL_HEADWEAR: Record<string, { color: string; description: string }> = {
  beanie: { color: "#b8322a", description: "knitted beanie with a turned-up cuff and a pompom" },
  straw_hat: { color: "#dcb866", description: "wide drooping straw hat with a ribbon band" },
  cap: { color: "#2f5fbf", description: "baseball-style cap with a front visor" },
  bandana: { color: "#c0392b", description: "cloth band around the forehead, knotted at the back" },
  crown: { color: "#e5b83a", description: "small metal crown with eight points" },
  witch_hat: { color: "#3d2b5c", description: "pointed hat with a bent tip, wide brim and gold band" },
  flower: { color: "#f28cb1", description: "flower tucked above the left ear" },
};

export function listCharacterParts(lib: RigLibrary) {
  const m = lib.manifest;
  const procedural = (slot: string) => m.procedural?.slot === slot
    ? Object.entries(PROCEDURAL_HEADWEAR).map(([id, h]) => ({ id, procedural: true, defaultColor: h.color, description: h.description }))
    : [];
  return {
    library: lib.id,
    kind: "rig3d",
    rig: m.rig,
    slots: m.slots.map((s) => ({
      id: s.id,
      required: !!s.required,
      default: m.defaults.parts[s.id] ?? null,
      parts: [
        ...Object.entries(m.parts[s.id] ?? {}).map(([id, p]) => ({ id, cells: p.cells, ...(p.roles ? { roles: p.roles } : {}) })),
        ...procedural(s.id),
      ],
    })),
    animationSets: Object.fromEntries(Object.entries(m.animationSets).map(([id, s]) => [id, s.clips.map((c) => c.name)])),
    defaultAnimations: m.defaults.animations,
    licenses: lib.credit?.licenses ?? [],
  };
}

export const ColourSchema = z.union([hex, z.object({ color: hex, cells: z.array(z.number().int().nonnegative()).min(1).optional() })]);

/** Request fields (also the MCP tool's input schema; descriptions are shown to MCP clients). */
export const Character3dShape = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/).describe("Base file name, e.g. 'villager_01'"),
  outputDir: z.string().min(1).describe("Destination folder, typically inside a Godot project (res:// paths are derived from project.godot)"),
  parts: z.record(z.string(), z.string().nullable()).optional()
    .describe("Slot id -> part id (see list_character_parts_3d), e.g. {\"head\":\"ranger\",\"headwear\":\"straw_hat\",\"right_hand\":\"sword_1handed\"}. " +
      "null removes an optional slot; omitted slots use the library defaults."),
  colors: z.record(z.string(), ColourSchema).optional()
    .describe("Slot id -> \"#rrggbb\" (tints the part's main palette cell; for procedural headwear: the hat colour) " +
      "or {color, cells} to tint specific palette cells (cells are listed per part)."),
  hairColor: hex.optional().describe("Recolour the head's hair (cells detected per head)"),
  skinColor: hex.optional().describe("Recolour skin on every part: face, ears, hands, neck"),
  animations: z.array(z.string()).optional().describe("Animation set ids to include (see list_character_parts_3d), or [\"all\"]. Default: the library's defaults."),
  preview: z.object({
    animation: z.string().describe("Clip name, e.g. Walking_A"),
    frames: z.number().int().min(1).max(32).default(8),
    size: z.number().int().min(64).max(1024).default(256),
  }).optional().describe("Also write <name>_preview.png, an animated PNG of one clip from a three-quarter view"),
  glb: z.boolean().default(true).describe("Write the rigged, animated <name>.glb (default true). Set false for a sprite sheet only."),
  look: z.enum(["crafted", "flat"]).default("crafted")
    .describe("crafted (default): matte/metal materials per palette cell and baked occlusion + crease definition in a real texture " +
      "(no plastic sheen); flat: the pack's original palette shading"),
  sheet: z.object({
    animations: z.array(z.string()).min(1).describe("Clip names from the selected animation sets; one sheet row per clip and direction"),
    directions: z.number().int().min(4).max(8).multipleOf(4).default(8).describe("4 (s, w, n, e) or 8 (s, sw, w, nw, n, ne, e, se)"),
    frames: z.number().int().min(1).max(32).default(8).describe("Frames sampled evenly across each clip"),
    size: z.number().int().min(32).max(1024).default(128).describe("Square frame size in pixels"),
    pixelsPerUnit: z.number().positive().max(2000).optional()
      .describe("Fixed scale in pixels per metre so all characters of a game match (feet at 85% of the frame; overflow is cropped and reported). " +
        "Omitted: fit this character into the frame and report the scale used."),
    elevation: z.number().min(0).max(80).default(30).describe("Camera angle above the horizon in degrees"),
    outline: z.number().min(0).max(8).default(1.5)
      .describe("Dark-brown outline width in sheet pixels (0 = none). Match your game: world-px line weight x the sheet's render scale"),
    normals: z.boolean().default(true).describe("Also write <name>_sheet_normal.png and wire it in as a CanvasTexture for 2D lights"),
    samples: z.number().int().min(1).max(256).default(16).describe("Cycles samples per frame (denoised)"),
  }).optional().describe("Pre-render the character into a 2D sprite sheet + normal sheet + Godot SpriteFrames .tres (3D characters in a 2D world)"),
});

export const Character3dInputSchema = Character3dShape
  .refine((v) => v.glb || v.sheet || v.preview, { message: "Nothing to output: set glb, sheet or preview" });
export type Character3dInput = z.input<typeof Character3dInputSchema>;

export interface ResolvedPart {
  slot: string;
  id: string;
  file: string;
  objects: string[];
  texture: string | null;
  bone: string | null;
  attach: "head" | "tail";
  /** Palette recolours, applied in order (explicit slot colours last, so they win). */
  tints: { color: string; cells: number[] }[];
  /** Procedural headwear: style, main colour and the slot whose meshes it is fitted to. */
  procedural: { style: string; color: string; fit: string } | null;
}

/** Validates a request against the library: parts per slot, colours and animation sets. */
export function resolveCharacter(
  lib: RigLibrary,
  input: Pick<Character3dInput, "parts" | "colors" | "animations" | "hairColor" | "skinColor">,
) {
  const m = lib.manifest;
  const slotIds = m.slots.map((s) => s.id);
  for (const key of [...Object.keys(input.parts ?? {}), ...Object.keys(input.colors ?? {})]) {
    if (!slotIds.includes(key)) throw new Error(`Unknown slot "${key}". Slots: ${slotIds.join(", ")}`);
  }
  const parts: ResolvedPart[] = [];
  let hairFound = false, skinFound = false;
  for (const slot of m.slots) {
    const requested = input.parts && Object.hasOwn(input.parts, slot.id) ? input.parts[slot.id]! : m.defaults.parts[slot.id] ?? null;
    const colour = input.colors && Object.hasOwn(input.colors, slot.id) ? input.colors[slot.id]! : null;
    if (requested === null) {
      if (slot.required) throw new Error(`Slot "${slot.id}" is required`);
      if (colour !== null) throw new Error(`Colour given for empty slot "${slot.id}"`);
      continue;
    }
    const part = own(m.parts[slot.id] ?? {}, requested);
    const style = !part && m.procedural?.slot === slot.id ? own(PROCEDURAL_HEADWEAR, requested) : undefined;
    if (style && m.procedural) {
      if (colour !== null && typeof colour !== "string") throw new Error(`Procedural "${requested}" takes a plain colour, not palette cells`);
      parts.push({
        slot: slot.id, id: requested, file: "", objects: [], texture: null,
        bone: m.procedural.bone, attach: "head", tints: [],
        procedural: { style: requested, color: (colour ?? style.color).toLowerCase(), fit: m.procedural.fit },
      });
      continue;
    }
    if (!part) {
      const available = [...Object.keys(m.parts[slot.id] ?? {}), ...(m.procedural?.slot === slot.id ? Object.keys(PROCEDURAL_HEADWEAR) : [])];
      throw new Error(`Unknown part "${requested}" for slot "${slot.id}". Available: ${available.join(", ")}`);
    }
    const tints: ResolvedPart["tints"] = [];
    if (input.skinColor && part.roles?.skin) {
      tints.push({ color: input.skinColor.toLowerCase(), cells: part.roles.skin });
      skinFound = true;
    }
    if (input.hairColor && part.roles?.hair) {
      tints.push({ color: input.hairColor.toLowerCase(), cells: part.roles.hair });
      hairFound = true;
    }
    if (colour !== null) {
      const spec = typeof colour === "string" ? { color: colour } : colour;
      const cells = spec.cells ?? (part.cells[0] ? [part.cells[0].cell] : []);
      const known = new Set(part.cells.map((c) => c.cell));
      const unknown = cells.filter((c) => !known.has(c));
      if (unknown.length) {
        throw new Error(`Part "${requested}" does not use palette cells ${unknown.join(", ")}; it uses ${[...known].join(", ")}`);
      }
      tints.push({ color: spec.color.toLowerCase(), cells });
    }
    if (tints.length && !part.texture) throw new Error(`Part "${requested}" in slot "${slot.id}" has no palette texture to recolour`);
    parts.push({
      slot: slot.id,
      id: requested,
      file: join(lib.root, "assets", part.file),
      objects: part.objects,
      texture: part.texture ? join(lib.root, "assets", part.texture) : null,
      bone: slot.bone ?? null,
      attach: slot.attach ?? "head",
      tints,
      procedural: null,
    });
  }
  if (input.hairColor && !hairFound) {
    throw new Error("hairColor: the chosen head has no hair to recolour (bald, skull or helmet); pick another head or headwear");
  }
  if (input.skinColor && !skinFound) {
    throw new Error("skinColor: none of the chosen parts has detected skin");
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
async function runBlender(blender: string, script: string, args: string[], timeoutMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const proc = Bun.spawn([blender, "--background", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", ...args], {
    stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL", ...(signal ? { signal } : {}),
  });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (proc.signalCode) {
    output.catch(() => {});
    if (signal?.aborted) throw new Error("Cancelled");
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
  /** Aborting kills Blender (MCP request cancellation). */
  signal?: AbortSignal;
}

/** Surface class of a palette cell, which sets how light reflects from it. */
export type CellMaterial = "skin" | "hair" | "metal" | "cloth";

/** Roughness / metallic per class (follows the Seasons of Home art bible's material table). */
export const MATERIALS: Record<CellMaterial, { roughness: number; metallic: number }> = {
  skin: { roughness: 0.82, metallic: 0 },
  hair: { roughness: 0.78, metallic: 0 },
  metal: { roughness: 0.42, metallic: 0.6 },
  cloth: { roughness: 0.92, metallic: 0 },
};

/** Hair/skin from the detected roles; low-saturation mid greys are metal (KayKit steel); the rest is matte cloth/leather. */
export function classifyCell(cell: number, colour: string, roles?: { hair?: number[]; skin?: number[] }): CellMaterial {
  if (roles?.skin?.includes(cell)) return "skin";
  if (roles?.hair?.includes(cell)) return "hair";
  const [r, g, b] = parseHex(colour);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const saturation = max === 0 ? 0 : (max - min) / max;
  if (saturation < 0.15 && max >= 0.35 * 255 && max <= 0.85 * 255) return "metal";
  return "cloth";
}

/**
 * glTF-style ORM map for a palette texture: every cell gets its class's roughness (G) and
 * metallic (B); R (occlusion) is left at 255 because occlusion is baked into the colour.
 */
export function materialMap(width: number, height: number, grid: [number, number], cells: { cell: number; colour: string }[], roles?: { hair?: number[]; skin?: number[] }): RgbaImage {
  const [cols, rows] = grid;
  const out = createImage(width, height);
  const cw = Math.floor(width / cols), ch = Math.floor(height / rows);
  const byCell = new Map(cells.map((c) => [c.cell, MATERIALS[classifyCell(c.cell, c.colour, roles)]]));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const cell = Math.min(rows - 1, Math.floor(y / ch)) * cols + Math.min(cols - 1, Math.floor(x / cw));
      const m = byCell.get(cell) ?? MATERIALS.cloth;
      out.data.set([255, Math.round(m.roughness * 255), Math.round(m.metallic * 255), 255], (y * width + x) * 4);
    }
  return out;
}

/** Godot animation-name friendly: "Walking_A" -> "walking_a". */
function snakeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Clips that read as cycles in a game loop; everything else (attacks, deaths, jumps...) plays once. */
const LOOPING = /(idle|walk|run|sprint|crouch|strafe|hold|sit|static|wheelchair|block|spin)/i;

export async function composeCharacter3d(lib: RigLibrary, raw: Character3dInput, opts: Character3dOptions) {
  const input = Character3dInputSchema.parse(raw);
  const { parts, animations } = resolveCharacter(lib, input);
  const selected = new Set(animations.flatMap((a) => a.clips.map((c) => c.name)));
  const setsText = animations.map((a) => a.set).join(", ");
  if (input.preview && !selected.has(input.preview.animation)) {
    throw new Error(`Preview animation "${input.preview.animation}" is not in the selected sets (${setsText})`);
  }
  if (input.sheet) {
    const missing = input.sheet.animations.filter((c) => !selected.has(c));
    if (missing.length) throw new Error(`Sheet animations not in the selected sets (${setsText}): ${missing.join(", ")}`);
    const clips = [...new Set(input.sheet.animations)];
    const [w, h] = [input.sheet.frames * input.sheet.size, clips.length * input.sheet.directions * input.sheet.size];
    if (w > MAX_SHEET_SIDE || h > MAX_SHEET_SIDE) {
      throw new Error(`Sprite sheet would be ${w}x${h} px (max ${MAX_SHEET_SIDE}); use fewer clips, frames or directions, or a smaller size`);
    }
    const names = clips.map(snakeName);
    if (new Set(names).size !== names.length) throw new Error("Sheet animation names collide after conversion to snake_case");
  }
  const work = mkdtempSync(join(tmpdir(), "character3d-"));
  try {
    // Private recoloured textures for tinted parts; untinted parts keep their original texture.
    const grid = lib.manifest.palette.grid as [number, number];
    const blenderParts = parts.map((p) => {
      if (p.procedural) return { slot: p.slot, procedural: p.procedural.style, color: p.procedural.color, fit: p.procedural.fit, bone: p.bone };
      let texture: string | null = null;
      let orm: string | null = null;
      if (p.texture && (p.tints.length || input.look === "crafted")) {
        let image = readPng(p.texture);
        for (const t of p.tints) image = tintCells(image, grid, t.cells, t.color);
        if (p.tints.length) {
          texture = join(work, `${p.slot}.png`);
          writePng(texture, image);
        }
        if (input.look === "crafted") {
          const source = lib.manifest.parts[p.slot]![p.id]!;
          orm = join(work, `${p.slot}_orm.png`);
          writePng(orm, materialMap(image.width, image.height, grid, source.cells, source.roles));
        }
      }
      return { slot: p.slot, file: p.file, objects: p.objects, texture, orm, bone: p.bone, attach: p.attach };
    });
    const glb = join(work, `${input.name}.glb`);
    const spec = {
      parts: blenderParts,
      look: input.look,
      bake_dir: join(work, "bake"),
      animations: animations.map((a) => ({ file: a.file, clips: a.clips.map((c) => c.name) })),
      out: input.glb ? glb : null,
      sheet: input.sheet ? {
        clips: [...new Set(input.sheet.animations)],
        directions: input.sheet.directions,
        frames: input.sheet.frames,
        size: input.sheet.size,
        elevation: input.sheet.elevation,
        outline: input.sheet.outline,
        normals: input.sheet.normals,
        samples: input.sheet.samples,
        pixels_per_unit: input.sheet.pixelsPerUnit ?? null,
        dir: join(work, "sheet"),
      } : null,
      preview: input.preview ? { dir: join(work, "frames"), action: input.preview.animation, frames: input.preview.frames, size: input.preview.size } : null,
    };
    writeFileSync(join(work, "spec.json"), JSON.stringify(spec, null, 1));
    const script = resolve(import.meta.dir, "..", "scripts", "characters3d", "compose_character.py");
    await runBlender(opts.blender, script, [join(work, "spec.json")], opts.timeoutMs ?? 1_800_000, opts.signal);

    const outputDir = resolve(input.outputDir);
    mkdirSync(outputDir, { recursive: true });
    const glbPath = input.glb ? join(outputDir, `${input.name}.glb`) : null;
    if (glbPath) copyFileSync(glb, glbPath);
    const sheet = input.sheet ? writeSheet(join(work, "sheet"), outputDir, input.name) : null;
    let previewPath: string | null = null;
    if (input.preview) {
      const dir = join(work, "frames");
      const frames = readdirSync(dir).filter((f) => f.endsWith(".png")).sort().map((f) => readPng(join(dir, f)));
      previewPath = join(outputDir, `${input.name}_preview.png`);
      writeFileSync(previewPath, encodeApng(frames.map(onBackdrop), Math.min(12, input.preview.frames)));
    }
    let creditsPath: string | null = null;
    const outputs = [glbPath ? `${input.name}.glb` : null, sheet ? `${input.name}_sheet.png` : null].filter((o): o is string => !!o);
    if (lib.credit && outputs.length) {
      // Procedural headwear is generated by this tool, not taken from the pack.
      const credits = groupCredits(parts.filter((p) => !p.procedural).map((p) => ({
        part: `${p.slot}/${p.id}`,
        credit: lib.credit!,
        modified: `${p.tints.length ? `recoloured (${p.tints.map((t) => t.color).join(", ")}) and ` : ""}combined into ${outputs.join(" and ")}`,
      })));
      creditsPath = join(outputDir, `${input.name}_CREDITS.md`);
      writeFileSync(creditsPath, buildCreditsMarkdown(input.name, outputs.join(", "), credits));
    }
    const hash = createHash("sha256");
    for (const file of [glbPath, sheet?.sheetPath, sheet?.normalPath]) if (file) hash.update(readFileSync(file));
    return {
      library: lib.id,
      glbPath,
      ...(sheet ? { sheet } : {}),
      previewPath,
      creditsPath,
      parts: parts.map((p) => ({
        slot: p.slot,
        part: p.id,
        ...(p.procedural ? { procedural: true, color: p.procedural.color } : {}),
        ...(p.tints.length ? { recolours: p.tints } : {}),
      })),
      animations: animations.flatMap((a) => a.clips.map((c) => c.name)),
      animationSets: animations.map((a) => a.set),
      licenses: lib.credit?.licenses ?? [],
      /** Over the GLB and sheet PNGs, in that order. */
      sha256: hash.digest("hex"),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const SheetMetaSchema = z.object({
  size: z.number().int(),
  directions: z.array(z.string()),
  clips: z.record(z.string(), z.object({ seconds: z.number(), frames: z.number().int() })),
  anchor: z.array(z.number()).length(2),
  pixels_per_unit: z.number(),
  cropped: z.boolean(),
});

/**
 * Packs the rendered frames into `<name>_sheet.png` (one row per clip and direction, one
 * column per frame), the matching `<name>_sheet_normal.png`, and `<name>_frames.tres` with
 * animations named `<clip>_<direction>` (e.g. walking_a_sw).
 */
function writeSheet(dir: string, outputDir: string, name: string) {
  const meta = SheetMetaSchema.parse(JSON.parse(readFileSync(join(dir, "sheet.json"), "utf8")));
  const px = meta.size;
  const clips = Object.entries(meta.clips);
  const cols = Math.max(...clips.map(([, c]) => c.frames));
  const rows = clips.length * meta.directions.length;
  const hasNormals = existsSync(join(dir, `normal__${clips[0]![0]}__${meta.directions[0]}__00.png`));
  const colour = createImage(cols * px, rows * px);
  const normal = hasNormals ? createImage(cols * px, rows * px) : null;
  const blit = (dst: RgbaImage, file: string, x0: number, y0: number) => {
    const src = readPng(join(dir, file));
    if (src.width !== px || src.height !== px) throw new Error(`${file}: expected ${px}x${px}, got ${src.width}x${src.height}`);
    for (let y = 0; y < px; y++) dst.data.set(src.data.subarray(y * px * 4, (y + 1) * px * 4), ((y0 + y) * dst.width + x0) * 4);
  };
  const frames: TresFrame[] = [];
  const tresAnimations: TresAnimation[] = [];
  const animations: { name: string; clip: string; direction: string; frames: number; fps: number; loop: boolean }[] = [];
  let row = 0;
  for (const [clip, info] of clips) {
    // Frames are sampled over [start, end) so a looping clip does not repeat its first pose.
    const fps = Math.round((info.frames / Math.max(info.seconds, 1e-6)) * 100) / 100;
    const loop = LOOPING.test(clip);
    for (const direction of meta.directions) {
      const indices: number[] = [];
      for (let i = 0; i < info.frames; i++) {
        const file = `${clip}__${direction}__${String(i).padStart(2, "0")}.png`;
        blit(colour, file, i * px, row * px);
        if (normal) blit(normal, `normal__${file}`, i * px, row * px);
        indices.push(frames.length);
        frames.push({ x: i * px, y: row * px, w: px, h: px });
      }
      const animName = `${snakeName(clip)}_${direction}`;
      tresAnimations.push({ name: animName, fps, loop, frames: indices });
      animations.push({ name: animName, clip, direction, frames: info.frames, fps, loop });
      row++;
    }
  }
  const sheetPath = join(outputDir, `${name}_sheet.png`);
  writePng(sheetPath, colour);
  const normalPath = normal ? join(outputDir, `${name}_sheet_normal.png`) : null;
  if (normal && normalPath) writePng(normalPath, normal);
  const tresPath = join(outputDir, `${name}_frames.tres`);
  writeFileSync(tresPath, buildSpriteFramesTres({
    texturePath: godotResourcePath(sheetPath, outputDir),
    ...(normalPath ? { normalPath: godotResourcePath(normalPath, outputDir), filter: "linear" as const } : {}),
    frames,
    animations: tresAnimations,
  }));
  const [ax, ay] = meta.anchor as [number, number];
  return {
    sheetPath,
    normalPath,
    tresPath,
    frameSize: [px, px],
    directions: meta.directions,
    animations,
    /** Pixel in each frame where the character's feet (the rig origin) are. */
    anchor: [ax, ay],
    /** AnimatedSprite2D.offset (centered = true) that puts the feet on the node's position. */
    offset: [Math.round(px / 2 - ax), Math.round(px / 2 - ay)],
    /** Scale used; pass it as sheet.pixelsPerUnit for other characters to match sizes. */
    pixelsPerUnit: meta.pixels_per_unit,
    /** True when a fixed pixelsPerUnit cut off part of a pose (raise size or lower the scale). */
    cropped: meta.cropped,
  };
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
