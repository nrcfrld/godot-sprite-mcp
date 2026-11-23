/** Shared helpers for importers of rigged 3D character packs ("rig3d" libraries). */
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseHex, readPng, toHex } from "../../src/image.ts";
import { luma } from "../../src/palette.ts";
import { CACHE, ROOT } from "./common.ts";

export interface Grid { cols: number; rows: number }
export interface InspectedMesh {
  name: string;
  skinned: boolean;
  parentBone: string | null;
  image: string | null;
  cells: [number, number][];
  /** Palette cell at the crown ("top") and cells on the face ("front", largest area first). */
  landmarks: { top: number | null; front: number[]; sides: number[] };
}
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
  const palette = (texture: string) => {
    if (!colours.has(texture)) colours.set(texture, cellColours(join(assets, texture), grid));
    return colours.get(texture)!;
  };
  const summary = (meshes: InspectedMesh[], texture: string | null) => {
    if (!texture) return [];
    palette(texture);
    const total = new Map<number, number>();
    for (const m of meshes) for (const [cell, share] of m.cells) total.set(cell, (total.get(cell) ?? 0) + share / meshes.length);
    return [...total].filter(([, s]) => s >= 0.01).sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([cell, share]) => ({ cell, share: Math.round(share * 1000) / 1000, colour: colours.get(texture)![cell]! }));
  };
  return Object.assign(summary, { palette });
}

/**
 * Colour roles of a character, read from its head. Skin is the head colour that also shows on
 * the rest of the same character (hands, neck), preferring the ears, then the face; eyes and mouths
 * (near-black) never count. Hair is the crown cell unless that is skin (bald heads, skulls).
 * Other parts share the character's texture, so their skin is the same cell where they use it.
 */
export function headRoles(head: InspectedMesh[], colours: string[] | null, bodyCells: Set<number>): { hair: number[]; skin: number[] } | null {
  const main = head.slice().sort((a, b) => b.cells.length - a.cells.length || a.name.localeCompare(b.name))
    .find((m) => m.landmarks.front.length > 0);
  if (!main || !colours) return null;
  const lit = (cell: number) => { const [r, g, b] = parseHex(colours[cell]!); return luma(r, g, b) >= 80; };
  const headCells = main.cells.filter(([, share]) => share >= 0.01).map(([cell]) => cell); // largest first
  const shared = headCells.filter((c) => lit(c) && bodyCells.has(c));
  const onFace = main.landmarks.front.filter(lit);
  const onEars = main.landmarks.sides.filter(lit);
  const skin = onEars.find((c) => shared.includes(c)) ?? onFace.find((c) => shared.includes(c)) ?? shared[0] ?? onFace[0] ?? main.landmarks.front[0]!;
  const top = main.landmarks.top;
  return { hair: top !== null && top !== skin ? [top] : [], skin: [skin] };
}

/** The roles a part actually has: role cells it uses (share >= 1%). */
export function partRoles(roles: { hair: number[]; skin: number[] } | null, cells: { cell: number }[]) {
  if (!roles) return undefined;
  const used = new Set(cells.map((c) => c.cell));
  const out: Record<string, number[]> = {};
  for (const [role, list] of Object.entries(roles)) {
    const mine = list.filter((c) => used.has(c));
    if (mine.length) out[role] = mine;
  }
  return Object.keys(out).length ? out : undefined;
}
