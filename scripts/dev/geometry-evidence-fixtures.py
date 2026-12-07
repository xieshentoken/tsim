"""Tiny analytic STEP fixtures for CAD evidence tests; no meshes or solver runs."""
import os
import sys
sys.path.insert(0, os.environ.get("GMSH_PYTHON_DIR", ""))
import gmsh

gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber("General.Terminal", 0)
try:
    gmsh.model.add("evidence")
    # STEP export's default length unit is mm; match numeric coordinates to it.
    if sys.argv[2:] == ["overlap"]:
        gmsh.model.occ.addBox(0, 0, 0, 10, 10, 10)
        gmsh.model.occ.addBox(8, 5, 0, 10, 10, 10)
        gmsh.model.occ.synchronize()
    else:
        box = gmsh.model.occ.addBox(0, 0, 0, 10, 20, 30)
        hollow = gmsh.model.occ.addBox(40, 0, 0, 10, 10, 10)
        sphere = gmsh.model.occ.addSphere(45, 5, 5, 2)
        gmsh.model.occ.cut([(3, hollow)], [(3, sphere)], removeObject=True, removeTool=True)
        gmsh.model.occ.synchronize()
        gmsh.model.setEntityName(3, box, "analytic_box")
    gmsh.write(sys.argv[1])
finally:
    gmsh.finalize()
