"""Procedural headwear for composed 3D characters (no external assets, fully deterministic).

Every style is built from lathed profiles (rings of points revolved around a vertical axis)
sized to the character's skull: a superellipsoid measured from the chosen head meshes at rest
(width and depth from the upper skull, height from the neck joint to the crown, and the
squareness exponent that hugs the head best: ~2 for round heads, up to 4 for boxy ones). The pieces
are created in world space at rest and parented to the head bone, so they follow every
animation and export to glTF as children of that joint.

Characters face -Y with +Z up (glTF import convention).
"""
import math

import bmesh
import bpy
from mathutils import Matrix, Vector

SEGMENTS = 32


EXPONENTS = (2.0, 2.5, 3.0, 3.5, 4.0)


def spow(v, e):
    return math.copysign(abs(v) ** e, v)


class Skull:
    """Superellipsoid around the head: centre (cx, cy, zs), semi-axes a (x), b (y), c (z) and
    exponent n (2 = ellipsoid, larger = squarer)."""

    def __init__(self, cx, cy, zs, a, b, c, points=(), n=2.0):
        self.cx, self.cy, self.zs, self.a, self.b, self.c = cx, cy, zs, a, b, c
        self.points = points
        self.n = n

    def norm(self, p, n=None):
        n = n or self.n
        return (abs((p.x - self.cx) / self.a) ** n + abs((p.y - self.cy) / self.b) ** n
                + abs((p.z - self.zs) / self.c) ** n) ** (1 / n)

    def margin(self, above, base, limit=1.3):
        """Scale that makes a dome starting at height `above` enclose the head (hair included):
        the largest ellipsoid radius of the vertices above it, never below `base`. Boxy heads
        are capped at `limit` so hats do not balloon; their corners may peek out at the rim."""
        norms = [self.norm(p) for p in self.points if p.z >= above]
        if not norms:
            return base
        need = max(norms) + 0.04
        return max(base, min(limit, need))

    @property
    def top(self):
        return self.zs + self.c

    def scale_at(self, z):
        """Horizontal size of the skull section at height z, relative to its equator."""
        t = abs((z - self.zs) / self.c)
        return max(0.0, 1.0 - t ** self.n) ** (1 / self.n)

    def ring(self, z, band, extra=0.03, limit=1.25):
        """Scale for a ring at height z that hugs the head there: the horizontal extent of the
        vertices within `band` of z, relative to the skull section at z (torus scale units)."""
        n = self.n
        near = [(abs((p.x - self.cx) / self.a) ** n + abs((p.y - self.cy) / self.b) ** n) ** (1 / n)
                for p in self.points if abs(p.z - z) <= band]
        section = max(0.2, self.scale_at(z))
        return min(limit, (max(near) if near else section) / section + extra)

    def fit_exponent(self):
        """Pick the squareness that needs the smallest dome to enclose the upper head."""
        above = self.zs
        best = None
        for n in EXPONENTS:
            need = max((self.norm(p, n) for p in self.points if p.z >= above), default=1.0)
            if best is None or need < best[0] - 0.01:
                best = (need, n)
        self.n = best[1]


def measure(objects, armature, bone):
    """Skull ellipsoid of the head meshes at rest, including hair (so hats sit on top of it)."""
    previous = armature.data.pose_position
    armature.data.pose_position = "REST"
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    points = []
    for obj in objects:
        ev = obj.evaluated_get(graph)
        mesh = ev.to_mesh()
        points.extend(ev.matrix_world @ v.co for v in mesh.vertices)
        ev.to_mesh_clear()
    neck = (armature.matrix_world @ armature.data.bones[bone].head_local).z
    armature.data.pose_position = previous
    bpy.context.view_layer.update()
    if not points:
        raise SystemExit("COMPOSE_ERROR: the head has no geometry to fit headwear to")
    top = max(p.z for p in points)
    neck = min(neck, top - 0.05)
    height = top - neck
    # Width and depth of the skull: the vertices above the lower part of the head (no chins,
    # beards or hair hanging down the back).
    upper = [p for p in points if p.z >= neck + 0.45 * height] or points
    x0, x1 = min(p.x for p in upper), max(p.x for p in upper)
    y0, y1 = min(p.y for p in upper), max(p.y for p in upper)
    c = 0.5 * height
    skull = Skull((x0 + x1) / 2, (y0 + y1) / 2, top - c, (x1 - x0) / 2, (y1 - y0) / 2, c, tuple(upper))
    skull.fit_exponent()
    return skull


