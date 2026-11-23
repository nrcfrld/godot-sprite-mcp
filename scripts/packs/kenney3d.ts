#!/usr/bin/env bun
/**
 * Imports Kenney's CC0 "Mini Characters" pack into libraries/kenney_mini, a "rig3d" library:
 * 24 characters on one 7-bone rig (body + head parts), hand props held at the end of the
 * arm bones, and the 32 clips embedded in every character file, grouped into sets.
 *
 *   bun scripts/packs/kenney3d.ts [--blender <path>]
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { blenderExecutable } from "../buildings/builder.ts";
import { CACHE, ROOT, writeJson } from "./common.ts";
import { cellSummary, copyAll, headRoles, inspectRigFiles, partRoles, snake } from "./rig3d.ts";

const LIB = join(ROOT, "libraries", "kenney_mini");
const PAGE = "https://kenney.nl/assets/mini-characters";
const GRID = { cols: 16, rows: 4 };
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/** Kenney serves a signed link from /download-link/<id> to browser-like requests. */
async function downloadKenney(page: string, dest: string) {
  const html = await (await fetch(page, { headers: { "user-agent": UA } })).text();
  const id = /download-id='([0-9a-f]+)'/.exec(html)?.[1];
  if (!id) throw new Error(`No download id on ${page}`);
  const res = await fetch(`https://kenney.nl/download-link/${id}`, { headers: { "user-agent": UA, referer: page } });
  const url = ((await res.json()) as { url?: string }).url;
  if (!url) throw new Error(`Kenney gave no download URL for ${page}`);
  mkdirSync(dirname(dest), { recursive: true });
  await Bun.write(`${dest}.part`, await fetch(url, { headers: { "user-agent": UA } }));
  renameSync(`${dest}.part`, dest);
}

// Every character file embeds the same 32 clips; group them for selection.
const SETS: Record<string, (clip: string) => boolean> = {
  Movement: (c) => ["idle", "walk", "sprint", "jump", "fall", "crouch", "static"].includes(c),
  Combat: (c) => c.startsWith("attack-") || c.startsWith("holding-") || c === "die",
  Interaction: (c) => c.startsWith("interact-") || c.startsWith("emote-") || ["pick-up", "sit", "drive"].includes(c),
  Wheelchair: (c) => c.startsWith("wheelchair-"),
};
/**
 * Hair/skin cells where the head landmarks guess wrong (helmets, caps, hidden faces), checked
 * by rendering every head with test colours (null: no recolourable hair or skin).
 */
const ROLE_OVERRIDES: Record<string, { hair: number[]; skin: number[] } | null> = {
  female_c: { hair: [51], skin: [33] },
  knight: null, // closed helmet
  male_c: { hair: [], skin: [37] }, // police cap
  robot: null,
  soldier: { hair: [], skin: [37] }, // helmet
  worker: { hair: [], skin: [35] }, // hard hat
};

