import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyCell, composeCharacter3d, listCharacterParts, materialMap, MATERIALS, openRigLibrary, resolveCharacter, tintCells } from "../src/character3d.ts";
import { createImage, readPng } from "../src/image.ts";
import { luma } from "../src/palette.ts";
import { blenderExecutable } from "../scripts/buildings/builder.ts";
import { tempDir } from "./helpers.ts";

const ROOT = join(import.meta.dir, "..");

/** The JSON chunk of a binary glTF. */
function glbJson(path: string): Record<string, unknown> {
  const bytes = readFileSync(path);
  const length = bytes.readUInt32LE(12);
  return JSON.parse(bytes.subarray(20, 20 + length).toString("utf8"));
}

describe("rig3d libraries", () => {
  test("kaykit and kenney_mini load with a shared skeleton, slots, parts and animation sets", () => {
    const kaykit = listCharacterParts(openRigLibrary(ROOT, "kaykit"));
    expect(kaykit.rig).toBe("Rig_Medium");
    expect(kaykit.slots.map((s) => s.id)).toEqual(["body", "arms", "legs", "head", "headwear", "cape", "accessory", "right_hand", "left_hand"]);
    expect(kaykit.slots.find((s) => s.id === "right_hand")!.parts.map((p) => p.id)).toContain("sword_1handed");
    expect(kaykit.animationSets.MovementBasic).toContain("Walking_A");
    expect(kaykit.licenses).toEqual(["CC0"]);

    const kenney = listCharacterParts(openRigLibrary(ROOT, "kenney_mini"));
    expect(kenney.slots.map((s) => s.id)).toEqual(["body", "head", "headwear", "right_hand", "left_hand"]);
    // Procedural headwear is offered in both libraries.
    for (const l of [kaykit, kenney]) {
      expect(l.slots.find((s) => s.id === "headwear")!.parts.filter((p) => "procedural" in p).map((p) => p.id))
        .toEqual(["beanie", "straw_hat", "cap", "bandana", "crown", "witch_hat", "flower"]);
    }
    expect(kenney.animationSets.Movement).toContain("walk");
  });
});