def linear(hex_colour):
    """#rrggbb (sRGB) -> linear RGBA for Principled base colours."""
    out = []
    for i in (1, 3, 5):
        v = int(hex_colour[i:i + 2], 16) / 255
        out.append(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4)
    return (*out, 1.0)


def shade(hex_colour, factor):
    """Lighter (>1) or darker (<1) variant of a colour, in sRGB."""
    rgb = [min(255, round(int(hex_colour[i:i + 2], 16) * factor)) for i in (1, 3, 5)]
    return "#" + "".join(f"{v:02x}" for v in rgb)


def material(name, hex_colour, metallic=0.0, roughness=0.8):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = linear(hex_colour)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    return mat


def lathe(profile, centre, aspect=(1.0, 1.0), closed=True, offset=None, z_of=None, segments=SEGMENTS, n=2.0):
    """Revolve a profile [(radius, z), ...] around a vertical axis through `centre` (x, y).

    aspect scales the radius in x and y (elliptical sections); offset(i) -> (dx, dy) shifts ring
    i (bent cones); z_of(ring, segment, z) lets a style shape the rim (crown points); n > 2
    squares the sections (superellipse). A closed profile joins its last ring back to the
    first; rings of radius 0 become poles."""
    bm = bmesh.new()
    rings = []
    for i, (radius, z) in enumerate(profile):
        dx, dy = offset(i) if offset else (0.0, 0.0)
        ring = []
        for k in range(segments):
            phi = 2 * math.pi * k / segments
            zz = z_of(i, k, z) if z_of else z
            cx, cy = spow(math.cos(phi), 2 / n), spow(math.sin(phi), 2 / n)
            ring.append(bm.verts.new((centre[0] + dx + radius * aspect[0] * cx,
                                      centre[1] + dy + radius * aspect[1] * cy, zz)))
        rings.append(ring)
    pairs = list(zip(rings, rings[1:])) + ([(rings[-1], rings[0])] if closed else [])
    for lower, upper in pairs:
        for k in range(segments):
            k2 = (k + 1) % segments
            bm.faces.new((lower[k], lower[k2], upper[k2], upper[k]))
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    # Faces collapsed at poles become degenerate; dissolve them.
    bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=1e-6)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def piece(name, bm, mat, smooth=True):
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    for poly in mesh.polygons:
        poly.use_smooth = smooth
    mesh.materials.append(mat)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def arc(r0, r1, z0, z1, steps, power=1.0):
    """Profile points from (r0, z0) to (r1, z1)."""
    return [(r0 + (r1 - r0) * (i / steps) ** power, z0 + (z1 - z0) * i / steps) for i in range(steps + 1)]


def dome(skull, bottom, margin, thickness):
    """Closed shell over the skull from height `bottom` to the crown (outer then inner surface)."""
    n = skull.n
    u = max(-1.0, min(1.0, (bottom - skull.zs) / (skull.c * margin)))
    t0 = math.asin(spow(u, n / 2))
    steps = 12

    def surface(m, t):
        return (m * abs(math.cos(t)) ** (2 / n), skull.zs + skull.c * m * spow(math.sin(t), 2 / n))

    outer = [surface(margin, t0 + (math.pi / 2 - t0) * i / steps) for i in range(steps + 1)]
    inner_m = margin - thickness
    inner = [surface(inner_m, math.pi / 2 - (math.pi / 2 - t0) * i / steps) for i in range(1, steps + 1)]
    inner[-1] = (inner[-1][0], outer[0][1])
    return lathe(outer + inner, (skull.cx, skull.cy), (skull.a, skull.b), n=n)


