"""Writes the synthetic STEP fixtures used by scripts/test-cad.ts.

    python3 -I synthetic_step.py <outDir>

Parts are built with gmsh/OpenCASCADE in millimetres. gmsh's STEP writer does
not store body names, so they are written into the PRODUCT entities afterwards,
the way CAD tools export assemblies.
"""

import os
import re
import sys

sys.path.insert(0, os.environ.get("GMSH_PYTHON_DIR", ""))
import gmsh  # noqa: E402

occ = None


def box(x, y, z, dx, dy, dz):
    return occ.addBox(x, y, z, dx, dy, dz)


def tim_stack():
    # Same layers as tutorial 1: 20 x 20 mm, silicon 0.5 / TIM 0.2 / copper 2.0.
    return [("DIE", box(0, 0, 0, 20, 20, 0.5)), ("TIM_PAD", box(0, 0, 0.5, 20, 20, 0.2)), ("SPREADER_CU", box(0, 0, 0.7, 20, 20, 2.0))]


def chip_on_spreader():
    # A 10 x 10 mm chip on a 30 x 30 mm spreader: heat spreads sideways (3D). The TIM is
    # a contact resistance in the spec, so the tetrahedral mesher can afford this case too.
    return [("SPREADER_CU", box(0, 0, 0, 30, 30, 2.0)), ("DIE", box(10, 10, 2.0, 10, 10, 0.5))]


def bilayer():
    # Copper 1 mm under silicon 0.5 mm, 20 x 20 mm: bends like a bimetal when heated (warpage tests).
    return [("BASE_CU", box(0, 0, 0, 20, 20, 1.0)), ("CHIP_SI", box(0, 0, 1.0, 20, 20, 0.5))]


def overlap():
    # Two blocks that intersect: must be reported, not meshed.
    return [("BLOCK_A", box(0, 0, 0, 10, 10, 10)), ("BLOCK_B", box(5, 5, 5, 10, 10, 10))]


def rod():
    # Two cylinders in series, r = 2 mm: copper z 0..10, brass z 10..20.
    return [("ROD_CU", occ.addCylinder(0, 0, 0, 0, 0, 10, 2)), ("ROD_BRASS", occ.addCylinder(0, 0, 10, 0, 0, 10, 2))]


def heatsink_air():
    # Five 1.5 mm fins on a 40 x 30 x 3 mm base, heater block underneath; fused into one solid.
    base = box(0, 0, 2, 40, 30, 3)
    fins = [box(1 + i * 8.625, 0, 5, 1.5, 30, 15) for i in range(5)]
    sink, _ = occ.fuse([(3, base)], [(3, f) for f in fins])
    return [("HEATER", box(10, 5, 0, 20, 20, 2)), ("HEATSINK_AL", sink[0][1])]


def wedge_heater(high=10, low=5):
    # A 20 x 20 mm copper block whose top slopes from 10 mm (x = 0) to 5 mm (x = 20): the sloped
    # face (20 x 20.6155 mm = 412.31 mm², normal (0.2425, 0, 0.9701)) is the heater for face groups.
    pts = [occ.addPoint(x, 0, z) for x, z in ((0, 0), (20, 0), (20, low), (0, high))]
    lines = [occ.addLine(pts[i], pts[(i + 1) % 4]) for i in range(4)]
    face = occ.addPlaneSurface([occ.addCurveLoop(lines)])
    out = occ.extrude([(2, face)], 0, 20, 0)
    return [("WEDGE_CU", next(t for d, t in out if d == 3))]


def channel_plate(vent=False):
    # A closed-channel cold plate: 60 x 40 x 10 mm with a U channel of Ø6 mm at mid-height: two bores
    # from the x = 0 face (y = 12 and y = 28, 48 mm deep) joined by a cross bore at x = 48. The only
    # openings are the two ports on the x = 0 face (centres (0, 12, 5) and (0, 28, 5)).
    # Round joints (a ball at each corner) keep every bore end inside material-free space: square
    # bore ends would leave half-disc faces that later booleans cannot handle. The balls are wider
    # than the bores (r 3.6): a ball of the bore's radius meets it tangentially, a seam that meshes
    # into one sliver cell, which alone made the solver diverge.
    plate = box(0, 0, 0, 60, 40, 10)
    bores = [occ.addCylinder(0, y, 5, 48, 0, 0, 3) for y in (12, 28)]
    cross = occ.addCylinder(48, 12, 5, 0, 16, 0, 3)
    balls = [occ.addSphere(48, y, 5, 3.6) for y in (12, 28)]
    extra = [(3, occ.addCylinder(24, 12, 10, 0, 0, -6, 1))] if vent else []  # an unplugged Ø2 drilling from the top
    channel, _ = occ.fuse([(3, bores[0])], [(3, bores[1]), (3, cross)] + [(3, b) for b in balls] + extra)
    body, _ = occ.cut([(3, plate)], channel)
    return [("PLATE_AL", body[0][1])]


