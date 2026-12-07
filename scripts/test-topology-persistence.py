"""Small local numerical regressions: exact restart, labelled snapshots and calibration scope.
No CAD or external solver is launched by this test.
"""
import copy
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

if os.environ.get("THERMAL_NUMERIC_PYTHON_DIR"):
    sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/topology/py"))
import numpy as np
from model2d import Problem, Model
from optimize import Run
import calibration_contract
import candidate


def problem():
    nx, ny, h = 16, 10, 0.5e-3
    cav = np.ones((ny, nx), bool)
    cav[[0, -1], :] = False; cav[:, [0, -1]] = False
    inlet, outlet = np.zeros_like(cav), np.zeros_like(cav)
    inlet[4:6, 2:4] = True; outlet[4:6, -4:-2] = True
    q = np.zeros((ny, nx)); q[3:7, 6:10] = 2e4
    pb = Problem(nx, ny, h, 1e-3, 2e-3, 200., 200., cav, inlet, outlet, 2e-7, 25., q, inertia=0.)
    return pb, cav & ~inlet & ~outlet


settings = {"objective": "maxSurfaceC", "limits": [{"quantity": "pressureDropPa", "max": 1e6}],
            "robust": False, "betas": [1.0], "maxIterations": 4, "minItersPerBeta": 100,
            "changeTol": 0., "checkpointEvery": 1, "sampleEvery": 1, "dpRatio": 1.25}
with tempfile.TemporaryDirectory(prefix="topology-persistence-") as tmp:
    directory = Path(tmp)
    pb, free = problem(); uninterrupted = Run(pb, free, settings).run()
    pb, free = problem(); first = Run(pb, free, {**settings, "maxIterations": 2}, directory); first.run()
    assert (directory / "checkpoint.npz").exists()
    pb, free = problem(); resumed = Run(pb, free, settings, directory); assert resumed.resume()
    assert resumed.best is not None and len(resumed.finalists) == 2, "Feasible shortlist must survive restart"
    continued = resumed.run()
    np.testing.assert_allclose(continued["x"], uninterrupted["x"], rtol=0, atol=1e-13)
    assert len(continued["history"]) == len(uninterrupted["history"])
    meta = json.loads((directory / "samples/iteration-000003.json").read_text())
    sample = directory / "samples/iteration-000003.npz"
    assert meta["fidelity"] == "depth-averaged-2d" and meta["schemaVersion"] == 1
    assert hashlib.sha256(sample.read_bytes()).hexdigest() == meta["sha256"]
    assert abs(meta["values"]["pressureDropPa"] / meta["values"]["rawPressureDropPa"] - 1.25) < 1e-12
    assert abs(meta["energy"]["inputW"] - meta["energy"]["outputW"]) < 1e-8
    with np.load(sample, allow_pickle=False) as fields:
        assert {"rho", "u", "v", "p", "Td", "Tb", "qHeatWm2", "free", "gradient_pnormSurfaceC", "gradient_pressureDropPa"} <= set(fields)
        assert fields["Td"].shape == (10, 16) and fields["u"].shape == (10, 17)
    pb, free = problem(); pb.flow *= 1.1
    try:
        Run(pb, free, settings, directory).resume()
        raise AssertionError("Changed physical inputs were accepted for restart")
    except ValueError as error:
        assert "inputs differ" in str(error)
    print("PASS deterministic restart, persisted MMA/best/finalists, field/gradient snapshots, units, energy and changed-input rejection")

    pb, free = problem(); rho = np.where(pb.cavity, 1., 0.)
    native = Model(pb).evaluate(rho)["values"]
    fitted_pb = copy.copy(pb); fitted_pb.c_h = 1.25
    target = Model(fitted_pb).evaluate(rho)["values"]
    source = directory / "source.step"; source.write_text("source identity test only; no CAD parsing")
    ref = {"schemaVersion": 1, "sourceStepSha256": hashlib.sha256(source.read_bytes()).hexdigest(),
           "sourceBindingSha256": "a" * 64, "inputsSha256": "b" * 64, "specSha256": "c" * 64,
           "validationId": "d" * 32, "runId": "real-reference-contract-test",
           "pressureDropPa": native["pressureDropPa"] * 1.4, "maxSurfaceC": target["maxSurfaceC"]}
    calibration = calibration_contract.prepare(pb, rho, ref, source)
    assert abs(calibration["dpRatio"] - 1.4) < 1e-10 and abs(calibration["modelSettings"]["c_h"] - 1.25) < 1e-7
    calibration_contract.apply(pb, calibration)
    scores = calibration_contract.corrected(Model(pb).evaluate(rho)["values"], calibration)
    assert abs(scores["maxSurfaceC"] - ref["maxSurfaceC"]) < 1e-8
    for changed in ({**ref, "sourceStepSha256": "0" * 64}, {**ref, "pressureDropPa": native["pressureDropPa"] * 100}):
        try:
            calibration_contract.prepare(pb, rho, changed, source)
            raise AssertionError("Foreign/out-of-scope calibration was accepted")
        except ValueError:
            pass
    dom = {"base": {"xMin": 0, "xMax": 8, "yMin": 0, "yMax": 5}, "cavity": {"xMin": .5, "xMax": 7.5, "yMin": .5, "yMax": 4.5},
           "floorZ": 2, "coverZ": 3, "baseBottomZ": 0, "pins": [], "frozenSolid": [], "frozenFluid": [],
           "ports": [{"id": "in", "center": [1.5, 2.5], "diameter": 1, "role": "inlet"}, {"id": "out", "center": [6.5, 2.5], "diameter": 1, "role": "outlet"}],
           "heat": [{"kind": "rectangle", "xMin": 3, "xMax": 5, "yMin": 1.5, "yMax": 3.5, "powerW": .08}],
           "kBase": 200, "kRib": 200, "flowLpm": .012, "inletC": 25}
    cand = {"id": "sampled-candidate", "islands": []}
    raw = candidate.evaluate(dom, cand, .5, 0, {"inertia": 0, "c_h": 1.25})
    scaled = candidate.evaluate(dom, cand, .5, 0, {"inertia": 0, "c_h": 1.25}, 1.4)
    assert abs(scaled["values"]["pressureDropPa"] / raw["values"]["pressureDropPa"] - 1.4) < 1e-12
    assert scaled["values"]["maxSurfaceC"] == raw["values"]["maxSurfaceC"]
    print("PASS recovered calibration factors, source/range rejection and manufactured-candidate pressure scaling")