def torus(skull, z, scale, minor, segments_minor=10):
    """Ring around the skull at height z; `scale` is the ring radius relative to the skull section."""
    r = scale * skull.scale_at(z)
    mean = (skull.a + skull.b) / 2
    profile = [(r + (minor / mean) * math.cos(2 * math.pi * i / segments_minor),
                z + minor * math.sin(2 * math.pi * i / segments_minor)) for i in range(segments_minor)]
    return lathe(profile, (skull.cx, skull.cy), (skull.a, skull.b), n=skull.n)


def sphere(centre, radius, squash=(1.0, 1.0, 1.0), rings=8, segments=16):
    profile = [(math.sin(math.pi * i / rings), -math.cos(math.pi * i / rings)) for i in range(rings + 1)]
    bm = lathe([(r, z) for r, z in profile], (0.0, 0.0), closed=False, segments=segments)
    bmesh.ops.transform(bm, matrix=Matrix.Translation(centre) @ Matrix.Diagonal((radius * squash[0], radius * squash[1], radius * squash[2], 1)), verts=bm.verts)
    return bm


def brim(skull, z, outer, thickness, droop):
    """Flat ring from inside the skull to `outer` x the equator, drooping towards the edge."""
    inner = 0.6
    steps = 6
    top = [(inner + (outer - inner) * i / steps, z + thickness - droop * (i / steps) ** 2) for i in range(steps + 1)]
    bottom = [(r, zz - thickness) for r, zz in reversed(top)]
    return lathe(top + bottom, (skull.cx, skull.cy), (skull.a, skull.b), n=skull.n)


# ---------------------------------------------------------------- styles

def beanie(skull, colour, name):
    rim = skull.zs + 0.12 * skull.c
    cuff = shade(colour, 0.82)
    m = skull.margin(rim, 1.10)
    out = [piece(f"{name}", dome(skull, rim, m, 0.05), material(f"{name}_knit", colour))]
    out.append(piece(f"{name}_cuff", torus(skull, rim + 0.06 * skull.c, m + 0.03, 0.09 * skull.c), material(f"{name}_cuff", cuff)))
    top = Vector((skull.cx, skull.cy, skull.zs + skull.c * m + 0.08 * skull.c))
    out.append(piece(f"{name}_pompom", sphere(top, 0.16 * skull.c), material(f"{name}_pompom", "#f2efe6")))
    return out


def straw_hat(skull, colour, name):
    rim = skull.zs + 0.30 * skull.c
    m = skull.margin(rim, 1.08)
    crown = dome(skull, rim, m, 0.05)
    # Flatten the crown's top into a low, slightly rounded cylinder look (never into the hair).
    cap = max(skull.zs + skull.c * 0.92 * m, max((p.z for p in skull.points), default=0) + 0.04 * skull.c)
    for v in crown.verts:
        if v.co.z > cap:
            v.co.z = cap + (v.co.z - cap) * 0.35
    straw = material(f"{name}_straw", colour, roughness=0.9)
    out = [piece(name, crown, straw)]
    out.append(piece(f"{name}_brim", brim(skull, rim, 1.85 * m / 1.08, 0.025 * skull.c, 0.18 * skull.c), straw))
    out.append(piece(f"{name}_band", torus(skull, rim + 0.09 * skull.c, m + 0.02, 0.07 * skull.c), material(f"{name}_band", "#a63a2c")))
    return out


