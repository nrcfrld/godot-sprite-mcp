#!/usr/bin/env bun
/**
 * Imports Kay Lousberg's CC0 KayKit packs (Adventurers 2.0, Skeletons 1.1, Character
 * Animations 1.1) into libraries/kaykit, a "rig3d" library for compose_character_3d:
 *
 * - every character on the shared 23-bone Rig_Medium, split into slot parts
 *   (body, arms, legs, head, headwear, cape, accessory) by mesh name;
 * - weapons/props for the hand slots (rigid, parented to handslot.r / handslot.l);
 * - the Rig_Medium animation sets (one glb per set, ~130 clips in total);
 * - for every part, the palette cells its UVs use with their mean colours, so a
 *   recolour request can name exactly what to change.
 *
 *   bun scripts/packs/kaykit.ts [--blender <path>]
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { blenderExecutable } from "../buildings/builder.ts";
import { CACHE, ROOT, writeJson } from "./common.ts";
import { downloadItch } from "./itch.ts";
import { cellSummary, copyAll, headRoles, inspectRigFiles, partRoles, snake, type InspectedMesh } from "./rig3d.ts";

const LIB = join(ROOT, "libraries", "kaykit");
const GRID = { cols: 8, rows: 4 };
const PACKS = {
  adventurers: { page: "https://kaylousberg.itch.io/kaykit-adventurers", upload: "15363167", dir: "KayKit_Adventurers_2.0_FREE" },
  skeletons: { page: "https://kaylousberg.itch.io/kaykit-skeletons", upload: "15363145", dir: "KayKit_Skeletons_1.1_FREE" },
  animations: { page: "https://kaylousberg.itch.io/kaykit-character-animations", upload: "15799903", dir: "KayKit_Character_Animations_1.1" },
} as const;

/** Mesh-name suffix -> slot. Everything else on a character becomes its "accessory" part. */
const SLOT_OF: Record<string, string> = {
  ArmLeft: "arms", ArmRight: "arms",
  LegLeft: "legs", LegRight: "legs",
  Body: "body",
  Head: "head", Jaw: "head", Eyes: "head",
  Hat: "headwear", Helmet: "headwear", HelmetVisor: "headwear", Hood: "headwear", Mask: "headwear",
  Cape: "cape", Cloak: "cape",
};
const SLOTS = [
  { id: "body", required: true },
  { id: "arms", required: true },
  { id: "legs", required: true },
  { id: "head", required: true },
  { id: "headwear" },
  { id: "cape" },
  { id: "accessory" },
  { id: "right_hand", bone: "handslot.r" },
  { id: "left_hand", bone: "handslot.l" },
];

/**
 * Hair/skin cells where the head landmarks guess wrong, checked by rendering every head with
 * test colours (null: no recolourable hair or skin).
 */
const ROLE_OVERRIDES: Record<string, { hair: number[]; skin: number[] } | null> = {
  rogue_hooded: { hair: [], skin: [0] }, // the hood covers hair and ears
};

