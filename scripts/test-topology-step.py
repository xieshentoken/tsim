"""End-to-end CAD loop of the topology optimiser on a synthetic pin-fin plate (phase 2b).

STEP -> topologyDomain (worker, gmsh) -> grid -> optimisation with exact CNC enforcement ->
stock-island contours -> topologyReconstruct (worker, OCP) -> candidate STEP -> raster check ->
the app's own layer analysis of the candidate (worker "layer").

Needs the numeric runtime, the OCP runtime and gmsh:
    THERMAL_NUMERIC_PYTHON_DIR=... THERMAL_OCP_PYTHON_DIR=... GMSH_PYTHON_DIR=... [LD_LIBRARY_PATH=...] \\
        python3 -I scripts/test-topology-step.py
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

need = ["THERMAL_NUMERIC_PYTHON_DIR", "THERMAL_OCP_PYTHON_DIR", "GMSH_PYTHON_DIR"]
missing = [k for k in need if not os.environ.get(k)]
if missing:
    print("SKIP: set " + ", ".join(missing))
    sys.exit(0)
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
sys.path.insert(0, os.environ["THERMAL_OCP_PYTHON_DIR"])
sys.path.insert(0, str(ROOT / "src/engine/topology/py"))

import numpy as np  # noqa: E402
from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse  # noqa: E402
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder  # noqa: E402
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt  # noqa: E402
from OCP.IFSelect import IFSelect_RetDone  # noqa: E402
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer  # noqa: E402
from OCP.collections import List_TopoDS_Shape as TopTools_ListOfShape  # noqa: E402

from contour import stock_islands  # noqa: E402
from domain import build, inside  # noqa: E402
from model2d import Model  # noqa: E402
from optimize import Run  # noqa: E402


def check(name, ok, detail):
    print(("ok  " if ok else "FAIL") + f" {name}: {detail}", flush=True)
    if not ok:
        raise SystemExit(1)


def worker(command, job, tmp):
    job = {**job, "out": str(tmp / f"{command}-{time.time_ns()}.json"), "cacheDir": str(tmp / "cache")}
    path = tmp / f"{command}-job.json"
    path.write_text(json.dumps(job))
    r = subprocess.run([sys.executable, "-I", str(ROOT / "src/engine/cad/worker.py"), command, str(path)],
                       capture_output=True, text=True, timeout=900, env=os.environ.copy())
    if not Path(job["out"]).exists():
        raise SystemExit(f"worker {command} wrote no result: {r.stderr[-2000:]}")
    out = json.loads(Path(job["out"]).read_text())
    if not out.get("ok"):
        raise SystemExit(f"worker {command} failed: {out.get('error')}\n{out.get('failure', {}).get('traceback', '')[-2000:]}")
    return out["result"]


tmp = Path(tempfile.mkdtemp(prefix="topology-step-", dir=os.environ.get("THERMAL_TEST_TMP")))
(tmp / "cache").mkdir()

# 1. Synthetic pin-fin plate: 40 x 30 x 3 mm base, 2 mm pins on a 4 mm pitch, 3 mm tall, one solid.
base = BRepPrimAPI_MakeBox(gp_Pnt(0, 0, 0), gp_Pnt(40, 30, 3)).Shape()
pins, centres = TopTools_ListOfShape(), []
for x in np.arange(8.0, 33.0, 4.0):
    for y in np.arange(6.0, 25.0, 4.0):
        pins.Append(BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(float(x), float(y), 3), gp_Dir(0, 0, 1)), 1.0, 3.0).Shape())
        centres.append((float(x), float(y)))
args = TopTools_ListOfShape(); args.Append(base)
fuse = BRepAlgoAPI_Fuse(); fuse.SetArguments(args); fuse.SetTools(pins); fuse.Build()
writer = STEPControl_Writer(); writer.Transfer(fuse.Shape(), STEPControl_AsIs)
plate = tmp / "plate.step"
assert writer.Write(str(plate)) == IFSelect_RetDone

# 2. Domain through the worker (outline: a rectangle in metres, as the spec gives it).
cav_m = {"kind": "rectangle", "min": [0.002, 0.002], "max": [0.038, 0.028]}
ports = [{"id": "in", "center": [4.0, 15.0], "diameter": 3.0, "role": "inlet"},
         {"id": "out", "center": [36.0, 15.0], "diameter": 3.0, "role": "outlet"}]
dom = worker("topologyDomain", {"file": str(plate), "bodies": [{"index": 0, "region": "plate"}], "fluidRegion": "water",
                                "outline": cav_m, "ports": ports,
                                "heat": [{"kind": "rectangle", "xMin": 15.0, "xMax": 25.0, "yMin": 10.0, "yMax": 20.0, "powerW": 60.0}],
                                "kBase": 200.0, "kRib": 200.0, "flowLpm": 0.3, "inletC": 25.0}, tmp)
pin_area = sum(abs(0.5 * sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(p["points"], p["points"][1:] + p["points"][:1]))) for p in dom["pins"])
check("domain from the STEP", abs(dom["floorZ"] - 3) < 1e-6 and abs(dom["coverZ"] - 6) < 1e-6 and abs(dom["baseBottomZ"]) < 1e-6
      and len(dom["pins"]) == len(centres) and abs(pin_area / (len(centres) * np.pi) - 1) < 2e-3 and not dom["problems"],
      f"floor {dom['floorZ']:.3f}, cover {dom['coverZ']:.3f} mm, {len(dom['pins'])} pins of area {pin_area / len(centres):.4f} mm² (π = {np.pi:.4f})")

# 3-7. The candidate loop (scripts/topology_loop.py): optimise -> finalists -> select -> export the
#      selected candidate's polygons -> read the STEP back -> layer analysis -> extruded mesh.
sys.path.insert(0, str(ROOT / "scripts"))
from topology_loop import run_loop  # noqa: E402
job = {"file": str(plate), "bodies": [{"index": 0, "region": "plate"}], "fluidRegion": "water", "outline": cav_m, "ports": ports,
       "heat": [{"kind": "rectangle", "xMin": 15.0, "xMax": 25.0, "yMin": 10.0, "yMax": 20.0, "powerW": 60.0}],
       "kBase": 200.0, "kRib": 200.0, "flowLpm": 0.3, "inletC": 25.0}
rep = run_loop(job, {"cellMm": 0.5, "toolMm": 2.0, "ribMm": 1.0, "edgeClearanceMm": 2.5, "objective": "maxSurfaceC",
                     "limits": [{"quantity": "pressureDropPa", "baselineFactor": 1.5}], "maxIterations": 400, "meshSizeMm": 1.0},
               tmp / "loop", log=lambda m: print("  " + m, flush=True))
sel, st = rep.get("selected"), rep["stages"]
check("a manufacturable candidate is selected", sel is not None and sel["check"]["manufacturable"],
      f"{sel['id'][:12] if sel else None}: max {sel['values']['maxSurfaceC']:.2f} °C against the pin plate {rep['baseline']['maxSurfaceC']:.2f} °C "
      f"on the same grid; {len(rep['finalists'])} finalists, eligible {[f['eligible'] for f in rep['finalists']]}" if sel else str(rep.get("problems")))
check("exported STEP", st["export"]["ok"] and st["export"]["valid"] and st["export"]["solids"] == 1,
      f"volume {st['export']['volumeMm3']:.3f} = {st['export']['expectedVolumeMm3']:.3f} mm³")
rb = st["readback"]
check("the STEP read back is the selected candidate", rb["same"] and rb["id"] == sel["id"] and rb["recheckManufacturable"],
      f"Hausdorff {rb['hausdorffMm']:.1e} mm, area {rb['areaRelativeError']:.1e}, same grid layout {rb['sameLayout']}, value difference {rb['maxValueDifference']:.1e}")
check("layer analysis and mesh of the candidate", not st["layer"]["problems"] and st["layer"]["pins"] == sel["islands"] and st["mesh"]["bytes"] > 0,
      f"{st['layer']['pins']} cross-sections, mesh {st['mesh']['bytes'] / 1e6:.1f} MB")
check("one candidate throughout", rep["sameCandidate"], f"{sel['id']}")
print(f"All STEP-loop checks passed. Candidate: {rep['candidateFile']}")
