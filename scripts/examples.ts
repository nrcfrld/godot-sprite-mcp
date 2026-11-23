#!/usr/bin/env bun
/**
 * Regenerates the example outputs shown in README.md (docs/examples/). Every image comes
 * from the same calls an MCP client makes, so the README stays honest:
 *
 *   bun run examples [--skip-3d]
 *
 * The 3D character examples need Blender (pinned version, see AGENTS.md); --skip-3d keeps the
 * ones already in docs/examples.
 *
 * Animated previews are APNG (animated PNG), which GitHub renders inline.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { encodeApng } from "../src/apng.ts";
import { composeCharacter3d, openRigLibrary, type Character3dInput } from "../src/character3d.ts";
import { blenderExecutable } from "./buildings/builder.ts";
import { openLibrary } from "../src/config.ts";
import { createImage, readPng, writePng, type RgbaImage } from "../src/image.ts";
import { composeScene, openPropsLibrary } from "../src/scene.ts";
import { composeCharacterSprite } from "../src/sprite.ts";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "docs", "examples");

// ---------------------------------------------------------------- frame helpers

const BACKDROP = [36, 40, 48] as const;

/** Copies one sheet cell into `dst` at (dx, dy), scaled by an integer factor (nearest), over an opaque backdrop. */
function blitCell(dst: RgbaImage, sheet: RgbaImage, sx: number, sy: number, w: number, h: number, dx: number, dy: number, scale: number) {
  for (let y = 0; y < h * scale; y++)
    for (let x = 0; x < w * scale; x++) {
      const si = ((sy + Math.floor(y / scale)) * sheet.width + sx + Math.floor(x / scale)) * 4;
      const di = ((dy + y) * dst.width + dx + x) * 4;
      const a = sheet.data[si + 3]!;
      for (let c = 0; c < 3; c++) dst.data[di + c] = Math.round((sheet.data[si + c]! * a + dst.data[di + c]! * (255 - a)) / 255);
    }
}

function canvas(w: number, h: number): RgbaImage {
  const img = createImage(w, h);
  for (let i = 0; i < img.data.length; i += 4) img.data.set([...BACKDROP, 255], i);
  return img;
}

/** One animated strip: the same animation in several directions (or several sheets) side by side. */
function strip(sheets: RgbaImage[], rows: number[], frames: number, cell: { w: number; h: number; columns: number }, scale: number, pad = 8) {
  const columns = sheets.length * rows.length;
  const W = columns * (cell.w * scale + pad) + pad;
  const H = cell.h * scale + pad * 2;
  return Array.from({ length: frames }, (_, f) => {
    const img = canvas(W, H);
    let col = 0;
    for (const sheet of sheets)
      for (const row of rows) {
        blitCell(img, sheet, f * cell.w, row * cell.h, cell.w, cell.h, pad + col * (cell.w * scale + pad), pad, scale);
        col++;
      }
    return img;
  });
}

// ---------------------------------------------------------------- examples

const KNIGHT = {
  library: "lpc_male",
  name: "knight",
  parts: {
    torso: "longsleeve", legs: "pants", feet_armour: "plate_boots", torso_armour: "plate",
    shoulders: "bauldron", gloves: "gloves", helmet: "greathelm",
  },
  palettes: {
    torso: "navy", legs: "charcoal", torso_armour: "steel", feet_armour: "steel",
    gloves: "iron", helmet: "steel", shoulders: "maroon",
  },
};

// 3D characters: a cast of villagers from both rig3d libraries, each one request.
const CAST: { library: string; walk: string; set: string; request: Omit<Character3dInput, "name" | "outputDir"> }[] = [
  { library: "kaykit", walk: "Walking_A", set: "MovementBasic", request: { parts: { body: "ranger", arms: "ranger", legs: "ranger", head: "ranger", headwear: "straw_hat" }, hairColor: "#e8c25a" } },
  { library: "kaykit", walk: "Walking_A", set: "MovementBasic", request: { parts: { body: "rogue", arms: "rogue", legs: "rogue", head: "rogue", headwear: "flower" }, hairColor: "#6b2f1a", skinColor: "#c68642" } },
  { library: "kaykit", walk: "Walking_A", set: "MovementBasic", request: { parts: { body: "mage", arms: "mage", legs: "mage", head: "mage", headwear: "witch_hat", cape: "mage" }, hairColor: "#d8d8e0" } },
  { library: "kaykit", walk: "Walking_A", set: "MovementBasic", request: { parts: { body: "barbarian", arms: "barbarian", legs: "barbarian", head: "barbarian", headwear: "beanie" }, colors: { headwear: "#2e7d32" }, skinColor: "#8d5524" } },
  { library: "kaykit", walk: "Walking_A", set: "MovementBasic", request: { parts: { headwear: "crown", cape: "knight" }, colors: { cape: "#7b1fa2" }, hairColor: "#3b2414" } },
  { library: "kenney_mini", walk: "walk", set: "Movement", request: { parts: { body: "female_a", head: "female_a", headwear: "bandana" }, colors: { headwear: "#1e88e5" } } },
  { library: "kenney_mini", walk: "walk", set: "Movement", request: { parts: { body: "male_d", head: "male_d", headwear: "straw_hat" }, skinColor: "#f1c27d" } },
  { library: "kenney_mini", walk: "walk", set: "Movement", request: { parts: { body: "female_e", head: "female_e", headwear: "flower" }, hairColor: "#c0392b", colors: { headwear: "#ffffff" } } },
  { library: "kenney_mini", walk: "walk", set: "Movement", request: { parts: { body: "male_b", head: "male_b", headwear: "beanie" }, colors: { headwear: "#f9a825" }, skinColor: "#6d4c41" } },
  { library: "kenney_mini", walk: "walk", set: "Movement", request: { parts: { body: "female_f", head: "female_f", headwear: "cap" }, hairColor: "#212121", colors: { headwear: "#e53935" } } },
];

