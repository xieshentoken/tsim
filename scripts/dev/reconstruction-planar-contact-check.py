"""Exercise the actual planar contact verifier and optional exchanged reference donors."""

import argparse
import json
import os
from pathlib import Path
import sys

app = Path(__file__).resolve().parents[2]
sys.path[:0] = [os.environ["THERMAL_OCP_PYTHON_DIR"], str(app / "src" / "engine" / "cad")]

from OCP.BinTools import BinTools
from OCP.BRep import BRep_Builder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.TopoDS import TopoDS_Compound, TopoDS_Shape
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

from assembly_repair import LocalBooleans
from assembly_step import inventory, read_step
from reconstruction_planar_contact import _patch_proof, require_planar_contact_supports, verify_approved_contact
from reconstruction_protection import AXES, contact_patches, required_contact


def box(x, y=0., height=4.):
    return BRepPrimAPI_MakeBox(gp_Pnt(x, y, 0.), 1., height, 4.).Shape()


def hole(shape):
    drill = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(.9, 2., 2.), gp_Dir(1., 0., 0.)), .4, 1.2)
    return BRepAlgoAPI_Cut(shape, drill.Shape()).Shape()


def compound(*shapes):
    builder, result = BRep_Builder(), TopoDS_Compound()
    builder.MakeCompound(result)
    for shape in shapes:
        builder.Add(result, shape)
    return result


def patch_scope(bodies):
    row = dict(bodyIndices=[0, 1], axis="x", positionMm=1.)
    patches, _ = contact_patches(*bodies, row, LocalBooleans())
    row.update(expectedFaceCount=len(patches), expectedAreaMm2=sum(patch.area for patch in patches))
    return row, required_contact(bodies, row, LocalBooleans())[0]


def reject(label, candidates, row, before, contains):
    try:
        verify_approved_contact(candidates, row, before, LocalBooleans())
    except ValueError as error:
        assert contains in str(error), (label, str(error))
        assert error.geometry_details["approvedContactDiagnostics"]["approximateAreaDifferenceMm2"] == (
            error.geometry_details["approvedContactDiagnostics"]["afterAreaMm2"] - row["expectedAreaMm2"])
        return str(error)
    raise AssertionError(f"{label} should not verify as the source contact")


def read(path):
    if path.suffix == ".bin":
        shape = TopoDS_Shape()
        assert BinTools.Read_s(shape, str(path)), path
        return shape
    _, shapes, _ = inventory(read_step(str(path)))
    assert len(shapes) == 1, path
    return shapes[0].shape


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--real-contact", type=Path, nargs=5, metavar=("PROFILE", "SOURCE_A", "SOURCE_B", "FRESH_A", "FRESH_B"))
    parser.add_argument("--receipt", type=Path)
    args = parser.parse_args()

    left, right = box(0.), box(1.)
    row, before = patch_scope((left, right))
    legacy = verify_approved_contact((left, right), row, before, LocalBooleans())
    assert "planarVerification" not in legacy and legacy["afterAreaMm2"] == 16.
    negative = {
        "genuineAreaLoss": reject("genuine area loss", (left, box(1., height=3.9)), row, before, "unique original"),
        "fragmentedContact": reject("fragmented contact", (left, compound(box(1., height=1.9), box(1., 2.1, 1.9))),
                                    row, before, "original regions"),
        "addedHole": reject("added hole", (left, hole(right)), row, before, "hole or complete trim wire"),
        "trueGapNearKernelTolerance": reject("true gap", (left, box(1. + 2e-9)), row, before, "contact plane"),
    }
    two = compound(right, box(1., 6.)), compound(left, box(0., 6.))
    missing_row, missing_before = patch_scope(two)
    negative["missingRegion"] = reject("one missing region", (right, two[1]), missing_row, missing_before, "original regions")
    hole_row, holed = patch_scope((left, hole(right)))
    proof = _patch_proof(holed[0], holed[0], AXES[hole_row["axis"]], hole_row["positionMm"], LocalBooleans())
    assert proof["wireCount"] == 2 and proof["occupancyChecks"] == 16 * proof["coedgeCount"]
    assert abs(proof["beforeAreaMm2"] - (16. - .16 * 3.141592653589793)) < 1e-9

    result = {"legacy": legacy, "unchangedHole": proof, "rejections": negative}
    if args.real_contact:
        profile, source_a, source_b, fresh_a, fresh_b = args.real_contact
        request = json.loads(profile.read_text())["protection"]["contacts"][0]
        a, b = request["bodyIndices"]
        original = {a: read(source_a), b: read(source_b)}
        fresh = {a: read(fresh_a), b: read(fresh_b)}
        before, contact_faces = required_contact(original, request, LocalBooleans())
        require_planar_contact_supports(original, request, contact_faces)
        receipt = verify_approved_contact(fresh, request, before, LocalBooleans())
        assert receipt["afterFaceCount"] == request["expectedFaceCount"] == 7
        assert abs(receipt["beforeAreaMm2"] - receipt["afterAreaMm2"]) > 1e-7
        assert len(receipt["planarVerification"]["patches"]) == 7
        result["realFreshContact"] = {"inputs": list(map(str, args.real_contact)), "receipt": receipt}
    if args.receipt:
        args.receipt.write_text(json.dumps(result, indent=2) + "\n")
    print("PASS actual planar contact verifier with unchanged hole and five physical refusals.", flush=True)
    if args.real_contact:
        print("PASS actual fresh STEP seven regions with independent converged trim and patch areas.", flush=True)


if __name__ == "__main__":
    main()
