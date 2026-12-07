"""Native bottom heat extraction, hole masks and exact total input power. No solver."""
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile

if not os.environ.get("GMSH_PYTHON_DIR"):
    print("SKIP native heat: set GMSH_PYTHON_DIR")
    raise SystemExit(0)
sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
import gmsh

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="topology-heat-") as folder:
    work = Path(folder)
    gmsh.initialize()
    try:
        gmsh.option.setNumber("General.Terminal", 0)
        occ = gmsh.model.occ
        plate = occ.addBox(0, 0, 0, 40, 24, 2)
        holes = [occ.addCylinder(x, 12, 0, 0, 0, 2, 1) for x in [3, 37]]
        occ.cut([(3, plate)], [(3, hole) for hole in holes])
        for x in [12, 26]:
            occ.addBox(x, 10, 2, 2, 4, 2)
        occ.synchronize()
        gmsh.write(str(work/"source.step"))
    finally:
        gmsh.finalize()
    job = {"file": str(work/"source.step"), "bodies": [{"index": i, "region": "plate"} for i in range(3)],
           "fluidRegion": "coolant", "outline": {"kind": "rectangle", "min": [.005, .003], "max": [.035, .021]},
           "ports": [{"id": "in", "center": [7, 12], "diameter": 2, "role": "inlet"},
                     {"id": "out", "center": [33, 12], "diameter": 2, "role": "outlet"}],
           "heat": [{"kind": "bodyBottom", "region": "plate", "wPerM2": 20000}],
           "flowLpm": .1, "inletC": 25, "kBase": 209, "kRib": 209,
           "out": str(work/"domain.json"), "cacheDir": str(work/"cache")}
    (work/"job.json").write_text(json.dumps(job))
    subprocess.run([sys.executable, "-I", "-B", str(root/"src/engine/cad/worker.py"), "topologyDomain", str(work/"job.json")],
                   check=True, capture_output=True, timeout=120)
    result = json.loads((work/"domain.json").read_text())
    assert result["ok"], result
    domain = result["result"]
    assert len(domain["pins"]) == 2 and not domain["problems"], domain
    assert len(domain["heat"]) == 1 and len(domain["heat"][0]["holes"]) == 2
    area = 40*24 - 2*math.pi
    power = area*1e-6*20000
    assert abs(domain["heat"][0]["sourceAreaMm2"]-area) < 1e-6
    assert abs(domain["heat"][0]["powerW"]-power) < 1e-9
    print(f"PASS native STEP bottom with two holes: {area:.9f} mm², {power:.12f} W")
    if os.environ.get("THERMAL_NUMERIC_PYTHON_DIR"):
        sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
        sys.path.insert(0, str(root/"src/engine/topology/py"))
        import numpy as np
        from domain import inside, build
        mask = inside(domain["heat"][0], np.array([3., 37., 20.]), np.array([12., 12., 12.]))
        assert mask.tolist() == [False, False, True]
        grid = build(domain, .2)
        assert abs(grid["report"]["heatW"]-power) < 1e-9, grid["report"]
        print("PASS exact hole exclusion and total-power conservation on the reduced grid")
    else:
        print("SKIP reduced-grid check: set THERMAL_NUMERIC_PYTHON_DIR")
