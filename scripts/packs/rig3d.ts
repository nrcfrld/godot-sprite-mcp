/** Shared helpers for importers of rigged 3D character packs ("rig3d" libraries). */
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readPng, toHex } from "../../src/image.ts";
import { CACHE, ROOT } from "./common.ts";

export interface Grid { cols: number; rows: number }
export interface InspectedMesh { name: string; skinned: boolean; parentBone: string | null; image: string | null; cells: [number, number][] }
export interface Inspected {
  file: string;
  armatures: { name: string; bones: string[] }[];
  meshes: InspectedMesh[];
  actions: { name: string; start: number; end: number }[];
}

export const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();

export function copyAll(from: string, to: string, keep: (name: string) => boolean) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from).sort()) if (keep(name)) copyFileSync(join(from, name), join(to, name));
}

/** Runs scripts/characters3d/inspect_rig.py over model files and returns its report. */
export async function inspectRigFiles(blender: string, files: string[], grid: Grid, cacheName: string): Promise<Inspected[]> {
  const out = join(CACHE, `${cacheName}-inspect.json`);
  mkdirSync(CACHE, { recursive: true });
  const proc = Bun.spawn([blender, "--background", "--factory-startup", "--python-exit-code", "1", "--python",
    join(ROOT, "scripts", "characters3d", "inspect_rig.py"), "--", "--out", out, "--grid", String(grid.cols), String(grid.rows), ...files],
    { stdout: "pipe", stderr: "pipe" });
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`inspect_rig.py failed:\n${err.slice(-3000)}`);
  return JSON.parse(await Bun.file(out).text());
}

/** Mean colour of every palette cell of a texture (row 0 = top). */
export function cellColours(texture: string, grid: Grid): string[] {
  const img = readPng(texture);
  const cw = Math.floor(img.width / grid.cols);
  const ch = Math.floor(img.height / grid.rows);
  return Array.from({ length: grid.cols * grid.rows }, (_, cell) => {
    const x0 = (cell % grid.cols) * cw;
    const y0 = Math.floor(cell / grid.cols) * ch;
    const sum = [0, 0, 0];
    for (let y = y0; y < y0 + ch; y++)
      for (let x = x0; x < x0 + cw; x++) for (let c = 0; c < 3; c++) sum[c]! += img.data[(y * img.width + x) * 4 + c]!;
    return toHex(sum.map((v) => Math.round(v / (cw * ch))) as unknown as [number, number, number]);
  });
}

/** Palette cells a group of meshes uses (share >= 1%), largest first, with their mean colours. */
export function cellSummary(assets: string, grid: Grid) {
  const colours = new Map<string, string[]>();
  return (meshes: InspectedMesh[], texture: string | null) => {
    if (!texture) return [];
    if (!colours.has(texture)) colours.set(texture, cellColours(join(assets, texture), grid));
    const total = new Map<number, number>();
    for (const m of meshes) for (const [cell, share] of m.cells) total.set(cell, (total.get(cell) ?? 0) + share / meshes.length);
    return [...total].filter(([, s]) => s >= 0.01).sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([cell, share]) => ({ cell, share: Math.round(share * 1000) / 1000, colour: colours.get(texture)![cell]! }));
  };
}