def cap(skull, colour, name):
    rim = skull.zs + 0.18 * skull.c
    cloth = material(f"{name}_cloth", colour)
    m = skull.margin(rim, 1.08)
    out = [piece(name, dome(skull, rim, m, 0.05), cloth)]
    # Visor: half an elliptical disc in front (-Y), tilted slightly down.
    bm = bmesh.new()
    a, b = skull.a * m * skull.scale_at(rim), skull.b * m * skull.scale_at(rim)
    reach = 0.75 * b
    thickness = 0.03 * skull.c
    top, bottom = [], []
    steps = 16
    for i in range(steps + 1):
        phi = math.pi + math.pi * i / steps  # 180..360 degrees: the front half (-Y)
        x = skull.cx + 0.85 * a * spow(math.cos(phi), 2 / skull.n)
        y_in = skull.cy + 0.85 * b * spow(math.sin(phi), 2 / skull.n)
        y_out = y_in - reach * abs(math.sin(phi))
        drop = 0.12 * skull.c * abs(math.sin(phi))
        top.append((bm.verts.new((x, y_in, rim + thickness)), bm.verts.new((x, y_out, rim + thickness - drop))))
        bottom.append((bm.verts.new((x, y_in, rim - thickness)), bm.verts.new((x, y_out, rim - thickness - drop))))
    for i in range(steps):
        (ti, to), (ti2, to2) = top[i], top[i + 1]
        (bi, bo), (bi2, bo2) = bottom[i], bottom[i + 1]
        bm.faces.new((ti, ti2, to2, to))
        bm.faces.new((bo, bo2, bi2, bi))
        bm.faces.new((to, to2, bo2, bo))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    out.append(piece(f"{name}_visor", bm, material(f"{name}_visor", shade(colour, 0.85))))
    out.append(piece(f"{name}_button", sphere(Vector((skull.cx, skull.cy, skull.zs + skull.c * m)), 0.06 * skull.c), cloth))
    return out


