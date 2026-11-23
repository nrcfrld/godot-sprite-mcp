"""Assemble a rigged character from library parts and export one animated GLB.

    blender --background --factory-startup --python compose_character.py -- spec.json

The spec (written by src/character3d.ts, all paths absolute):
    {
      "parts": [{"slot": "body", "file": ".../Knight.glb", "objects": ["Knight_Body"],
                 "texture": ".../body.png" | null, "bone": "handslot.r" | null,
                 "attach": "head" | "tail"}, ...],
      "animations": [{"file": ".../Rig_Medium_General.glb", "clips": ["Idle_A", ...]}, ...],
      "out": ".../knight.glb",
      "preview": {"dir": "...", "action": "Walking_A", "frames": 8, "size": 256} | null
    }

Skinned parts are rebound to one shared armature (all parts use the same bone names);
bone-parented parts keep their bone; props (no armature) are parented to the slot bone at
its rest frame. Every part gets its own copy of its material so recolouring one part never
changes another. Clips come from the animation files; their mannequin meshes are discarded.
"""
import json
from pathlib import Path
import re
import sys

import bpy
import math

from mathutils import Matrix, Vector

# Maps a mesh imported Z-up (glTF +Y baked to +Z) back onto the bone's +Y axis.
Y_UP_TO_BONE = Matrix.Rotation(-math.pi / 2, 4, "X")


def import_gltf(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(path))
    return sorted((o for o in bpy.data.objects if o not in before), key=lambda o: o.name)


def base_name(name):
    """Name without Blender's '.001' de-duplication suffix (files share names like 'body-mesh')."""
    return re.sub(r"\.\d{3}$", "", name)


def remove(objects):
    for obj in objects:
        if obj.name in bpy.data.objects:
            bpy.data.objects.remove(obj, do_unlink=True)


def own_material(obj, slot, texture):
    """Give the part a private copy of each material, optionally pointing at a recoloured texture."""
    for index, mat_slot in enumerate(obj.material_slots):
        source = mat_slot.material
        if source is None:
            continue
        mat = source.copy()
        mat.name = f"{slot}_{source.name}"
        if texture and mat.use_nodes:
            image = bpy.data.images.get(f"{slot}_texture") or bpy.data.images.load(texture)
            image.name = f"{slot}_texture"
            for node in mat.node_tree.nodes:
                if node.type == "TEX_IMAGE":
                    node.image = image
        obj.material_slots[index].material = mat


def assemble(spec):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    base = None
    by_file = {}
    for part in spec["parts"]:
        by_file.setdefault(part["file"], []).append(part)

    # Character files first (they bring the armature), props last; alphabetical within each group.
    for file in sorted(by_file, key=lambda f: (any(p.get("bone") for p in by_file[f]), f)):
        actions_before = set(bpy.data.actions)
        new = import_gltf(file)
        # Clips come only from the requested animation sets, not from part files that embed them.
        for action in set(bpy.data.actions) - actions_before:
            bpy.data.actions.remove(action)
        armature = next((o for o in new if o.type == "ARMATURE"), None)
        if base is None and armature is not None:
            base = armature
            base.name = "Skeleton"
        wanted = {}
        for part in by_file[file]:
            for name in part["objects"]:
                wanted[name] = part
        keep = []
        for obj in new:
            part = wanted.get(base_name(obj.name))
            if part is None or obj.type != "MESH":
                continue
            world = obj.matrix_world.copy()
            if part.get("bone"):  # prop held in a hand slot
                # Props are authored Y-up for a bone-local frame (bone axis = +Y); the glTF
                # importer bakes Y-up -> Z-up into the mesh, so undo that before placing it.
                local = Y_UP_TO_BONE @ obj.matrix_basis.copy()
                obj.parent = base
                obj.parent_type = "BONE"
                obj.parent_bone = part["bone"]
                bpy.context.view_layer.update()
                frame = base.pose.bones[part["bone"]].matrix.copy()
                if part.get("attach") == "tail":  # rigs without hand bones: hold at the end of the arm
                    frame = frame @ Matrix.Translation((0, base.data.bones[part["bone"]].length, 0))
                obj.matrix_world = base.matrix_world @ frame @ local
            elif obj.parent_type == "BONE":
                bone = obj.parent_bone
                obj.parent = base
                obj.parent_type = "BONE"
                obj.parent_bone = bone
                obj.matrix_world = world
            else:
                obj.parent = base
                obj.matrix_world = world
            for mod in obj.modifiers:
                if mod.type == "ARMATURE":
                    mod.object = base
            own_material(obj, part["slot"], part.get("texture"))
            keep.append(obj)
        missing = sorted(set(wanted) - {base_name(o.name) for o in keep})
        if missing:
            raise SystemExit(f"COMPOSE_ERROR: objects not found in {Path(file).name}: {', '.join(missing)}")
        remove([o for o in new if o not in keep and o is not base])
        for obj in keep:  # unique, deterministic node names in the GLB
            obj.name = f"{wanted[base_name(obj.name)]['slot']}_{base_name(obj.name)}"
    if base is None:
        raise SystemExit("COMPOSE_ERROR: no armature among the selected parts")

    # Animation clips: import each set, keep its actions, drop its mannequin and armature.
    seen = set()
    for entry in spec["animations"]:
        clips = set(entry["clips"])
        before = set(bpy.data.actions)
        remove(import_gltf(entry["file"]))
        for action in sorted(set(bpy.data.actions) - before, key=lambda a: a.name):
            name = base_name(action.name)
            if name not in clips or name in seen:
                bpy.data.actions.remove(action)
                continue
            action.name = name
            action.use_fake_user = True
            seen.add(name)
    base.animation_data_create()
    bpy.context.view_layer.update()
    return base


