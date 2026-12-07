"""Exact OCP checks for a topology validation pair. Never changes either STEP.

The only editable volume is the original rectangular pocket above its original
floor. Original heat rectangles are intersected again with the actual new bottom
face. Whole-bottom heating is accepted only when it covers the entire original
bottom, including its holes. Output contains measurements, not inferred CAD IDs.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import sys

if os.environ.get("THERMAL_OCP_PYTHON_DIR"):
    sys.path.insert(0, os.environ["THERMAL_OCP_PYTHON_DIR"])
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "cad"))

from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakePrism
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Vec
from assembly_step import read_step, inventory, bounds, mass_properties, surface_area
from feature_envelope import faces, preview, same_area
from topology_reconstruct import _polygon_face


def volume(shape):
    return 0.0 if shape.IsNull() else abs(mass_properties(shape)[0])


def boolean(kind, a, b):
    op = kind(a, b)
    if not op.IsDone():
        raise ValueError("A native protection Boolean failed; preservation is unproved.")
    return op.Shape()


def combined(items):
    value = items[0].shape
    for item in items[1:]:
        value = boolean(BRepAlgoAPI_Fuse, value, item.shape)
    return value


def identity(path):
    data = Path(path).read_bytes()
    return {"sha256": hashlib.sha256(data).hexdigest(), "sizeBytes": len(data), "lengthUnit": "mm", "coordinateUnit": "mm"}


def prism(shape, z, height):
    if shape["kind"] == "circle":
        x, y = shape["center"]
        return BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(x, y, z), gp_Dir(0, 0, 1)), shape["diameter"] / 2, height).Shape()
    if shape["kind"] == "rectangle":
        return BRepPrimAPI_MakeBox(gp_Pnt(shape["xMin"], shape["yMin"], z), gp_Pnt(shape["xMax"], shape["yMax"], z + height)).Shape()
    if shape["kind"] == "polygon" and not shape.get("holes"):
        return BRepPrimAPI_MakePrism(_polygon_face(shape["points"], z), gp_Vec(0, 0, height)).Shape()
    raise ValueError("Protected geometry must be an exact circle, rectangle, or simple polygon.")


def patch(path, items, box, z, source_plate=None):
    candidates = []
    for index, item in enumerate(items):
        if source_plate and list(item.path) != source_plate["instancePath"]:
            continue
        for face in faces(item):
            if not face.level(z) or abs(bounds(item.shape)[2] - z) > 1e-6:
                continue
            plate = {"bodyIndex": source_plate["bodyIndex"] if source_plate else index,
                     "cadName": source_plate["cadName"] if source_plate else item.path[-1],
                     "instancePath": list(item.path), "bottomFaceIndex": face.index, "bottomZMm": z}
            measured = preview({"file": path, "sourceSha256": identity(path)["sha256"], "plate": plate, "boundsMm": box}, None, None, lambda _: "mm")
            if measured["eligible"]:
                candidates.append(measured)
    if len(candidates) != 1:
        raise ValueError("Original heating rectangle does not map to exactly one complete new bottom face.")
    return candidates[0]


def validate(job):
    source_file, candidate_file, dom = job["source"], job["candidate"], job["domain"]
    before_source, before_candidate = identity(source_file), identity(candidate_file)
    _, original, _ = inventory(read_step(source_file))
    _, candidate, _ = inventory(read_step(candidate_file))
    if len(candidate) != 1 or not BRepCheck_Analyzer(candidate[0].shape).IsValid():
        raise ValueError("Candidate must be exactly one valid solid.")
    if any(not BRepCheck_Analyzer(item.shape).IsValid() for item in original):
        raise ValueError("Source contains an invalid solid.")
    a, b = combined(original), candidate[0].shape
    floor, top, bottom = dom["floorZ"], dom["coverZ"], dom["baseBottomZ"]
    c = dom["cavity"]
    if not all(math.isfinite(v) for v in (floor, top, bottom, *c.values())) or not bottom < floor < top:
        raise ValueError("Invalid frozen design domain.")
    edit = BRepPrimAPI_MakeBox(gp_Pnt(c["xMin"], c["yMin"], floor), gp_Pnt(c["xMax"], c["yMax"], top)).Shape()
    protected_a = boolean(BRepAlgoAPI_Cut, a, edit)
    protected_b = boolean(BRepAlgoAPI_Cut, b, edit)
    removed = volume(boolean(BRepAlgoAPI_Cut, protected_a, protected_b))
    added = volume(boolean(BRepAlgoAPI_Cut, protected_b, protected_a))
    tolerance = max(1e-6, volume(a) * 1e-8)
    if max(removed, added) > tolerance:
        raise ValueError(f"Geometry outside the editable pocket changed: removed {removed:g}, added {added:g} mm³ (limit {tolerance:g}).")
    regions = []
    for kind in ("frozenSolid", "frozenFluid"):
        shapes = list(dom.get(kind, []))
        if kind == "frozenFluid":
            shapes += [{"kind": "circle", "center": p["center"], "diameter": p["diameter"]} for p in dom["ports"]]
        for index, shape in enumerate(shapes):
            zone = prism(shape, floor, top - floor)
            occupied, target = volume(boolean(BRepAlgoAPI_Common, b, zone)), volume(zone)
            error = abs(occupied - target) if kind == "frozenSolid" else occupied
            if error > max(1e-6, target * 1e-7):
                raise ValueError(f"Candidate violates exact {kind} region {index} ({error:g} mm³).")
            regions.append({"kind": kind, "index": index, "errorMm3": error})
    source_bottom = sum(surface_area(f.shape) for item in original for f in faces(item) if f.level(bottom))
    candidate_bottom = sum(surface_area(f.shape) for f in faces(candidate[0]) if f.level(bottom))
    if not same_area(source_bottom, candidate_bottom):
        raise ValueError("The heated exterior bottom area changed.")
    heat = []
    for h in job["heat"]:
        if h["kind"] == "rectangle":
            box = h["boundsMm"]
            old = patch(source_file, original, box, bottom, h["sourcePlate"])
            new = patch(candidate_file, candidate, box, bottom)
            if not same_area(old["areaMm2"], new["areaMm2"]):
                raise ValueError("A source heating area changed.")
            heat.append({"id": h["id"], "kind": h["kind"], "baseline": old, "candidate": new})
        elif h["kind"] == "wholeBottom":
            if not same_area(h["sourceAreaMm2"], source_bottom):
                raise ValueError("A partial body-bottom load needs an explicit preserved CAD heating rectangle; it cannot be enlarged onto the fused plate.")
            heat.append({"id": h["id"], "kind": h["kind"], "areaMm2": candidate_bottom})
        else:
            raise ValueError("Unsupported heat-boundary remapping.")
    if identity(source_file) != before_source or identity(candidate_file) != before_candidate:
        raise ValueError("STEP changed during native protection checks.")
    return {"schemaVersion": 1, "passed": True, "source": before_source, "candidate": before_candidate,
            "editablePocket": {**c, "floorZ": floor, "coverZ": top}, "outsideRemovedMm3": removed,
            "outsideAddedMm3": added, "volumeToleranceMm3": tolerance, "protectedRegions": regions,
            "sourceBottomAreaMm2": source_bottom, "candidateBottomAreaMm2": candidate_bottom, "heat": heat}


if __name__ == "__main__":
    result = validate(json.loads(Path(sys.argv[1]).read_text()))
    Path(sys.argv[2]).write_text(json.dumps(result, indent=2, allow_nan=False))