def pinfin_coldplate():
    # A small pin-fin cold plate laid out like a typical benchmark plate: a base with two
    # countersunk mounting holes (so the base is not a prism) and staggered elliptical pins,
    # 2 x 1 mm and 2 mm tall, standing on it as separate, unnamed bodies.
    base = box(0, 0, 0, 40, 24, 2)
    holes = []
    for x in (3, 37):
        holes.append((3, occ.addCylinder(x, 12, 0, 0, 0, 2, 1.0)))
        holes.append((3, occ.addCone(x, 12, 1.2, 0, 0, 0.8, 1.0, 1.8)))
    plate, _ = occ.cut([(3, base)], holes)
    parts = [(None, plate[0][1])]
    for i in range(11):
        x = 9 + 2.2 * i
        for j in range(6 if i % 2 == 0 else 5):
            y = 6.5 + 2.2 * j + (1.1 if i % 2 else 0)
            disk = occ.addDisk(x, y, 2, 1.0, 0.5)
            ext = occ.extrude([(2, disk)], 0, 0, 2)
            parts.append((None, [t for d, t in ext if d == 3][0]))
    return parts


def detailed_plate():
    # A 40 x 30 x 4 mm aluminium plate with the details defeaturing removes: rounded vertical
    # edges (r 1), two Ø3 through holes, a Ø2 blind hole 2 mm deep, a 0.6 mm chamfer (it runs round the
    # whole top: the rounded corners make the top edges tangent-continuous),
    # an embossed logo (4 x 2 x 0.3 mm) on top; and a separate 3 x 3 x 0.2 mm label lying on it.
    # Without the details it is exactly the 40 x 30 x 4 mm box (4800 mm³).
    plate = box(0, 0, 0, 40, 30, 4)
    logo = box(18, 13, 4, 4, 2, 0.3)
    body, _ = occ.fuse([(3, plate)], [(3, logo)])
    occ.synchronize()
    vertical = [c for _, c in occ.getEntitiesInBoundingBox(-0.1, -0.1, -0.1, 40.1, 30.1, 4.1, 1)
                if abs(occ.getBoundingBox(1, c)[5] - occ.getBoundingBox(1, c)[2] - 4) < 1e-6
                and abs(occ.getBoundingBox(1, c)[3] - occ.getBoundingBox(1, c)[0]) < 1e-6]
    body = occ.fillet([body[0][1]], vertical, [1.0])
    occ.synchronize()
    # The top edge along x at y = 0 (z = 4): a 0.6 mm chamfer.
    edge = [c for _, c in occ.getEntitiesInBoundingBox(0.5, -0.1, 3.9, 39.5, 0.1, 4.1, 1)]
    face = [f for _, f in occ.getEntitiesInBoundingBox(-0.1, -0.1, -0.1, 40.1, 0.1, 4.1, 2)]
    body = occ.chamfer([body[0][1]], edge, face, [0.6])
    holes = [(3, occ.addCylinder(x, y, 0, 0, 0, 4, 1.5)) for x, y in ((6, 6), (34, 24))]
    holes.append((3, occ.addCylinder(30, 8, 4, 0, 0, -2, 1.0)))
    body, _ = occ.cut([(3, body[0][1])], holes)
    return [("PLATE_AL", body[0][1]), ("LABEL", box(6, 20, 4, 3, 3, 0.2))]


def gap_stack():
    # A 20 x 20 mm die (0.5 mm) under a copper spreader (2 mm) with a 0.1 mm modelled gap between
    # them (z 0.5 .. 0.6): the gap a thermal interface material fills.
    return [("DIE", box(0, 0, 0, 20, 20, 0.5)), ("SPREADER_CU", box(0, 0, 0.6, 20, 20, 2.0))]