def wrap_band(skull, z, height, thickness, segments=SEGMENTS):
    """A cloth band shrink-wrapped around the head at height z: for every direction, the
    radius of the furthest head vertex within the band (so it hugs ears, hair and skull alike)
    plus `thickness`, smoothed so it reads as one tight strip. Returns (bmesh, radius_of)."""
    sector = 2 * math.pi / segments
    radii = []
    near = [p for p in skull.points if abs(p.z - z) <= height * 1.2]
    for k in range(segments):
        phi = sector * k
        best = 0.0
        for p in near:
            dx, dy = p.x - skull.cx, p.y - skull.cy
            diff = (math.atan2(dy, dx) - phi + math.pi) % (2 * math.pi) - math.pi
            if abs(diff) <= sector * 1.5:
                best = max(best, math.hypot(dx, dy))
        radii.append(best or skull.scale_at(z) * (skull.a + skull.b) / 2)
    radii = [max(radii[k - 1], radii[k], radii[(k + 1) % segments]) for k in range(segments)]
    radii = [(radii[k - 1] + 2 * radii[k] + radii[(k + 1) % segments]) / 4 + thickness for k in range(segments)]
    bm = bmesh.new()
    profile = [(-0.4, -1.0), (0.4, -1.0), (0.55, 0.0), (0.4, 1.0), (-0.4, 1.0)]  # (outward, up) units
    rings = []
    for k in range(segments):
        phi = sector * k
        c, s_ = math.cos(phi), math.sin(phi)
        rings.append([bm.verts.new((skull.cx + (radii[k] + out * thickness) * c,
                                    skull.cy + (radii[k] + out * thickness) * s_,
                                    z + up * height / 2)) for out, up in profile])
    for k in range(segments):
        a, b = rings[k], rings[(k + 1) % segments]
        for i in range(len(profile)):
            j = (i + 1) % len(profile)
            bm.faces.new((a[i], b[i], b[j], a[j]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm, lambda phi: radii[round(phi / sector) % segments]


def bandana(skull, colour, name):
    z = skull.zs + 0.30 * skull.c
    cloth = material(f"{name}_cloth", colour)
    band, radius_of = wrap_band(skull, z, 0.24 * skull.c, 0.05 * skull.c)
    out = [piece(name, band, cloth)]
    back = Vector((skull.cx, skull.cy + radius_of(math.pi / 2) + 0.03 * skull.c, z))
    out.append(piece(f"{name}_knot", sphere(back, 0.1 * skull.c), cloth))
    for side in (-1, 1):
        tail = back + Vector((side * 0.12 * skull.a, 0.06 * skull.b, -0.25 * skull.c))
        out.append(piece(f"{name}_tail_{'l' if side < 0 else 'r'}", sphere(tail, 0.1 * skull.c, (0.6, 0.35, 1.7)), cloth))
    return out


def crown(skull, colour, name):
    z0 = skull.zs + 0.55 * skull.c
    height = 0.42 * skull.c
    r = 0.78 * skull.scale_at(z0) * 1.02
    wall = 0.06
    profile = [(r, z0), (r, z0 + height), (r - wall, z0 + height), (r - wall, z0)]
    points = 8

    def z_of(ring, segment, z):  # rings 1 and 2 form the rim: points on even segments
        if ring in (1, 2):
            step = SEGMENTS // (2 * points)
            return z if (segment // step) % 2 == 0 else z - 0.55 * height
        return z

    gold = material(f"{name}_metal", colour, metallic=0.7, roughness=0.35)
    out = [piece(name, lathe(profile, (skull.cx, skull.cy), (skull.a, skull.b), z_of=z_of, n=skull.n), gold, smooth=False)]
    front = Vector((skull.cx, skull.cy - skull.b * r - 0.01, z0 + 0.25 * height))
    out.append(piece(f"{name}_gem", sphere(front, 0.07 * skull.c, (1, 0.6, 1)), material(f"{name}_gem", "#c0263a", roughness=0.25)))
    return out


def witch_hat(skull, colour, name):
    rim = skull.zs + 0.30 * skull.c
    cloth = material(f"{name}_cloth", colour)
    m = skull.margin(rim, 1.08)
    base = m * skull.scale_at(rim)
    height = 2.1 * skull.c
    steps = 10
    profile = [(0.0, rim)] + [(base * (1 - (i / steps) ** 0.9), rim + height * i / steps) for i in range(steps + 1)]

    def bend(i):  # the tip leans back (+Y) and a little to the side
        t = max(0, i - 1) / steps
        return (0.10 * skull.a * t * t, 0.55 * skull.b * t ** 2.5)

    out = [piece(name, lathe(profile, (skull.cx, skull.cy), (skull.a, skull.b), offset=bend, n=skull.n), cloth)]
    out.append(piece(f"{name}_brim", brim(skull, rim, 1.9 * m / 1.08, 0.025 * skull.c, 0.12 * skull.c), cloth))
    out.append(piece(f"{name}_band", torus(skull, rim + 0.10 * skull.c, m - 0.04, 0.07 * skull.c), material(f"{name}_band", "#c9a03a", metallic=0.5, roughness=0.4)))
    return out


def flower(skull, colour, name):
    z = skull.zs + 0.35 * skull.c
    side = Vector((skull.cx + skull.a * 1.0 * skull.scale_at(z), skull.cy - 0.15 * skull.b, z))
    petal_r = 0.16 * skull.c
    petals = material(f"{name}_petals", colour, roughness=0.6)
    out = []
    for i in range(5):
        ang = 2 * math.pi * i / 5 + math.pi / 2
        centre = side + Vector((0.0, math.cos(ang) * petal_r * 1.1, math.sin(ang) * petal_r * 1.1))
        out.append(piece(f"{name}_petal_{i}", sphere(centre, petal_r, (0.45, 1.0, 1.0)), petals))
    out.append(piece(f"{name}_centre", sphere(side + Vector((0.03 * skull.c, 0, 0)), 0.1 * skull.c, (0.7, 1, 1)), material(f"{name}_centre", "#f5d142")))
    return out


STYLES = {
    "beanie": beanie,
    "straw_hat": straw_hat,
    "cap": cap,
    "bandana": bandana,
    "crown": crown,
    "witch_hat": witch_hat,
    "flower": flower,
}


def build(style, colour, slot, armature, bone, fit_objects):
    """Create the style's pieces fitted to `fit_objects` and hold them with `bone`."""
    if style not in STYLES:
        raise SystemExit(f"COMPOSE_ERROR: unknown headwear style {style}")
    skull = measure(fit_objects, armature, bone)
    pieces = STYLES[style](skull, colour, f"{slot}_{style}")
    previous = armature.data.pose_position
    armature.data.pose_position = "REST"
    bpy.context.view_layer.update()
    for obj in pieces:
        obj.parent = armature
        obj.parent_type = "BONE"
        obj.parent_bone = bone
        bpy.context.view_layer.update()
        obj.matrix_world = Matrix.Identity(4)  # geometry is already in world space at rest
    armature.data.pose_position = previous
    bpy.context.view_layer.update()
    return pieces
