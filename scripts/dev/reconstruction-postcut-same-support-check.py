"""Validate the natural post-cut seam-recovery module against real native and stock inputs."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

app = Path(__file__).resolve().parents[2]
sys.path[:0] = [os.environ["THERMAL_OCP_PYTHON_DIR"], str(app / "src" / "engine" / "cad")]

from OCP.BinTools import BinTools
from OCP.TopoDS import TopoDS_Shape

from assembly_step import inventory, read_step
from cad_validity import analyzer
from reconstruction_postcut_same_support import STRATEGY, natural_cut_occurrences, recover_postcut_internal_seams
from reconstruction_stock import _stock_measurement
from reconstruction_stock_inspection import inspect_stock


def digest(path):
    return hashlib.file_digest(path.open("rb"), "sha256").hexdigest()


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("native_shape", type=Path)
    cli.add_argument("independent_step", type=Path)
    cli.add_argument("--body", type=int, required=True)
    cli.add_argument("--removed-edge", type=int, required=True)
    cli.add_argument("--protected-faces", type=int, nargs="+", default=[])
    cli.add_argument("--protect-incident", type=int, required=True)
    cli.add_argument("--receipt", type=Path, required=True)
    args = cli.parse_args()
    selected = (args.body, args.body + 1, args.body + 2)
    contour = {"bodyIndices": list(selected[:2])}
    participating = natural_cut_occurrences([contour])
    assert [index in participating for index in selected] == [True, True, False]
    assert natural_cut_occurrences([]) == set()
    native, donor = args.native_shape, args.independent_step
    sha = [digest(native), digest(donor)]
    shape = TopoDS_Shape()
    assert BinTools.Read_s(shape, str(native))
    assert all(analyzer(shape, exact).IsValid() for exact in (False, True))
    _, instances, _ = inventory(read_step(str(donor)))
    assert len(instances) == 1
    locks = set(args.protected_faces)
    baseline = inspect_stock(shape, instances[0].shape, locks, classify_supports=False)
    bound = next(row for row in baseline.failures if row["edgeIndex"] == args.removed_edge)
    assert args.protect_incident in bound["incidentFaceIndices"]
    with TemporaryDirectory(prefix="cad-postcut-seam-check-") as tmp:
        folder = Path(tmp)

        def measure(candidate, name, protected):
            return _stock_measurement(candidate, folder, name, protected, classify_supports=False)

        _, fresh, edits, refused = recover_postcut_internal_seams(shape, baseline, locks, measure, args.body)
        assert len(edits) == 1 and edits[0]["edit"]["removedInternalEdgeIndex"] == args.removed_edge, (edits, refused)
        assert edits[0]["strategy"] == STRATEGY
        assert edits[0]["edit"]["freshPerimeterProof"]["sameOriginalSupportAndWires"]
        assert len(fresh.failures) == len(baseline.failures) - 1
        assert fresh.report["standard"] and not fresh.report["exact"] and not fresh.report["transportIssues"]

        def unexpectedly_measured(*_args):
            raise AssertionError("The explicitly protected seam must not start an exchange attempt.")

        unchanged, unmeasured, blocked, _ = recover_postcut_internal_seams(
            shape, baseline, locks | set(bound["incidentFaceIndices"]), unexpectedly_measured, args.body)
        assert unchanged is shape and unmeasured is baseline and not blocked
    assert [digest(native), digest(donor)] == sha
    args.receipt.write_text(json.dumps({
        "sourceSha256": sha[0], "stockControlSha256": sha[1], "removedEdgeIndex": args.removed_edge,
        "beforeFailureCount": len(baseline.failures), "afterFailureCount": len(fresh.failures),
        "acceptedEdits": edits, "refused": refused, "protectedSeamRetained": True, "unrelatedSelectedOccurrenceExcluded": True,
    }, indent=2) + "\n")
    print("PASS real natural post-cut coincident seam recovered with unchanged exterior and complete fresh readback proof.")
    print("PASS approved protected seam emitted no exchange attempt. Remaining whole-solid failures keep qualification blocked.")
    print("PASS the third selected occurrence is outside the natural ownership-cut scope.")


if __name__ == "__main__":
    main()