describe("request validation", () => {
  const lib = openRigLibrary(ROOT, "kaykit");

  test("defaults fill required slots; optional slots can be added or removed", () => {
    const { parts, animations } = resolveCharacter(lib, { parts: { cape: "mage", right_hand: "sword_1handed" } });
    expect(parts.map((p) => `${p.slot}:${p.id}`)).toEqual([
      "body:knight", "arms:knight", "legs:knight", "head:knight", "cape:mage", "right_hand:sword_1handed",
    ]);
    expect(parts.find((p) => p.slot === "right_hand")!.bone).toBe("handslot.r");
    expect(animations.map((a) => a.set)).toEqual(["General", "MovementBasic"]);
    expect(resolveCharacter(lib, { animations: ["all"] }).animations).toHaveLength(8);
  });

  test("a plain colour tints the part's main palette cell; explicit cells are checked", () => {
    const cape = resolveCharacter(lib, { parts: { cape: "knight" }, colors: { cape: "#2F5FBF" } }).parts.find((p) => p.slot === "cape")!;
    expect(cape.tints).toEqual([{ color: "#2f5fbf", cells: [8] }]);
    expect(() => resolveCharacter(lib, { parts: { cape: "knight" }, colors: { cape: { color: "#000000", cells: [30] } } })).toThrow(/does not use palette cells 30/);
  });

  test("procedural headwear takes a plain colour and is held by the head bone", () => {
    const hat = (colors?: Record<string, string | { color: string; cells: number[] }>) =>
      resolveCharacter(lib, { parts: { headwear: "straw_hat" }, ...(colors ? { colors } : {}) }).parts.find((p) => p.slot === "headwear")!;
    expect(hat()).toMatchObject({ bone: "head", procedural: { style: "straw_hat", color: "#dcb866", fit: "head" } });
    expect(hat({ headwear: "#AA3300" }).procedural!.color).toBe("#aa3300");
    expect(() => hat({ headwear: { color: "#000000", cells: [1] } })).toThrow(/plain colour/);
  });

  test("hairColor and skinColor recolour the detected cells of every part", () => {
    const { parts } = resolveCharacter(lib, { parts: { head: "ranger", arms: "ranger" }, hairColor: "#F0D060", skinColor: "#8D5524" });
    const head = parts.find((p) => p.slot === "head")!;
    expect(head.tints).toEqual([{ color: "#8d5524", cells: [0] }, { color: "#f0d060", cells: [1] }]);
    // Bare hands follow the face; the knight's armoured legs have no skin.
    expect(parts.find((p) => p.slot === "arms")!.tints.map((t) => t.color)).toContain("#8d5524");
    expect(parts.find((p) => p.slot === "legs")!.tints).toEqual([]);
    // An explicit slot colour is applied last, so it wins over a role colour on the same cell.
    const both = resolveCharacter(lib, { skinColor: "#8d5524", colors: { head: { color: "#ffffff", cells: [0] } } }).parts.find((p) => p.slot === "head")!;
    expect(both.tints.at(-1)).toEqual({ color: "#ffffff", cells: [0] });
    expect(() => resolveCharacter(lib, { parts: { head: "barbarian" }, hairColor: "#000000" })).toThrow(/no hair to recolour/);
  });

  test("bad requests give clear errors", () => {
    expect(() => resolveCharacter(lib, { parts: { wings: "x" } })).toThrow(/Unknown slot "wings"/);
    expect(() => resolveCharacter(lib, { parts: { headwear: "tiara" } })).toThrow(/Unknown part "tiara" for slot "headwear".*beanie/);
    expect(() => resolveCharacter(lib, { parts: { headwear: "constructor" } })).toThrow(/Unknown part "constructor"/);
    expect(() => resolveCharacter(lib, { parts: { body: null } })).toThrow(/Slot "body" is required/);
    expect(() => resolveCharacter(lib, { colors: { cape: "#ffffff" } })).toThrow(/empty slot "cape"/);
    expect(() => resolveCharacter(lib, { animations: ["Dancing"] })).toThrow(/Unknown animation set "Dancing"/);
  });

  test("sheet requests are checked before Blender runs", async () => {
    const opts = { blender: "/nonexistent/blender" };
    const base = { name: "k", outputDir: tempDir(), animations: ["MovementBasic"] };
    await expect(composeCharacter3d(lib, { ...base, sheet: { animations: ["Spellcast_Shoot"] } }, opts)).rejects.toThrow(/not in the selected sets.*Spellcast_Shoot/);
    await expect(composeCharacter3d(lib, { ...base, sheet: { animations: ["Walking_A", "Running_A", "Walking_B"], size: 512 } }, opts)).rejects.toThrow(/would be 4096x12288 px/);
    await expect(composeCharacter3d(lib, { ...base, glb: false }, opts)).rejects.toThrow(/Nothing to output/);
  });
});

describe("crafted materials", () => {
  test("cells are classed as skin, hair, metal or cloth and mapped to roughness/metallic", () => {
    const roles = { hair: [1], skin: [0] };
    expect(classifyCell(0, "#f5bc98", roles)).toBe("skin");
    expect(classifyCell(1, "#995841", roles)).toBe("hair");
    expect(classifyCell(3, "#828c91", roles)).toBe("metal"); // KayKit steel grey
    expect(classifyCell(8, "#086254", roles)).toBe("cloth");
    expect(classifyCell(2, "#13191b", roles)).toBe("cloth"); // near-black eyes/boots stay matte
    expect(classifyCell(9, "#d5dcdf", roles)).toBe("cloth"); // light grey linen is not metal
    const map = materialMap(4, 2, [2, 1], [{ cell: 0, colour: "#f5bc98" }, { cell: 1, colour: "#828c91" }], { skin: [0] });
    const px = (x: number) => [...map.data.subarray(x * 4, x * 4 + 3)];
    expect(px(0)).toEqual([255, Math.round(MATERIALS.skin.roughness * 255), 0]);
    expect(px(3)).toEqual([255, Math.round(MATERIALS.metal.roughness * 255), Math.round(MATERIALS.metal.metallic * 255)]);
    expect(MATERIALS.cloth.roughness).toBeGreaterThanOrEqual(0.88); // art bible: matte cloth 0.88-0.94
  });
});

