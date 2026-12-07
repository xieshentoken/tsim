"""Measure and challenge the corner approval on two unchanged native source extracts."""
import argparse
from copy import deepcopy
import json
from pathlib import Path

from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.TopoDS import TopoDS_Shape

from reconstruction_conic_junction_scope import bind_junction_scope, validate_junction_scope


def read_brep(path):
    shape = TopoDS_Shape()
    if not BRepTools.Read_s(shape, str(path), BRep_Builder()) or shape.IsNull():
        raise ValueError(f"Cannot read source occurrence {path}.")
    return shape


def check(scope, retained, moving):
    kept, edited = scope["bodyIndices"]
    originals = [None] * (max(kept, edited) + 1)
    paths = [None] * len(originals)
    originals[kept], originals[edited] = retained, moving
    paths[kept], paths[edited] = scope["instancePaths"]
    source_digest = scope["sourceSha256"]

    def measure(approval, *, selected=None, protections=None):
        validate_junction_scope(approval, source_digest, selected or [edited], protections or {})
        return bind_junction_scope(originals, paths, approval)

    witness = measure(scope).evidence
    outcomes = {}
    variants = {
        "version": (lambda row: row.update(schemaVersion=2), "version 1"),
        "source": (lambda row: row.update(sourceSha256="0" * 64), "current frozen STEP"),
        "path": (lambda row: row["instancePaths"][0].__setitem__(0, "foreign"), "occurrence path differs"),
        "guide": (lambda row: row["retainedGuide"].update(guideSha256="1" * 64), "different 3D guide"),
        "old-point": (lambda row: row["movingCorner"]["originalPointMm"].__setitem__(0, 0.0), "frozen vertex differs"),
        "new-point": (lambda row: row["movingCorner"]["approvedPointMm"].__setitem__(0, 0.0), "approved corner position"),
        "missing-edge": (lambda row: row["movingCorner"]["incidentEdges"].pop(), "three original incident edge bindings"),
        "remote-interval": (lambda row: row["movingCorner"]["incidentEdges"][0].update(cornerInterval=[-2., -1.]),
                            "interior rejoin station"),
    }
    for label, (change, reason) in variants.items():
        changed = deepcopy(scope)
        change(changed)
        try:
            measure(changed)
        except ValueError as error:
            assert reason in str(error), error
            outcomes[label] = str(error)
        else:
            raise AssertionError(f"The invalid corner approval was accepted: {label}.")
    for label, request, text in (
        ("retained-edit", {"selected": [kept, edited]}, "Only the moving corner occurrence"),
        ("other-edits", {"protections": {"pairedConicTrims": {"wouldEdit": kept}}}, "separately"),
    ):
        try:
            measure(scope, **request)
        except ValueError as error:
            assert text in str(error), error
            outcomes[label] = str(error)
        else:
            raise AssertionError(f"The invalid corner approval was accepted: {label}.")
    return {"sourceMeasurement": witness, "rejected": outcomes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scope", type=Path)
    parser.add_argument("retained_brep", type=Path)
    parser.add_argument("moving_brep", type=Path)
    args = parser.parse_args()
    scope = json.loads(args.scope.read_text())
    print(json.dumps(check(scope, read_brep(args.retained_brep), read_brep(args.moving_brep)), indent=2))


if __name__ == "__main__":
    main()