FIXTURES = {
    "tim-stack.step": ("TIM_STACK", tim_stack),
    "chip-on-spreader.step": ("CHIP_ASSEMBLY", chip_on_spreader),
    "bilayer.step": ("BILAYER", bilayer),
    "rod.step": ("ROD_ASSEMBLY", rod),
    "heatsink-air.step": ("HEATSINK_ASSEMBLY", heatsink_air),
    "overlap.step": ("BAD_ASSEMBLY", overlap),
    "pinfin-coldplate.step": (None, pinfin_coldplate),
    "wedge-heater.step": ("WEDGE_ASSEMBLY", wedge_heater),
    "channel-plate.step": ("CHANNEL_PLATE", channel_plate),
    # The same plate with an unplugged Ø2 mm drilling from the top into the y = 12 bore: a leak.
    "channel-plate-vent.step": ("CHANNEL_PLATE", lambda: channel_plate(vent=True)),
    # The same block re-shaped (top 10 → 4 mm): a picked slope must not be found on it.
    "wedge-heater-reshaped.step": ("WEDGE_ASSEMBLY", lambda: wedge_heater(10, 4)),
    "detailed-plate.step": ("DETAILED_PLATE", detailed_plate),
    "gap-stack.step": ("GAP_STACK", gap_stack),
}


def write_stl_box(path):
    # A 20 x 20 x 2 mm plate exported in metres (binary STL, no unit stored): read as mm it would
    # be 0.02 mm wide, which is what unit confirmation exists for.
    import struct
    x, y, z = 0.02, 0.02, 0.002
    p = [(0, 0, 0), (x, 0, 0), (x, y, 0), (0, y, 0), (0, 0, z), (x, 0, z), (x, y, z), (0, y, z)]
    quads = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    tris = [t for a, b, c, d in quads for t in ((a, b, c), (a, c, d))]
    with open(path, "wb") as f:
        f.write(b"synthetic plate, metres".ljust(80, b" ") + struct.pack("<I", len(tris)))
        for t in tris:
            f.write(struct.pack("<12fH", 0, 0, 0, *p[t[0]], *p[t[1]], *p[t[2]], 0))


def write_stl_rod(path, segments=240, rings=60, noise=0.004):
    # A "scanned" rod: r 5 mm, 20 mm long, ASCII STL in mm, 28 800 side triangles with a
    # deterministic radial ripple of ±4 µm (scanner noise), flat ends.
    import math
    def ring(k):
        z = 20.0 * k / rings
        return [((5 + noise * math.sin(7.3 * j + 3.1 * k)) * math.cos(2 * math.pi * j / segments),
                 (5 + noise * math.sin(7.3 * j + 3.1 * k)) * math.sin(2 * math.pi * j / segments), z) for j in range(segments)]
    rows = [ring(k) for k in range(rings + 1)]
    tris = []
    for k in range(rings):
        for j in range(segments):
            a, b = rows[k][j], rows[k][(j + 1) % segments]
            c, d = rows[k + 1][(j + 1) % segments], rows[k + 1][j]
            tris += [(a, b, c), (a, c, d)]
    for j in range(segments):
        tris.append(((0, 0, 0), rows[0][(j + 1) % segments], rows[0][j]))
        tris.append(((0, 0, 20.0), rows[-1][j], rows[-1][(j + 1) % segments]))
    with open(path, "w") as f:
        f.write("solid rod\n")
        for t in tris:
            f.write("facet normal 0 0 0\nouter loop\n" + "".join(f"vertex {v[0]:.9g} {v[1]:.9g} {v[2]:.9g}\n" for v in t) + "endloop\nendfacet\n")
        f.write("endsolid rod\n")


def name_products(path, assembly, names):
    text = open(path).read()
    # The placeholder counts exports within the process: '... 7.6 2.1' is body 1 of the second file.
    pattern = re.compile(r"'Open CASCADE STEP translator [\d.]+ \d+(?:\.(\d+))?'")

    def rename(m):
        return f"'{assembly}'" if m.group(1) is None else f"'{names[int(m.group(1)) - 1]}'"

    open(path, "w").write(pattern.sub(rename, text))


def main():
    global occ
    out_dir = sys.argv[1]
    os.makedirs(out_dir, exist_ok=True)
    for file, (assembly, build) in FIXTURES.items():
        gmsh.initialize()
        gmsh.option.setNumber("General.Terminal", 0)
        gmsh.model.add(assembly or "unnamed")
        occ = gmsh.model.occ
        parts = build()
        occ.synchronize()
        path = os.path.join(out_dir, file)
        gmsh.write(path)
        gmsh.finalize()
        # The file lists bodies by tag, which is not the order they were built in after a fuse.
        # Unnamed fixtures keep the translator's placeholder names, like many CAD exports.
        if assembly:
            name_products(path, assembly, [n for n, _ in sorted(parts, key=lambda p: p[1])])
        print(path)
    for file, write in (("plate-metres.stl", write_stl_box), ("scanned-rod.stl", write_stl_rod)):
        write(os.path.join(out_dir, file))
        print(os.path.join(out_dir, file))


if __name__ == "__main__":
    main()
