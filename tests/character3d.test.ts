import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { composeCharacter3d, listCharacterParts, openRigLibrary, resolveCharacter, tintCells } from "../src/character3d.ts";
import { createImage } from "../src/image.ts";
import { luma } from "../src/palette.ts";
import { blenderExecutable } from "../scripts/buildings/builder.ts";
import { tempDir } from "./helpers.ts";

const ROOT = join(import.meta.dir, "..");

describe("rig3d libraries", () => {
  test("kaykit and kenney_mini load with a shared skeleton, slots, parts and animation sets", () => {
    const kaykit = listCharacterParts(openRigLibrary(ROOT, "kaykit"));
    expect(kaykit.rig).toBe("Rig_Medium");
    expect(kaykit.slots.map((s) => s.id)).toEqual(["body", "arms", "legs", "head", "headwear", "cape", "accessory", "right_hand", "left_hand"]);
    expect(kaykit.slots.find((s) => s.id === "right_hand")!.parts.map((p) => p.id)).toContain("sword_1handed");
    expect(kaykit.animationSets.MovementBasic).toContain("Walking_A");
    expect(kaykit.licenses).toEqual(["CC0"]);

    const kenney = listCharacterParts(openRigLibrary(ROOT, "kenney_mini"));
    expect(kenney.slots.map((s) => s.id)).toEqual(["body", "head", "right_hand", "left_hand"]);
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
    expect(cape.tint).toEqual({ color: "#2f5fbf", cells: [8] });
    expect(() => resolveCharacter(lib, { parts: { cape: "knight" }, colors: { cape: { color: "#000000", cells: [30] } } })).toThrow(/does not use palette cells 30/);
  });

  test("bad requests give clear errors", () => {
    expect(() => resolveCharacter(lib, { parts: { wings: "x" } })).toThrow(/Unknown slot "wings"/);
    expect(() => resolveCharacter(lib, { parts: { headwear: "crown" } })).toThrow(/Unknown part "crown" for slot "headwear"/);
    expect(() => resolveCharacter(lib, { parts: { headwear: "constructor" } })).toThrow(/Unknown part "constructor"/);
    expect(() => resolveCharacter(lib, { parts: { body: null } })).toThrow(/Slot "body" is required/);
    expect(() => resolveCharacter(lib, { colors: { cape: "#ffffff" } })).toThrow(/empty slot "cape"/);
    expect(() => resolveCharacter(lib, { animations: ["Dancing"] })).toThrow(/Unknown animation set "Dancing"/);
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
        parts: { headwear: "knight", cape: "knight", right_hand: "sword_1handed", left_hand: "shield_round" },
        colors: { cape: "#2f5fbf" },
        animations: ["MovementBasic"],
      };
      const a = await composeCharacter3d(lib, { ...request, outputDir: tempDir() }, { blender });
      const b = await composeCharacter3d(lib, { ...request, outputDir: tempDir() }, { blender });
      expect(a.sha256).toBe(b.sha256);
      expect(a.animations).toContain("Walking_A");
      expect(readFileSync(a.creditsPath!, "utf8")).toContain("Kay Lousberg");
      expect(readFileSync(a.glbPath).subarray(0, 4).toString()).toBe("glTF");

      if (!godot) return;
      const project = tempDir();
      writeFileSync(join(project, "project.godot"), 'config_version=5\n\n[application]\nconfig/name="character test"\n');
      copyFileSync(a.glbPath, join(project, "knight.glb"));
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
});