const KNIGHT_3D: Character3dInput = {
  name: "knight3d",
  outputDir: "",
  parts: { headwear: "knight", cape: "knight", right_hand: "sword_1handed", left_hand: "shield_round" },
  colors: { cape: "#2f5fbf" },
  animations: ["MovementBasic"],
  sheet: { animations: ["Walking_A"], directions: 8, frames: 8, size: 96 },
};

async function examples3d() {
  const blender = blenderExecutable();
  const DIRECTIONS = 8;
  // 6. KayKit knight: GLB + 8-direction sheet (+ normals and SpriteFrames), exactly as the tool writes them.
  const knight = await composeCharacter3d(openRigLibrary(ROOT, "kaykit"), { ...KNIGHT_3D, outputDir: join(OUT, "knight3d") }, { blender });
  const kSheet = readPng(knight.sheet!.sheetPath);
  const kCell = { w: 96, h: 96, columns: 8 };
  writeFileSync(join(OUT, "knight3d-walk-8dir.png"), encodeApng(strip([kSheet], [0, 1, 2, 3, 4, 5, 6, 7], 8, kCell, 1), 8));

  // 7. Villager cast: parts, procedural headwear and hair/skin colours; everyone walking south-west.
  const work = join(OUT, "cast");
  const sheets: RgbaImage[] = [];
  for (let i = 0; i < CAST.length; i += 5) {
    sheets.push(...await Promise.all(CAST.slice(i, i + 5).map(async (c, j) => {
      const result = await composeCharacter3d(openRigLibrary(ROOT, c.library), {
        ...c.request, name: `villager_${i + j}`, outputDir: work, glb: false, animations: [c.set],
        sheet: { animations: [c.walk], directions: DIRECTIONS, frames: 8, size: 96, normals: false },
      }, { blender });
      return readPng(result.sheet!.sheetPath);
    })));
  }
  const sw = 1; // row of the south-west direction
  const rowOf = (from: number) => strip(sheets.slice(from, from + 5), [sw], 8, kCell, 1);
  const top = rowOf(0), bottom = rowOf(5);
  const cast = top.map((frame, f) => {
    const img = canvas(frame.width, frame.height * 2 - 8);
    img.data.set(frame.data, 0);
    img.data.set(bottom[f]!.data.subarray(8 * frame.width * 4), frame.width * frame.height * 4);
    return img;
  });
  writeFileSync(join(OUT, "villagers-3d.png"), encodeApng(cast, 8));
  rmSync(work, { recursive: true, force: true });
}

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { "skip-3d": { type: "boolean" } } });
  const keep3d = ["knight3d", "knight3d-walk-8dir.png", "villagers-3d.png"];
  for (const entry of (await Array.fromAsync(new Bun.Glob("*").scan({ cwd: OUT, onlyFiles: false })).catch(() => [])) as string[]) {
    if (!(values["skip-3d"] && keep3d.includes(entry))) rmSync(join(OUT, entry), { recursive: true, force: true });
  }
  mkdirSync(OUT, { recursive: true });
  const lpc = openLibrary(ROOT, "lpc_male");
  const cell = { w: 64, h: 64, columns: lpc.manifest.columns };
  const row = (name: string) => Math.floor(lpc.manifest.animations.find((a) => a.name === name)!.frames[0]! / lpc.manifest.columns);
  const frameCount = (name: string) => lpc.manifest.animations.find((a) => a.name === name)!.frames.length;
  const DIRS = ["down", "left", "right", "up"];

  // 1. Knight: full sprite sheet + SpriteFrames + normal map + credits, exactly as the tool writes them.
  const { library, ...knightArgs } = KNIGHT;
  const knight = composeCharacterSprite(openLibrary(ROOT, library), { ...knightArgs, outputDir: join(OUT, "knight"), normalMap: true });
  const sheet = readPng(knight.pngPath);
  for (const anim of ["walk", "run"]) {
    const rows = DIRS.map((d) => row(`${anim}_${d}`));
    writeFileSync(join(OUT, `knight-${anim}.png`), encodeApng(strip([sheet], rows, frameCount(`${anim}_down`), cell, 3), anim === "run" ? 12 : 10));
  }
  writeFileSync(join(OUT, "knight-idle.png"), encodeApng(strip([sheet], DIRS.map((d) => row(`idle_${d}`)), frameCount("idle_down"), cell, 3), 3));

  // 2. Palette variants: same parts, different metal/cloth palettes (no new art).
  const variants = [
    { helmet: "gold", torso_armour: "gold", feet_armour: "gold", shoulders: "white", torso: "white" },
    { helmet: "copper", torso_armour: "copper", feet_armour: "copper", shoulders: "forest", torso: "forest" },
    { helmet: "iron", torso_armour: "iron", feet_armour: "iron", shoulders: "black", torso: "charcoal" },
  ].map((palettes, i) =>
    readPng(composeCharacterSprite(lpc, { name: `knight_v${i}`, parts: KNIGHT.parts, palettes: { ...KNIGHT.palettes, ...palettes }, outputDir: join(OUT, "variants") }).pngPath),
  );
  writeFileSync(join(OUT, "knight-variants.png"), encodeApng(strip([sheet, ...variants], [row("walk_down")], frameCount("walk_down"), cell, 3), 10));
  rmSync(join(OUT, "variants"), { recursive: true, force: true });

  // 3. Normal map next to the sprite (one frame), for 2D lighting in Godot.
  const normal = readPng(knight.normalPath!);
  const pair = canvas(2 * 64 * 4 + 24, 64 * 4 + 16);
  blitCell(pair, sheet, 0, row("walk_down") * 64, 64, 64, 8, 8, 4);
  blitCell(pair, normal, 0, row("walk_down") * 64, 64, 64, 64 * 4 + 16, 8, 4);
  writePng(join(OUT, "knight-normal.png"), pair);

  // 4. HD 2D creature (gradient-map recolor of CC0 vector parts).
  const hd = openLibrary(ROOT, "hd_creatures");
  const imp = composeCharacterSprite(hd, {
    name: "imp",
    parts: { hair: "hair3", horns: "horn1", wing_back: "wing1", wing_front: "wing1", eyes: "eyes2", mouth: "mouth5" },
    palettes: { body: "demon", horns: "obsidian", wing_back: "bat", hair: "black" },
    outputDir: join(OUT, "imp"),
  });
  const impSheet = readPng(imp.pngPath);
  const impCell = { w: hd.manifest.frameWidth, h: hd.manifest.frameHeight, columns: hd.manifest.columns };
  const walk = hd.manifest.animations.find((a) => a.name === "walk")!;
  const impFrames = walk.frames.map((f) => {
    const img = canvas(impCell.w + 16, impCell.h + 16);
    blitCell(img, impSheet, (f % impCell.columns) * impCell.w, Math.floor(f / impCell.columns) * impCell.h, impCell.w, impCell.h, 8, 8, 1);
    return img;
  });
  writeFileSync(join(OUT, "imp-walk.png"), encodeApng(impFrames, walk.fps));
  rmSync(join(OUT, "imp"), { recursive: true, force: true });

  // 5. Scene composition from the village props library.
  const scene = composeScene(openPropsLibrary(ROOT, "village"), {
    name: "village_square", outputDir: join(OUT, "scene"), width: 1280, height: 720,
    sky: { top: "#8fc3e8", bottom: "#dcefd8" },
    ground: { tiles: ["grass", "grass_flowers"], weights: [4, 1], y: 170 },
    layers: [{ prop: "hills", y: 200, x: 0, repeat: "x" }],
    placements: [
      { prop: "church", x: 330, y: 470 }, { prop: "tavern", x: 760, y: 560 }, { prop: "cottage", x: 1110, y: 430 },
      { prop: "pine_tree", x: 70, y: 330 }, { prop: "pine_tree", x: 150, y: 300 }, { prop: "apple_tree", x: 150, y: 660, flip: true },
      { prop: "autumn_oak", x: 1210, y: 600 }, { prop: "oak", x: 1010, y: 640 }, { prop: "bush", x: 480, y: 610 },
      { prop: "rocks", x: 260, y: 690 }, { prop: "snowy_pine", x: 1240, y: 300 },
    ],
  });
  writePng(join(OUT, "village-scene.png"), readPng(scene.pngPath));
  rmSync(join(OUT, "scene"), { recursive: true, force: true });

  if (!values["skip-3d"]) await examples3d();
  console.log(`examples written to ${OUT}`);
}

await main();