def bind(armature, action):
    armature.animation_data.action = action
    slots = getattr(action, "slots", None)
    if slots:
        armature.animation_data.action_slot = slots[0]


def export(spec):
    bpy.ops.object.select_all(action="DESELECT")
    bpy.ops.export_scene.gltf(
        filepath=spec["out"], export_format="GLB", use_selection=False,
        export_animations=True, export_animation_mode="ACTIONS", export_skins=True,
        export_yup=True, export_apply=False, export_cameras=False, export_lights=False, export_extras=False,
    )


def preview(armature, config):
    """Render evenly spaced frames of one action from a fixed three-quarter camera."""
    action = bpy.data.actions.get(config["action"])
    if action is None:
        raise SystemExit(f"COMPOSE_ERROR: preview action {config['action']!r} is not in the selected animation sets")
    bind(armature, action)
    scene = bpy.context.scene
    start, end = (int(v) for v in action.frame_range)
    count = int(config.get("frames", 8))

    # Frame the character from its rest-pose bounds so every frame uses the same camera.
    scene.frame_set(start)
    graph = bpy.context.evaluated_depsgraph_get()
    pts = []
    for obj in scene.objects:
        if obj.type == "MESH":
            ev = obj.evaluated_get(graph)
            pts += [ev.matrix_world @ Vector(c) for c in ev.bound_box]
    low = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    high = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    center = (low + high) / 2
    extent = high - low
    size = max(extent.x, extent.y, extent.z, 0.5)

    camera = bpy.data.objects.new("Preview camera", bpy.data.cameras.new("Preview camera"))
    scene.collection.objects.link(camera)
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = size * 1.25
    camera.location = center + Vector((size * 1.5, -size * 2.0, size * 1.1))
    camera.rotation_euler = (center - camera.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = camera
    sun = bpy.data.objects.new("Preview sun", bpy.data.lights.new("Preview sun", "SUN"))
    sun.data.energy = 4.5
    sun.data.angle = 0.1
    sun.rotation_euler = (0.9, 0.2, -0.6)
    scene.collection.objects.link(sun)
    world = bpy.data.worlds.new("Preview world")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs[1].default_value = 1.3
    scene.world = world

    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.seed = 0
    scene.cycles.samples = 24
    scene.cycles.use_denoising = True
    scene.render.film_transparent = True
    scene.render.resolution_x = scene.render.resolution_y = int(config.get("size", 256))
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "Standard"
    for flag in ("use_stamp", "use_stamp_date", "use_stamp_time", "use_stamp_render_time"):
        if hasattr(scene.render, flag):
            setattr(scene.render, flag, False)

    out = Path(config["dir"])
    out.mkdir(parents=True, exist_ok=True)
    for i in range(count):
        scene.frame_set(start + round(i * (end - start) / count))
        scene.render.filepath = str(out / f"frame_{i:02d}.png")
        bpy.ops.render.render(write_still=True)


def main():
    spec = json.loads(Path(sys.argv[sys.argv.index("--") + 1]).read_text(encoding="utf-8"))
    armature = assemble(spec)
    export(spec)
    if spec.get("preview"):
        preview(armature, spec["preview"])


if __name__ == "__main__":
    main()