async function packDir(pack: keyof typeof PACKS): Promise<string> {
  const { page, upload, dir } = PACKS[pack];
  const zip = join(CACHE, `kaykit-${pack}.zip`);
  if (!existsSync(zip)) await downloadItch(page, upload, zip);
  const out = join(CACHE, "kaykit", pack);
  if (!existsSync(join(out, dir))) {
    mkdirSync(out, { recursive: true });
    await Bun.$`unzip -q -o ${zip} -d ${out}`;
  }
  return join(out, dir);
}

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { blender: { type: "string" } } });
  const blender = blenderExecutable(values.blender);
  const [adv, skel, anim] = [await packDir("adventurers"), await packDir("skeletons"), await packDir("animations")];

  rmSync(LIB, { recursive: true, force: true });
  const assets = join(LIB, "assets");
  copyAll(join(adv, "Characters", "gltf"), join(assets, "characters"), (n) => n.endsWith(".glb"));
  copyAll(join(skel, "characters", "gltf"), join(assets, "characters"), (n) => n.endsWith(".glb"));
  copyAll(join(adv, "Textures"), join(assets, "textures"), (n) => n.endsWith(".png"));
  copyAll(join(skel, "texture"), join(assets, "textures"), (n) => n.endsWith(".png"));
  copyAll(join(anim, "Animations", "gltf", "Rig_Medium"), join(assets, "animations"), (n) => n.endsWith(".glb"));
  // Props are .gltf + .bin + texture; keep them together so the relative references resolve.
  copyAll(join(adv, "Assets", "gltf"), join(assets, "props"), (n) => /\.(gltf|bin|png)$/.test(n));
  copyAll(join(skel, "assets", "gltf"), join(assets, "props"), (n) => /\.(gltf|bin|png)$/.test(n));

  const characters = readdirSync(join(assets, "characters")).filter((n) => n.endsWith(".glb")).sort();
  const animations = readdirSync(join(assets, "animations")).filter((n) => n.endsWith(".glb")).sort();
  const props = readdirSync(join(assets, "props")).filter((n) => n.endsWith(".gltf")).sort();
  const reports = await inspectRigFiles(blender, [
    ...characters.map((n) => join(assets, "characters", n)),
    ...animations.map((n) => join(assets, "animations", n)),
    ...props.map((n) => join(assets, "props", n)),
  ], GRID, "kaykit");
  const report = (file: string) => reports.find((r) => r.file === file)!;
  const textureFor = (image: string | null) => {
    if (!image) return null;
    const name = image.replace(/\.png$/i, "");
    return existsSync(join(assets, "textures", `${name}.png`)) ? `textures/${name}.png` : null;
  };
  const cellsOf = cellSummary(assets, GRID);

  const parts: Record<string, Record<string, unknown>> = Object.fromEntries(SLOTS.map((s) => [s.id, {}]));
  for (const file of characters) {
    const r = report(file);
    if (r.armatures[0]?.name !== "Rig_Medium") throw new Error(`${file}: expected Rig_Medium, got ${r.armatures[0]?.name}`);
    const id = snake(basename(file, ".glb"));
    const bySlot = new Map<string, InspectedMesh[]>();
    for (const m of r.meshes) {
      if (m.name.startsWith("Icosphere")) continue; // pack helper object
      const slot = SLOT_OF[m.name.split("_").pop()!] ?? "accessory";
      bySlot.set(slot, [...(bySlot.get(slot) ?? []), m]);
    }
    const headMeshes = bySlot.get("head") ?? [];
    const headTexture = textureFor(headMeshes.find((m) => m.image)?.image ?? null);
    const bodyCells = new Set(r.meshes.filter((m) => !headMeshes.includes(m)).flatMap((m) => m.cells.filter(([, s]) => s >= 0.01).map(([c]) => c)));
    const roles = Object.hasOwn(ROLE_OVERRIDES, id) ? ROLE_OVERRIDES[id]! : headRoles(headMeshes, headTexture ? cellsOf.palette(headTexture) : null, bodyCells);
    for (const [slot, meshes] of bySlot) {
      const texture = textureFor(meshes.find((m) => m.image)?.image ?? null);
      const cells = cellsOf(meshes, texture);
      // Hair colour belongs to the head; skin shows on every part (hands, necks, bare legs).
      const own = roles && (slot === "head" ? roles : { hair: [], skin: roles.skin });
      parts[slot]![id] = { file: `characters/${file}`, objects: meshes.map((m) => m.name), texture, cells, roles: partRoles(own, cells) };
    }
  }
  for (const file of props) {
    const r = report(file);
    const meshes = r.meshes.filter((m) => !m.name.startsWith("Icosphere"));
    const texture = textureFor(meshes.find((m) => m.image)?.image ?? null);
    const entry = { file: `props/${file}`, objects: meshes.map((m) => m.name), texture, cells: cellsOf(meshes, texture) };
    const id = snake(basename(file, ".gltf"));
    parts.right_hand![id] = entry;
    parts.left_hand![id] = entry;
  }

  const animationSets: Record<string, { file: string; clips: { name: string; frames: number }[] }> = {};
  for (const file of animations) {
    const set = basename(file, ".glb").replace(/^Rig_Medium_/, "");
    animationSets[set] = {
      file: `animations/${file}`,
      clips: report(file).actions.filter((a) => a.name !== "T-Pose").map((a) => ({ name: a.name, frames: a.end - a.start + 1 })),
    };
  }

  writeJson(join(LIB, "manifest.json"), {
    kind: "rig3d",
    rig: "Rig_Medium",
    bones: report(characters[0]!).armatures[0]!.bones.slice().sort(),
    palette: { grid: [GRID.cols, GRID.rows] },
    slots: SLOTS,
    // Procedural headwear (hats, bandana, flower...) fitted to the head and held by its bone.
    procedural: { slot: "headwear", bone: "head", fit: "head" },
    defaults: {
      parts: { body: "knight", arms: "knight", legs: "knight", head: "knight" },
      animations: ["General", "MovementBasic"],
    },
    parts,
    animationSets,
  });
  writeJson(join(LIB, "assets", "credits.json"), {
    default: {
      title: "KayKit Adventurers 2.0, Skeletons 1.1 and Character Animations 1.1",
      authors: ["Kay Lousberg (kaylousberg.com)"],
      licenses: ["CC0"],
      urls: [PACKS.adventurers.page, PACKS.skeletons.page, PACKS.animations.page],
      changes: "parts recombined on the shared Rig_Medium skeleton and recoloured by palette tinting by godot-sprite-mcp",
    },
  });
  const count = (slot: string) => Object.keys(parts[slot]!).length;
  console.log(`kaykit: ${characters.length} characters, ${props.length} props, ${animations.length} animation sets (${
    Object.values(animationSets).reduce((n, s) => n + s.clips.length, 0)} clips); parts ${SLOTS.map((s) => `${s.id}=${count(s.id)}`).join(" ")}`);
}

await main();