describe("palette tinting", () => {
  test("only the chosen cells change, and their light-to-dark gradient survives", () => {
    const tex = createImage(4, 4); // 2x2 grid of 2x2 cells, each a vertical gradient
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) tex.data.set([200 - 80 * (y % 2), 200 - 80 * (y % 2), 200 - 80 * (y % 2), 255], (y * 4 + x) * 4);
    const out = tintCells(tex, [2, 2], [1], "#2060c0");
    const px = (img: typeof tex, x: number, y: number) => [...img.data.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 3)];
    expect(px(out, 0, 0)).toEqual(px(tex, 0, 0)); // cell 0 untouched
    const [top, bottom] = [px(out, 2, 0), px(out, 2, 1)]; // cell 1
    expect(top[2]! > top[0]!).toBe(true); // now blue
    expect(luma(top[0]!, top[1]!, top[2]!)).toBeGreaterThan(luma(bottom[0]!, bottom[1]!, bottom[2]!));
    expect([...tintCells(tex, [2, 2], [1], "#2060c0").data]).toEqual([...out.data]);
  });
});

const blender = blenderExecutable();
const hasBlender = blender.startsWith("/") ? existsSync(blender) : Bun.which(blender) !== null;
const godot = existsSync("/Applications/Godot.app/Contents/MacOS/Godot") ? "/Applications/Godot.app/Contents/MacOS/Godot" : Bun.which("godot");

