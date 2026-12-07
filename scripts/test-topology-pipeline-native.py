"""Small real STEP -> optimizer -> distinct CNC STEP/readback -> Gmsh regression.

This checks geometry and the 2D workflow. It deliberately reports no OpenFOAM
performance or engineering improvement. Requires the application's three runtimes.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
for name in ("THERMAL_NUMERIC_PYTHON_DIR", "THERMAL_OCP_PYTHON_DIR", "GMSH_PYTHON_DIR"):
    if not os.environ.get(name):
        raise SystemExit(f"Missing native test runtime: {name}")
    sys.path.insert(0, os.environ[name])
sys.path.insert(0, str(ROOT / "scripts"))
from topology_loop import run_loop

destination = Path(os.environ.get("THERMAL_TEST_OUTPUT") or tempfile.mkdtemp(prefix="topology-native-pipeline-"))
job = json.loads((ROOT / "examples/topology-pin-fin-35/domain-job.json").read_text())
job["file"] = str(ROOT / "examples/topology-pin-fin-35/plate.step")
job["fluid"] = {"density": 997., "viscosity": .00089, "cp": 4180., "conductivity": .6}
settings = {"cellMm": 1., "toolMm": 2., "ribMm": 1., "edgeClearanceMm": 2.5, "objective": "maxSurfaceC",
            "limits": [{"quantity": "pressureDropPa", "max": 1000.}], "maxIterations": 25, "meshSizeMm": 1.5,
            "exportCount": 3, "sampleEvery": 5, "checkpointEvery": 5, "limitCorrections": 0,
            "optimiser": {"betas": [1, 8, 32], "itersPerBeta": 5, "minItersPerBeta": 3, "robust": False}}
report = run_loop(job, settings, destination, log=lambda s: print(s, flush=True), desktop_budget=True)
assert report.get("selected"), report.get("problems")
assert report["schemaVersion"] == 2 and report["fidelity"] == "depth-averaged-2d"
candidates = report["candidates"]
assert 1 <= len(candidates) <= 3 and len({c["id"] for c in candidates}) == len(candidates)
assert len(candidates) == min(3, len({r["id"] for r in report["finalists"] if r["eligible"]}))
for c in candidates:
    assert c["sameCandidate"] and c["stages"]["readback"]["same"] and c["stages"]["readback"]["recheckManufacturable"]
    assert hashlib.sha256(Path(c["file"]).read_bytes()).hexdigest() == c["sha256"]
    assert c["stages"]["mesh"]["bytes"] > 0 and c["values"]["pressureDropPa"] <= 1000
assert (destination / "optimisation/checkpoint.npz").exists()
samples = list((destination / "optimisation/samples").glob("*.json"))
assert len(samples) >= 2
assert all(json.loads(p.read_text())["fidelity"] == "depth-averaged-2d" for p in samples)
assert report["calibration"]["mode"] == "uncalibrated", "No measured 3D data were supplied"
print(f"PASS real topology pipeline: {len(candidates)} distinct exported/rechecked STEP candidates, {len(samples)} field snapshots; no 3D solver invoked. Evidence: {destination}")
