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
