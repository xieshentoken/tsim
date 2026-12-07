"""Bounded real-STEP/OCP protection and exact heat-patch remapping regression."""
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
if os.environ.get("THERMAL_OCP_PYTHON_DIR"):
    sys.path.insert(0, os.environ["THERMAL_OCP_PYTHON_DIR"])
sys.path[:0] = [str(ROOT / "src/engine/cad"), str(ROOT / "src/engine/topology/py")]
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.gp import gp_Pnt
from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs
from assembly_step import inventory, read_step
from feature_envelope import faces
from topology_reconstruct import reconstruct, _read
from validation_geometry import validate

with tempfile.TemporaryDirectory(prefix="topology-protection-") as tmp:
    tmp = Path(tmp)
    source = str(ROOT / "examples/topology-pin-fin-35/plate.step")
    candidate = str(tmp / "candidate.step")
    cavity = {"xMin": 2., "xMax": 38., "yMin": 2., "yMax": 28.}
    result = reconstruct({"file": source, "candidate": candidate, "floorZ": 3., "coverZ": 6., "cavity": cavity,
                          "islands": [[[18., 12.], [22., 12.], [22., 18.], [18., 18.]]]})
    assert result["ok"]
    _, items, _ = inventory(read_step(source))
    bottom = next(f for f in faces(items[0]) if f.level(0))
    plate = {"bodyIndex": 0, "cadName": "body1", "instancePath": list(items[0].path), "bottomFaceIndex": bottom.index, "bottomZMm": 0.}
    domain = {"floorZ": 3., "coverZ": 6., "baseBottomZ": 0., "cavity": cavity, "ports": [
        {"center": [4., 15.], "diameter": 3.}, {"center": [36., 15.], "diameter": 3.}], "frozenSolid": [], "frozenFluid": []}
    heat = [{"id": "heater", "kind": "rectangle", "boundsMm": {"min": [15., 10.], "max": [25., 20.]}, "sourcePlate": plate}]
    job = {"source": source, "candidate": candidate, "domain": domain, "heat": heat}
    proof = validate(job)
    assert proof["passed"] and proof["outsideAddedMm3"] < 1e-6 and proof["outsideRemovedMm3"] < 1e-6
    assert abs(proof["heat"][0]["candidate"]["areaMm2"] - 100.) < 1e-7
    assert proof["heat"][0]["candidate"]["plate"]["instancePath"] != plate["instancePath"] or proof["candidate"]["sha256"] != proof["source"]["sha256"]
    assert validate({**job, "heat": [{"id": "whole", "kind": "wholeBottom", "sourceAreaMm2": 1200.}]})["passed"]
    for changed in ({**job, "heat": [{"id": "partial", "kind": "wholeBottom", "sourceAreaMm2": 600.}]},
                    {**job, "heat": [{**heat[0], "boundsMm": {"min": [35., 10.], "max": [45., 20.]}}]},
                    {**job, "domain": {**domain, "frozenFluid": [{"kind": "rectangle", "xMin": 19., "xMax": 21., "yMin": 13., "yMax": 17.}]}}):
        try:
            validate(changed); raise AssertionError("Invalid heat/protected region was accepted")
        except ValueError:
            pass
    damaged = tmp / "damaged.step"
    notch = BRepPrimAPI_MakeBox(gp_Pnt(0, 0, 0), gp_Pnt(1, 1, 2)).Shape()
    writer = STEPControl_Writer(); writer.Transfer(BRepAlgoAPI_Cut(_read(candidate), notch).Shape(), STEPControl_AsIs); writer.Write(str(damaged))
    try:
        validate({**job, "candidate": str(damaged)}); raise AssertionError("Damaged base was accepted")
    except ValueError as error:
        assert "outside the editable pocket" in str(error)
    print("PASS real STEP reconstruction, exact unchanged base, preserved 100 mm² heating patch, whole-bottom mapping, keep-out and partial-load/base-damage rejection")
