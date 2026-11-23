"""Crafted character look: real materials, baked definition and outlines (no plastic sheen).

Pack characters (KayKit, Kenney) are textured with palette atlases: every face samples one flat
colour swatch, so lit with plain PBR they read as vinyl toys. This module

- bakes each mesh into its own texture on a fresh UV unwrap: the palette colour darkened by
  ambient occlusion (creases under hair, collars, belts, between limbs) and by concavity, with
  convex edges lifted slightly, so form reads like painted volume;
- bakes the per-cell roughness/metallic map (written by src/character3d.ts) into the same
  layout, so the GLB carries matte cloth/skin and metallic steel in standard glTF channels;
- adds an inverted-hull outline for sprite-sheet renders (dark brown, constant pixel width).

Everything is deterministic: Smart UV Project with fixed parameters, Cycles CPU bakes with a
fixed seed and sample count, images written with fixed settings.
"""
import math
from pathlib import Path

import bpy

BAKE_SIZE = 512
BAKE_SAMPLES = 64
OUTLINE_COLOR = (0.12, 0.08, 0.06)  # dark brown, never pure black (art bible)


def _principled(mat):
    return next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None) if mat and mat.use_nodes else None


def _source(mat, links, nodes, shader, name):
    """Socket feeding `name` on the Principled shader, or a constant node with its value."""
    socket = shader.inputs[name]
    if socket.is_linked:
        return socket.links[0].from_socket
    value = nodes.new("ShaderNodeValue" if name != "Base Color" else "ShaderNodeRGB")
    value.outputs[0].default_value = socket.default_value
    return value.outputs[0]


def _image(name, size, data):
    image = bpy.data.images.new(name, size, size, alpha=False, float_buffer=False, is_data=data)
    image.colorspace_settings.name = "Non-Color" if data else "sRGB"
    return image


def _unwrap(obj):
    """Fresh, non-overlapping UV layout for the bake (keeps the palette UVs for sampling)."""
    mesh = obj.data
    # Names, not layer references: adding a layer reallocates the collection.
    source = mesh.uv_layers.active.name if mesh.uv_layers.active else None
    mesh.uv_layers.new(name="crafted")
    mesh.uv_layers.active = mesh.uv_layers["crafted"]  # bake target
    if source is not None:
        mesh.uv_layers[source].active_render = True  # image nodes keep sampling the palette UVs
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.02, area_weight=0.0,
                             correct_aspect=True, scale_to_bounds=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    return source


def _bake(obj, mats, emit_for, image):
    """Bake an emission graph (built per material by emit_for) into `image` on the crafted UVs."""
    temporary = []
    for mat in mats:
        nodes, links = mat.node_tree.nodes, mat.node_tree.links
        target = nodes.new("ShaderNodeTexImage")
        target.image = image
        nodes.active = target
        emit = nodes.new("ShaderNodeEmission")
        links.new(emit_for(mat, nodes, links), emit.inputs["Color"])
        output = nodes.new("ShaderNodeOutputMaterial")
        links.new(emit.outputs["Emission"], output.inputs["Surface"])
        output.is_active_output = True
        temporary.append((mat, [target, emit, output]))
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.bake(type="EMIT", margin=4, margin_type="EXTEND", use_clear=True)
    for mat, added in temporary:
        for node in added:
            mat.node_tree.nodes.remove(node)
        original = next((n for n in mat.node_tree.nodes if n.type == "OUTPUT_MATERIAL"), None)
        if original is not None:
            original.is_active_output = True


def _definition(height):
    """Colour graph: palette colour x occlusion x concavity (the 'painted volume')."""

    def build(mat, nodes, links):
        shader = _principled(mat)
        colour = _source(mat, links, nodes, shader, "Base Color")
        ao = nodes.new("ShaderNodeAmbientOcclusion")
        ao.samples = 16
        ao.inputs["Distance"].default_value = 0.08 * height
        ao_soft = nodes.new("ShaderNodeMapRange")  # AO 0..1 -> 0.55..1 (shadow never black)
        ao_soft.inputs["To Min"].default_value = 0.55
        ao_soft.inputs["To Max"].default_value = 1.0
        links.new(ao.outputs["AO"], ao_soft.inputs["Value"])
        geometry = nodes.new("ShaderNodeNewGeometry")
        crease = nodes.new("ShaderNodeMapRange")  # pointiness 0.42..0.58 -> 0.88..1.08
        crease.inputs["From Min"].default_value = 0.42
        crease.inputs["From Max"].default_value = 0.58
        crease.inputs["To Min"].default_value = 0.88
        crease.inputs["To Max"].default_value = 1.08
        links.new(geometry.outputs["Pointiness"], crease.inputs["Value"])
        factor = nodes.new("ShaderNodeMath")
        factor.operation = "MULTIPLY"
        links.new(ao_soft.outputs["Result"], factor.inputs[0])
        links.new(crease.outputs["Result"], factor.inputs[1])
        mix = nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.clamp_result = True
        mix.inputs["Factor"].default_value = 1.0
        links.new(colour, mix.inputs["A"])
        links.new(factor.outputs["Value"], mix.inputs["B"])
        return mix.outputs["Result"]

    return build


def _orm(mat, nodes, links):
    """R = 1 (occlusion lives in the colour), G = roughness, B = metallic."""
    shader = _principled(mat)
    combine = nodes.new("ShaderNodeCombineColor")
    combine.inputs["Red"].default_value = 1.0
    links.new(_source(mat, links, nodes, shader, "Roughness"), combine.inputs["Green"])
    links.new(_source(mat, links, nodes, shader, "Metallic"), combine.inputs["Blue"])
    return combine.outputs["Color"]


