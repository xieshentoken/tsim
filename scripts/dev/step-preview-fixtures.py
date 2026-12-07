"""Small assembly with UTF-8, repeated and unnamed STEP products, no solver."""
import os
import re
import sys
from pathlib import Path
sys.path.insert(0, os.environ.get("GMSH_PYTHON_DIR", ""))
import gmsh

gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber("General.Terminal", 0)
try:
    gmsh.model.add("preview_fixture")
    for i in range(3):
        gmsh.model.occ.addBox(i * 20, 0, 0, 10, 10, 10)
    # The final unnamed body includes a periodic conical surface and apex.
    gmsh.model.occ.addCone(65, 5, 0, 0, 0, 10, 5, 0)
    gmsh.model.occ.synchronize()
    gmsh.write(sys.argv[1])
finally:
    gmsh.finalize()

# OCC's bare-shape exporter generates default translator product names; replace
# only those names with standard STEP product labels for the reader fixture.
path = Path(sys.argv[1])
labels = iter(["Preview assembly", "\\X2\\94DC57FA677F\\X0\\", "Pin", "Pin", ""])
def product(match):
    label = next(labels)
    return "PRODUCT('" + label + "','" + label + "'"
text, count = re.subn(r"PRODUCT\('[^']*',\s*'[^']*'", product, path.read_text())
if count != 5:
    raise RuntimeError("Expected assembly and four STEP product labels.")
path.write_text(text)
