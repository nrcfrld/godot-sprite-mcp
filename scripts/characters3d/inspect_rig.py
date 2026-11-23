"""Inspect rigged character / animation glTF files for the 3D character importers.

    blender --background --factory-startup --python inspect_rig.py -- \
        --out report.json --grid COLS ROWS file1.glb [file2.glb ...]

For every file it reports the armature (bones), each skinned or bone-parented mesh with
its material, palette image and the palette cells its UVs cover (area-weighted, on a
COLS x ROWS grid over the image), and every animation action with its frame range.
Only reads the files; nothing is written except the JSON report.
"""
import argparse
import json
from pathlib import Path
import sys

import bpy


def uv_cells(mesh, cols, rows):
    """Area-weighted share of the mesh's UV faces per palette cell (row 0 = top of the image)."""
    if not mesh.uv_layers:
        return []
    uv = mesh.uv_layers.active.data
    weights = {}
    for poly in mesh.polygons:
        pts = [uv[i].uv for i in poly.loop_indices]
        area = 0.0
        for a, b in zip(pts, pts[1:] + pts[:1]):
            area += a.x * b.y - b.x * a.y
        area = abs(area) / 2 or 1e-9
        u = sum(p.x for p in pts) / len(pts)
        v = sum(p.y for p in pts) / len(pts)
        col = min(cols - 1, max(0, int((u % 1.0) * cols)))
        row = min(rows - 1, max(0, int((1.0 - (v % 1.0)) * rows)))
        key = row * cols + col
        weights[key] = weights.get(key, 0.0) + area
    total = sum(weights.values()) or 1.0
    return [[cell, round(w / total, 4)] for cell, w in sorted(weights.items(), key=lambda kv: (-kv[1], kv[0]))]


def poly_cell(uv, poly, cols, rows):
    pts = [uv[i].uv for i in poly.loop_indices]
    u = sum(p.x for p in pts) / len(pts)
    v = sum(p.y for p in pts) / len(pts)
    return min(rows - 1, max(0, int((1.0 - (v % 1.0)) * rows))) * cols + min(cols - 1, max(0, int((u % 1.0) * cols)))


def landmark_cells(obj, cols, rows):
    """Palette cells at two landmarks of a head-like mesh (characters face -Y, Z up):

    - "top": the crown of the head (faces in the top 12% of its height), i.e. hair if any;
    - "front": the face (forward-facing faces near the centre line, in the lower half, below
      any fringe), as cells ranked by area so the caller can skip eyes and mouth.
    - "sides": the outermost sideways-facing faces in the lower 60% (ears), ranked by area.
    "top" is the area-weighted majority cell; the others are [] when there are no such faces."""
    mesh = obj.data
    if not mesh.uv_layers or not mesh.polygons:
        return None, [], []
    uv = mesh.uv_layers.active.data
    mw = obj.matrix_world
    normal_mw = mw.to_3x3().inverted_safe().transposed()
    polys = []
    for poly in mesh.polygons:
        centre = mw @ poly.center
        normal = (normal_mw @ poly.normal).normalized()
        polys.append((centre, normal, poly.area, poly_cell(uv, poly, cols, rows)))
    xs = [c.x for c, *_ in polys]
    zs = [c.z for c, *_ in polys]
    x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
    h, w = (z1 - z0) or 1e-6, (x1 - x0) or 1e-6
    cx = (x0 + x1) / 2

    def ranked(selected):
        weights = {}
        for _, _, area, cell in selected:
            weights[cell] = weights.get(cell, 0.0) + area
        return sorted(weights, key=lambda c: (-weights[c], c))

    top = ranked([p for p in polys if p[0].z >= z1 - 0.12 * h])
    front = ranked([p for p in polys if z0 + 0.08 * h <= p[0].z <= z0 + 0.45 * h
                    and abs(p[0].x - cx) <= 0.22 * w and p[1].y < -0.6])
    sides = ranked([p for p in polys if z0 + 0.1 * h <= p[0].z <= z0 + 0.6 * h
                    and abs(p[0].x - cx) >= 0.42 * w and abs(p[1].x) > 0.6])
    return (top[0] if top else None), front, sides


def material_image(mat):
    if not mat or not mat.use_nodes:
        return None
    for node in mat.node_tree.nodes:
        if node.type == "TEX_IMAGE" and node.image:
            return node.image.name
    return None


def inspect(path, cols, rows):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(path))
    armatures = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    report = {
        "file": path.name,
        "armatures": [{"name": a.name, "bones": [b.name for b in a.data.bones]} for a in armatures],
        "meshes": [],
        "actions": [],
    }
    for obj in sorted((o for o in bpy.data.objects if o.type == "MESH"), key=lambda o: o.name):
        skinned = any(m.type == "ARMATURE" for m in obj.modifiers)
        mats = [s.material for s in obj.material_slots]
        report["meshes"].append({
            "name": obj.name,
            "vertices": len(obj.data.vertices),
            "skinned": skinned,
            "parent": obj.parent.name if obj.parent else None,
            "parentBone": obj.parent_bone if obj.parent_type == "BONE" else None,
            "materials": [m.name if m else None for m in mats],
            "image": next((material_image(m) for m in mats if material_image(m)), None),
            "cells": uv_cells(obj.data, cols, rows),
            "landmarks": dict(zip(("top", "front", "sides"), landmark_cells(obj, cols, rows))),
        })
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        start, end = act.frame_range
        report["actions"].append({"name": act.name, "start": int(start), "end": int(end)})
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--grid", type=int, nargs=2, default=(8, 4))
    parser.add_argument("files", type=Path, nargs="+")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    cols, rows = args.grid
    reports = [inspect(f, cols, rows) for f in args.files]
    args.out.write_text(json.dumps(reports, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