describe("compose_character_3d (Blender)", () => {
  test.skipIf(!hasBlender)(
    "composes a deterministic animated GLB that Godot imports and plays",
    async () => {
      const lib = openRigLibrary(ROOT, "kaykit");
      const request = {
        name: "knight",
        parts: { head: "ranger", headwear: "beanie", cape: "knight", right_hand: "sword_1handed", left_hand: "shield_round" },
        colors: { cape: "#2f5fbf", headwear: "#2e7d32" },
        hairColor: "#f0d060",
        skinColor: "#8d5524",
        animations: ["MovementBasic"],
      };
      const a = await composeCharacter3d(lib, { ...request, outputDir: tempDir() }, { blender });
      const b = await composeCharacter3d(lib, { ...request, outputDir: tempDir() }, { blender });
      expect(a.sha256).toBe(b.sha256);
      expect(a.animations).toContain("Walking_A");
      expect(readFileSync(a.creditsPath!, "utf8")).toContain("Kay Lousberg");
      expect(readFileSync(a.glbPath!).subarray(0, 4).toString()).toBe("glTF");
      // The procedural hat is in the GLB, parented under the skeleton's head joint.
      const json = glbJson(a.glbPath!);
      const nodes = json.nodes as { name: string; children?: number[] }[];
      const hat = nodes.findIndex((n) => n.name === "headwear_beanie");
      expect(hat).toBeGreaterThanOrEqual(0);
      expect(nodes.find((n) => n.children?.includes(hat))!.name).toBe("head");
      expect(readFileSync(a.creditsPath!, "utf8")).not.toContain("headwear/beanie");

      if (!godot) return;
      const project = tempDir();
      writeFileSync(join(project, "project.godot"), 'config_version=5\n\n[application]\nconfig/name="character test"\n');
      copyFileSync(a.glbPath!, join(project, "knight.glb"));
      copyFileSync(join(ROOT, "scripts", "characters3d", "verify_character.gd"), join(project, "verify_character.gd"));
      expect(Bun.spawnSync([godot, "--headless", "--path", project, "--import"]).exitCode).toBe(0);
      const run = Bun.spawnSync([godot, "--headless", "--path", project, "--script", "res://verify_character.gd", "--", "res://knight.glb", "Walking_A"]);
      const line = run.stdout.toString().split("\n").find((l) => l.startsWith("CHARACTER_RESULT "))!;
      const result = JSON.parse(line.slice("CHARACTER_RESULT ".length));
      expect(result).toMatchObject({ ok: true, bones: 23, skeletons: 1 });
      expect(result.max_bone_rotation_deg).toBeGreaterThan(20);
    },
    300_000,
  );

  test.skipIf(!hasBlender)(
    "renders a deterministic 4-direction sheet with normals and SpriteFrames that Godot loads",
    async () => {
      const lib = openRigLibrary(ROOT, "kaykit");
      const request = {
        name: "knight",
        parts: { headwear: "knight", right_hand: "sword_1handed" },
        animations: ["General", "MovementBasic"],
        glb: false,
        sheet: { animations: ["Idle_A", "Walking_A"], directions: 4, frames: 4, size: 64, samples: 4 },
      };
      const a = await composeCharacter3d(lib, { ...request, outputDir: tempDir() }, { blender });
      const b = await composeCharacter3d(lib, { ...request, outputDir: tempDir() }, { blender });
      expect(a.sha256).toBe(b.sha256);
      expect(a.glbPath).toBeNull();
      const sheet = a.sheet!;
      expect(sheet.directions).toEqual(["s", "w", "n", "e"]);
      expect(sheet.animations.map((x) => x.name)).toEqual([
        "idle_a_s", "idle_a_w", "idle_a_n", "idle_a_e", "walking_a_s", "walking_a_w", "walking_a_n", "walking_a_e",
      ]);
      expect(sheet.animations.every((x) => x.loop && x.frames === 4 && x.fps > 0)).toBe(true);
      const png = readPng(sheet.sheetPath);
      expect([png.width, png.height]).toEqual([4 * 64, 8 * 64]);
      // The four directions differ (the character really turns), and frames are not empty.
      const frame = (row: number) => Buffer.from(png.data.subarray(row * 64 * png.width * 4, (row * 64 + 64) * png.width * 4));
      expect(new Set([0, 1, 2, 3].map((r) => frame(r).toString("base64"))).size).toBe(4);
      expect(frame(0).some((v, i) => i % 4 === 3 && v > 0)).toBe(true);
      // Normals: opaque pixels face the camera on average (blue channel high).
      const normal = readPng(sheet.normalPath!);
      let blue = 0, n = 0;
      for (let i = 0; i < normal.data.length; i += 4) if (normal.data[i + 3] === 255) { blue += normal.data[i + 2]!; n++; }
      expect(blue / n).toBeGreaterThan(170);
      expect(sheet.anchor[1]).toBeGreaterThan(48); // feet in the lower part of the frame
      expect(sheet.cropped).toBe(false); // auto-fit never crops
      expect(sheet.pixelsPerUnit).toBeGreaterThan(0);
      expect(readFileSync(a.creditsPath!, "utf8")).toContain("knight_sheet.png");

      if (!godot) return;
      const project = tempDir();
      writeFileSync(join(project, "project.godot"), 'config_version=5\n\n[application]\nconfig/name="sheet test"\n');
      for (const f of [sheet.sheetPath, sheet.normalPath!, sheet.tresPath]) copyFileSync(f, join(project, f.split("/").pop()!));
      copyFileSync(join(ROOT, "scripts", "readiness_verify.gd"), join(project, "readiness_verify.gd"));
      expect(Bun.spawnSync([godot, "--headless", "--path", project, "--import"]).exitCode).toBe(0);
      const run = Bun.spawnSync([godot, "--headless", "--path", project, "--script", "res://readiness_verify.gd"]);
      const line = run.stdout.toString().split("\n").find((l) => l.startsWith("READINESS_RESULT "))!;
      const result = JSON.parse(line.slice("READINESS_RESULT ".length));
      expect(result.failed).toEqual([]);
      expect(result.details["res://knight_frames.tres"]).toEqual({ animations: 8, frames: 32 });
    },
    300_000,
  );
});
