"""STEP fixtures in millimetres for projected pin envelopes and local heating patches."""
from pathlib import Path
import os
import sys

sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
import gmsh


def plate(folder, variant):
    gmsh.clear()
    gmsh.model.add(variant)
    occ = gmsh.model.occ
    base = (3, occ.addBox(0, 0, 0, 40, 24, 4))
    if variant == "hole":
        hole = (3, occ.addCylinder(20, 12, -1, 0, 0, 6, 1))
        bodies, _ = occ.cut([base], [hole])
        base, = bodies
    centers = [(x, y) for x in (10, 20, 30) for y in (8, 16)]
    if variant == "fused":
        # The planar floor's UV midpoint lies inside this pin root.
        centers[2] = (20, 12)
    pins = [(3, occ.addCylinder(x, y, 4, 0, 0, 6, 1)) for x, y in centers]
    if variant == "tapered":
        pins.append((3, occ.addCone(20, 12, 4, 0, 0, 6, 1, 0.5)))
    if variant == "separate":
        bodies = [base, *pins]
    else:
        bodies, _ = occ.fuse([base], pins)
    occ.synchronize()
    for i, (dim, tag) in enumerate(bodies):
        gmsh.model.setEntityName(dim, tag, f"plate-part-{i}")
    gmsh.write(str(folder / f"{variant}.step"))


gmsh.initialize(readConfigFiles=False)
try:
    gmsh.option.setNumber("General.Terminal", 0)
    for name in ("fused", "separate", "hole", "tapered"):
        plate(Path(sys.argv[1]), name)
finally:
    gmsh.finalize()