def _rebuild(mat, colour, orm, uv_name):
    """Material = baked colour + baked ORM on the crafted UVs; low specular for non-metals."""
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    shader = _principled(mat)
    for node in [n for n in nodes if n.type in ("TEX_IMAGE", "SEPARATE_COLOR", "UVMAP", "VALUE", "RGB")]:
        nodes.remove(node)
    uv = nodes.new("ShaderNodeUVMap")
    uv.uv_map = "UVMap"  # the crafted layer's final name (renamed after the bake)
    base = nodes.new("ShaderNodeTexImage")
    base.image = colour
    links.new(uv.outputs["UV"], base.inputs["Vector"])
    links.new(base.outputs["Color"], shader.inputs["Base Color"])
    data = nodes.new("ShaderNodeTexImage")
    data.image = orm
    links.new(uv.outputs["UV"], data.inputs["Vector"])
    split = nodes.new("ShaderNodeSeparateColor")
    links.new(data.outputs["Color"], split.inputs["Color"])
    links.new(split.outputs["Green"], shader.inputs["Roughness"])
    links.new(split.outputs["Blue"], shader.inputs["Metallic"])
    if "Specular IOR Level" in shader.inputs:
        shader.inputs["Specular IOR Level"].default_value = 0.25


def bake_crafted(armature, bake_dir):
    """Bake every character mesh (at rest) into its own crafted colour + ORM textures."""
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.seed = 0
    scene.cycles.samples = BAKE_SAMPLES
    scene.cycles.use_denoising = False
    scene.render.bake.use_selected_to_active = False
    out = Path(bake_dir)
    out.mkdir(parents=True, exist_ok=True)
    previous = armature.data.pose_position
    armature.data.pose_position = "REST"
    bpy.context.view_layer.update()
    meshes = sorted((o for o in scene.objects if o.type == "MESH"), key=lambda o: o.name)
    height = max((max((o.matrix_world @ v.co).z for v in o.data.vertices) for o in meshes if o.data.vertices), default=2.0)
    for obj in meshes:
        # A private material per object: parts sharing a material get separate bake images.
        for slot in obj.material_slots:
            if slot.material is not None:
                slot.material = slot.material.copy()
                slot.material.name = f"{obj.name}_{slot.material.name.split('.')[0]}"
        mats = [s.material for s in obj.material_slots if _principled(s.material) is not None]
        if not mats:
            continue
        source = _unwrap(obj)
        colour = _image(f"{obj.name}_crafted", BAKE_SIZE, data=False)
        orm = _image(f"{obj.name}_orm", BAKE_SIZE, data=True)
        _bake(obj, mats, _definition(height), colour)
        _bake(obj, mats, _orm, orm)
        for image in (colour, orm):
            image.filepath_raw = str(out / f"{image.name}.png")
            image.file_format = "PNG"
            image.save()
        for mat in mats:
            _rebuild(mat, colour, orm, "crafted")
        # The crafted layout becomes the only UV map (glTF TEXCOORD_0).
        if source is not None:
            obj.data.uv_layers.remove(obj.data.uv_layers[source])
        crafted = obj.data.uv_layers["crafted"]
        crafted.active = True
        crafted.active_render = True
        crafted.name = "UVMap"
    armature.data.pose_position = previous
    bpy.context.view_layer.update()


def outline_material():
    """Inverted-hull shell shader: dark brown where the flipped shell faces the camera, else see-through."""
    mat = bpy.data.materials.get("Character outline")
    if mat is not None:
        return mat
    mat = bpy.data.materials.new("Character outline")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    nodes.clear()
    geometry = nodes.new("ShaderNodeNewGeometry")
    line = nodes.new("ShaderNodeEmission")
    line.inputs["Color"].default_value = (*OUTLINE_COLOR, 1.0)
    clear = nodes.new("ShaderNodeBsdfTransparent")
    # Line only for camera rays on front-facing shell faces; everything else (shadow, bounce and
    # back-facing rays) passes straight through, so the shell never shades the character.
    path = nodes.new("ShaderNodeLightPath")
    not_camera = nodes.new("ShaderNodeMath")
    not_camera.operation = "SUBTRACT"
    not_camera.inputs[0].default_value = 1.0
    links.new(path.outputs["Is Camera Ray"], not_camera.inputs[1])
    hide = nodes.new("ShaderNodeMath")
    hide.operation = "MAXIMUM"
    links.new(geometry.outputs["Backfacing"], hide.inputs[0])
    links.new(not_camera.outputs["Value"], hide.inputs[1])
    mix = nodes.new("ShaderNodeMixShader")
    links.new(hide.outputs["Value"], mix.inputs["Fac"])
    links.new(line.outputs["Emission"], mix.inputs[1])
    links.new(clear.outputs["BSDF"], mix.inputs[2])
    output = nodes.new("ShaderNodeOutputMaterial")
    links.new(mix.outputs["Shader"], output.inputs["Surface"])
    return mat


def add_outlines(thickness):
    """Inverted hull on every mesh: a Solidify shell pushed out by `thickness` (metres) with flipped
    normals, drawn with the outline material. Returns the modifiers (to hide them for normal passes)."""
    mat = outline_material()
    modifiers = []
    for obj in sorted((o for o in bpy.context.scene.objects if o.type == "MESH"), key=lambda o: o.name):
        count = len(obj.material_slots)
        obj.data.materials.append(mat)
        mod = obj.modifiers.new("Outline", "SOLIDIFY")
        mod.thickness = thickness
        mod.offset = 1.0
        mod.use_flip_normals = True
        mod.use_rim = False
        mod.use_even_offset = True
        mod.material_offset = count  # shell faces index past the last slot -> clamped to the outline
        modifiers.append(mod)
    return modifiers