// Props that make sense in a hand (accessibility aids that are worn are left out for now).
const HAND_PROP = /^(weapon-|shield-|item-|aid-cane|aid-crutch)/;

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { blender: { type: "string" } } });
  const blender = blenderExecutable(values.blender);
  const zip = join(CACHE, "kenney-mini-characters.zip");
  if (!existsSync(zip)) await downloadKenney(PAGE, zip);
  const src = join(CACHE, "kenney_mini");
  if (!existsSync(join(src, "Models"))) {
    mkdirSync(src, { recursive: true });
    await Bun.$`unzip -q -o ${zip} -d ${src}`;
  }
  const glb = join(src, "Models", "GLB format");

  rmSync(LIB, { recursive: true, force: true });
  const assets = join(LIB, "assets");
  copyAll(glb, join(assets, "characters"), (n) => n.startsWith("character-") && n.endsWith(".glb"));
  copyAll(glb, join(assets, "props"), (n) => HAND_PROP.test(n) && n.endsWith(".glb"));
  copyAll(join(glb, "Textures"), join(assets, "textures"), (n) => n.endsWith(".png"));
  // The GLBs reference Textures/colormap.png next to them; keep that layout for both folders.
  for (const dir of ["characters", "props"]) copyAll(join(glb, "Textures"), join(assets, dir, "Textures"), (n) => n.endsWith(".png"));

  const characters = readdirSync(join(assets, "characters")).filter((n) => n.endsWith(".glb")).sort();
  const props = readdirSync(join(assets, "props")).filter((n) => n.endsWith(".glb")).sort();
  const reports = await inspectRigFiles(blender, [
    ...characters.map((n) => join(assets, "characters", n)),
    ...props.map((n) => join(assets, "props", n)),
  ], GRID, "kenney_mini");
  const report = (file: string) => reports.find((r) => r.file === file)!;
  const cellsOf = cellSummary(assets, GRID);
  const texture = "textures/colormap.png";

  const parts: Record<string, Record<string, unknown>> = { body: {}, head: {}, headwear: {}, right_hand: {}, left_hand: {} };
  let bones: string[] | null = null;
  for (const file of characters) {
    const r = report(file);
    const rigBones = r.armatures[0]?.bones.slice().sort();
    if (!rigBones) throw new Error(`${file}: no armature`);
    bones ??= rigBones;
    if (rigBones.join() !== bones.join()) throw new Error(`${file}: bones differ from the shared rig`);
    const id = snake(basename(file, ".glb").replace(/^character-/, ""));
    const bodyCells = new Set(r.meshes.filter((m) => m.name === "body-mesh").flatMap((m) => m.cells.filter(([, s]) => s >= 0.01).map(([c]) => c)));
    const roles = Object.hasOwn(ROLE_OVERRIDES, id) ? ROLE_OVERRIDES[id]! : headRoles(r.meshes.filter((m) => m.name === "head-mesh"), cellsOf.palette(texture), bodyCells);
    for (const slot of ["body", "head"]) {
      const meshes = r.meshes.filter((m) => m.name === `${slot}-mesh`);
      if (!meshes.length) continue;
      const cells = cellsOf(meshes, texture);
      const own = roles && (slot === "head" ? roles : { hair: [], skin: roles.skin });
      parts[slot]![id] = { file: `characters/${file}`, objects: meshes.map((m) => m.name), texture, cells, roles: partRoles(own, cells) };
    }
  }
  for (const file of props) {
    const meshes = report(file).meshes.filter((m) => !m.name.startsWith("Icosphere"));
    const entry = { file: `props/${file}`, objects: meshes.map((m) => m.name), texture, cells: cellsOf(meshes, texture) };
    const id = snake(basename(file, ".glb"));
    parts.right_hand![id] = entry;
    parts.left_hand![id] = entry;
  }

  const clips = report(characters[0]!).actions;
  const animationSets = Object.fromEntries(Object.entries(SETS).map(([set, belongs]) => [set, {
    file: `characters/${characters[0]}`,
    clips: clips.filter((a) => belongs(a.name)).map((a) => ({ name: a.name, frames: a.end - a.start + 1 })),
  }]));
  const grouped = Object.values(animationSets).reduce((n, s) => n + s.clips.length, 0);
  if (grouped !== clips.length) throw new Error(`${clips.length - grouped} clips are not in any animation set`);

  writeJson(join(LIB, "manifest.json"), {
    kind: "rig3d",
    rig: "kenney-mini",
    bones,
    palette: { grid: [GRID.cols, GRID.rows] },
    slots: [
      { id: "body", required: true },
      { id: "head", required: true },
      { id: "headwear" },
      { id: "right_hand", bone: "arm-right", attach: "tail" },
      { id: "left_hand", bone: "arm-left", attach: "tail" },
    ],
    procedural: { slot: "headwear", bone: "head", fit: "head" },
    defaults: { parts: { body: "male_a", head: "male_a" }, animations: ["Movement"] },
    parts,
    animationSets,
  });
  writeJson(join(assets, "credits.json"), {
    default: {
      title: "Mini Characters",
      authors: ["Kenney (kenney.nl)"],
      licenses: ["CC0"],
      urls: [PAGE],
      changes: "parts recombined on the shared rig and recoloured by palette tinting by godot-sprite-mcp",
    },
  });
  console.log(`kenney_mini: ${characters.length} characters, ${props.length} props, ${clips.length} clips in ${Object.keys(SETS).length} sets`);
}

await main();
