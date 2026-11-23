"""Assemble a rigged character from library parts and export one animated GLB.

    blender --background --factory-startup --python compose_character.py -- spec.json

The spec (written by src/character3d.ts, all paths absolute):
    {
      "parts": [{"slot": "body", "file": ".../Knight.glb", "objects": ["Knight_Body"],
                 "texture": ".../body.png" | null, "bone": "handslot.r" | null,
                 "attach": "head" | "tail"},
                {"slot": "headwear", "procedural": "beanie", "color": "#b8322a",
                 "fit": "head", "bone": "head"}, ...],
      "animations": [{"file": ".../Rig_Medium_General.glb", "clips": ["Idle_A", ...]}, ...],
      "out": ".../knight.glb",
      "preview": {"dir": "...", "action": "Walking_A", "frames": 8, "size": 256} | null,
      "sheet": {"dir": "...", "clips": [...], "directions": 8, "frames": 8, "size": 128,
                "elevation": 30, "style": "painted", "normals": true, "samples": 16,
                "pixels_per_unit": null} | null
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
import headwear  # noqa: E402  (procedural hats, next to this script)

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
        if not part.get("procedural"):
            by_file.setdefault(part["file"], []).append(part)
    by_slot = {}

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
            slot = wanted[base_name(obj.name)]["slot"]
            obj.name = f"{slot}_{base_name(obj.name)}"
            by_slot.setdefault(slot, []).append(obj)
    if base is None:
        raise SystemExit("COMPOSE_ERROR: no armature among the selected parts")

    # Procedural headwear, fitted to the head that was just assembled.
    for part in spec["parts"]:
        if part.get("procedural"):
            fit = sorted(by_slot.get(part["fit"], []), key=lambda o: o.name)
            headwear.build(part["procedural"], part["color"], part["slot"], base, part["bone"], fit)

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

    render_settings(scene, int(config.get("size", 256)), 24)

    out = Path(config["dir"])
    out.mkdir(parents=True, exist_ok=True)
    for i in range(count):
        scene.frame_set(start + round(i * (end - start) / count))
        scene.render.filepath = str(out / f"frame_{i:02d}.png")
        bpy.ops.render.render(write_still=True)


def render_settings(scene, size, samples):
    """Deterministic CPU Cycles, transparent film, no metadata stamps."""
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.seed = 0
    scene.cycles.use_animated_seed = False
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    if hasattr(scene.cycles, "denoising_use_gpu"):
        scene.cycles.denoising_use_gpu = False
    scene.render.film_transparent = True
    scene.render.resolution_x = scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "Standard"
    for flag in ("use_stamp", "use_stamp_date", "use_stamp_time", "use_stamp_render_time"):
        if hasattr(scene.render, flag):
            setattr(scene.render, flag, False)


def paint_materials():
    """Painted look: brush-stroke value variation and a slight relief over every palette texture.

    Same idea as scripts/buildings/core/painted_materials.py, applied on top of the part's
    texture (in object space, so strokes follow each part and stay put while it animates)."""
    for mat in sorted(bpy.data.materials, key=lambda m: m.name):
        if not mat.use_nodes or mat.get("painted"):
            continue
        nodes, links = mat.node_tree.nodes, mat.node_tree.links
        shader = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
        image = next((n for n in nodes if n.type == "TEX_IMAGE"), None)
        if shader is None:
            continue
        coords = nodes.new("ShaderNodeTexCoord")
        strokes = nodes.new("ShaderNodeTexNoise")
        strokes.inputs["Scale"].default_value = 7.0
        strokes.inputs["Detail"].default_value = 2.5
        strokes.inputs["Roughness"].default_value = 0.6
        strokes.inputs["Distortion"].default_value = 0.3
        links.new(coords.outputs["Object"], strokes.inputs["Vector"])
        tone = nodes.new("ShaderNodeMapRange")  # noise 0..1 -> brightness 0.82..1.14
        tone.inputs["To Min"].default_value = 0.82
        tone.inputs["To Max"].default_value = 1.14
        links.new(strokes.outputs["Fac"], tone.inputs["Value"])
        mix = nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.inputs["Factor"].default_value = 1.0
        if image is not None:
            links.new(image.outputs["Color"], mix.inputs["A"])
        else:  # procedural headwear: a flat base colour
            mix.inputs["A"].default_value = shader.inputs["Base Color"].default_value
        links.new(tone.outputs["Result"], mix.inputs["B"])
        links.new(mix.outputs["Result"], shader.inputs["Base Color"])
        bump = nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.25
        bump.inputs["Distance"].default_value = 0.01
        links.new(strokes.outputs["Fac"], bump.inputs["Height"])
        links.new(bump.outputs["Normal"], shader.inputs["Normal"])
        shader.inputs["Roughness"].default_value = 0.85
        if "Specular IOR Level" in shader.inputs:
            shader.inputs["Specular IOR Level"].default_value = 0.1
        mat["painted"] = True


def normal_material():
    """Emission material writing the camera-space normal as colour (Godot normal-map convention)."""
    mat = bpy.data.materials.new("Screen-space normals")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    nodes.clear()
    geo = nodes.new("ShaderNodeNewGeometry")
    to_camera = nodes.new("ShaderNodeVectorTransform")
    to_camera.vector_type = "NORMAL"
    to_camera.convert_from = "WORLD"
    to_camera.convert_to = "CAMERA"
    links.new(geo.outputs["Normal"], to_camera.inputs["Vector"])
    # Cycles camera space: +X right, +Y up, +Z into the screen. Flip Z so a normal facing the
    # camera encodes as (0.5, 0.5, 1.0); render with the "Raw" view transform (no sRGB curve).
    half = nodes.new("ShaderNodeVectorMath")
    half.operation = "MULTIPLY_ADD"
    half.inputs[1].default_value = (0.5, 0.5, -0.5)
    half.inputs[2].default_value = (0.5, 0.5, 0.5)
    links.new(to_camera.outputs["Vector"], half.inputs[0])
    emit = nodes.new("ShaderNodeEmission")
    links.new(half.outputs["Vector"], emit.inputs["Color"])
    out = nodes.new("ShaderNodeOutputMaterial")
    links.new(emit.outputs["Emission"], out.inputs["Surface"])
    return mat


DIRECTIONS = {
    8: ["s", "sw", "w", "nw", "n", "ne", "e", "se"],
    4: ["s", "w", "n", "e"],
}
FACING = {"s": (0, -1), "sw": (-1, -1), "w": (-1, 0), "nw": (-1, 1), "n": (0, 1), "ne": (1, 1), "e": (1, 0), "se": (1, -1)}


FEET_ROW = 0.85  # with a fixed pixels_per_unit: the feet's row as a fraction of the frame height


def render_sheet(armature, config):
    """Render every clip in every direction from one fixed orthographic camera.

    Characters face -Y (towards the camera) at rest: that is direction "s". The camera never
    moves; the armature turns, so light and framing stay identical in every frame."""
    scene = bpy.context.scene
    clips = [bpy.data.actions.get(name) for name in config["clips"]]
    missing = [n for n, a in zip(config["clips"], clips) if a is None]
    if missing:
        raise SystemExit(f"COMPOSE_ERROR: sheet clips not in the selected animation sets: {', '.join(missing)}")
    count = int(config["frames"])
    directions = DIRECTIONS[int(config["directions"])]
    elevation = math.radians(float(config["elevation"]))
    if config.get("style") == "painted":
        paint_materials()

    def samples(action):
        start, end = (int(v) for v in action.frame_range)
        return [start + round(i * (end - start) / count) for i in range(count)]

    # The glTF importer leaves objects in quaternion mode, where rotation_euler is ignored.
    armature.rotation_mode = "XYZ"
    # Fixed framing: the exact screen extents of every sampled pose in every direction, so the
    # character fills the frame without ever being cropped. The root stays at the horizontal
    # centre so the anchor (feet) is the same pixel in every frame.
    points = []
    armature.rotation_euler = (0, 0, 0)
    for action in clips:
        bind(armature, action)
        for frame in samples(action):
            scene.frame_set(frame)
            graph = bpy.context.evaluated_depsgraph_get()
            for obj in scene.objects:
                if obj.type != "MESH" or obj.hide_render:
                    continue
                ev = obj.evaluated_get(graph)
                mesh = ev.to_mesh()
                points.extend(tuple(ev.matrix_world @ v.co) for v in mesh.vertices)
                ev.to_mesh_clear()
    half, top, bottom = 0.0, -math.inf, math.inf
    ce, se = math.cos(elevation), math.sin(elevation)
    for d in directions:
        fx, fy = FACING[d]
        angle = math.atan2(fx, -fy)
        ca, sa = math.cos(angle), math.sin(angle)
        for x, y, z in points:
            sx = x * ca - y * sa
            sy = z * ce + (x * sa + y * ca) * se
            half = max(half, abs(sx))
            top = max(top, sy)
            bottom = min(bottom, sy)
    px = int(config["size"])
    cropped = False
    if config.get("pixels_per_unit"):
        # Fixed scale shared by every character of a game: the feet sit at FEET_ROW of the
        # frame; anything that does not fit is cropped (and reported).
        size = px / float(config["pixels_per_unit"])
        screen_centre = size * (FEET_ROW - 0.5)
        cropped = half > size / 2 or top > screen_centre + size / 2 or bottom < screen_centre - size / 2
    else:
        size = max(2 * half, top - bottom) * 1.04
        screen_centre = (top + bottom) / 2
    reach = max(math.hypot(x, y) for x, y, _ in points)
    high = max(z for _, _, z in points)

    camera = bpy.data.objects.new("Sheet camera", bpy.data.cameras.new("Sheet camera"))
    scene.collection.objects.link(camera)
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = size
    view = Vector((0, -math.cos(elevation), math.sin(elevation)))  # from the target towards the camera
    up = Vector((0, math.sin(elevation), math.cos(elevation)))      # screen up in world space
    camera.location = up * screen_centre + view * (reach + high + 10)
    camera.rotation_euler = (-view).to_track_quat("-Z", "Y").to_euler()
    scene.camera = camera
    # Key light from the upper left of the screen, cool fill, soft sky.
    sun = bpy.data.objects.new("Sheet sun", bpy.data.lights.new("Sheet sun", "SUN"))
    sun.data.energy = 4.0
    sun.data.angle = 0.08
    sun.rotation_euler = (math.radians(50), 0, math.radians(-35))
    scene.collection.objects.link(sun)
    fill = bpy.data.objects.new("Sheet fill", bpy.data.lights.new("Sheet fill", "SUN"))
    fill.data.energy = 0.8
    fill.data.color = (0.75, 0.85, 1.0)
    fill.rotation_euler = (math.radians(70), 0, math.radians(150))
    scene.collection.objects.link(fill)
    world = bpy.data.worlds.new("Sheet world")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs[1].default_value = 0.35
    scene.world = world

    render_settings(scene, px, int(config.get("samples", 16)))
    out = Path(config["dir"])
    out.mkdir(parents=True, exist_ok=True)
    normals = normal_material() if config.get("normals") else None
    layer = bpy.context.view_layer
    meta = {"size": px, "directions": directions, "clips": {}, "pixels_per_unit": round(px / size, 3), "cropped": cropped}
    for action in clips:
        bind(armature, action)
        frames = samples(action)
        fps = scene.render.fps / scene.render.fps_base
        meta["clips"][action.name] = {"seconds": (action.frame_range[1] - action.frame_range[0]) / fps, "frames": len(frames)}
        for d in directions:
            fx, fy = FACING[d]
            armature.rotation_euler = (0, 0, math.atan2(fx, -fy))
            for i, frame in enumerate(frames):
                scene.frame_set(frame)
                layer.material_override = None
                scene.render.filepath = str(out / f"{action.name}__{d}__{i:02d}.png")
                bpy.ops.render.render(write_still=True)
                if normals:
                    layer.material_override = normals
                    scene.cycles.use_denoising = False
                    scene.view_settings.view_transform = "Raw"
                    scene.render.filepath = str(out / f"normal__{action.name}__{d}__{i:02d}.png")
                    bpy.ops.render.render(write_still=True)
                    scene.cycles.use_denoising = True
                    scene.view_settings.view_transform = "Standard"
    layer.material_override = None
    armature.rotation_euler = (0, 0, 0)
    # Where the character's feet (world origin) land in each frame, for the sprite offset.
    origin_y = (screen_centre - 0.0) / size  # fraction of the frame above the origin's screen row
    meta["anchor"] = [px / 2, round(px * (0.5 + origin_y), 2)]
    (out / "sheet.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")


def main():
    spec = json.loads(Path(sys.argv[sys.argv.index("--") + 1]).read_text(encoding="utf-8"))
    armature = assemble(spec)
    if spec.get("out"):
        export(spec)
    if spec.get("preview"):
        preview(armature, spec["preview"])
    if spec.get("sheet"):
        render_sheet(armature, spec["sheet"])


if __name__ == "__main__":
    main()
