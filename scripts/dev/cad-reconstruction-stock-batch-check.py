"""Exercise independent stock subdivision and measured modifier rejection on a frozen BREP."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BinTools import BinTools
from OCP.TopAbs import TopAbs_FACE
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.gp import gp_Vec

from assembly_step import subshapes
from cad_reconstruction import topology_copy
from reconstruction_stock import _stock_measurement
from reconstruction_stock_batch import (
    certify_regenerated_edges, introduced_stock_issues, recover_trace_batch, stock_edit_regressions,
)
from reconstruction_stock_curve_stations import retained_trim_targets, verify_stock_trim_images
from reconstruction_stock_locked_trims import verify_protected_representation
from reconstruction_stock_neighborhood import StockNeighborhood, _choice_is_improvement, _remap_state


def check_protected_trim_custody(path):
    box = BRepPrimAPI_MakeBox(2., 3., 4.).Solid()
    candidate, _ = topology_copy(box)
    unchanged = _stock_measurement(candidate, path, "protected-reference", set())
    assert unchanged.clear
    proofs, rejected = verify_protected_representation(box, candidate, unchanged, {1, 2})
    assert {row["faceIndex"] for row in proofs} == {1, 2} and not rejected
    assert all(row["verifiedTrimOccupancyPoints"] > 0 for row in proofs)
    face = TopoDS.Face(subshapes(candidate, TopAbs_FACE)[0])
    location = TopLoc_Location()
    raw = BRep_Tool.Surface_s(face, location)
    moved = raw.Translated(gp_Vec(2e-8, 0., 0.))
    BRep_Builder().UpdateFace(face, moved, location, 0.)
    proofs, rejected = verify_protected_representation(box, candidate, unchanged, {1})
    assert not proofs and set(rejected) == {1}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--source-sha256", required=True)
    parser.add_argument("--protected-face", action="append", type=int, default=[])
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--edge", action="append", type=int)
    selection.add_argument("--whole-family", action="store_true")
    parser.add_argument("--expected-rejected-edge", action="append", type=int)
    parser.add_argument("--minimum-certified-source-edges", type=int, default=2)
    parser.add_argument("--report", required=True, type=Path)
    opts = parser.parse_args()
    assert sha256(opts.source.read_bytes()).hexdigest() == opts.source_sha256
    shape = TopoDS_Shape()
    assert BinTools.Read_s(shape, str(opts.source))
    locked = set(opts.protected_face)
    with TemporaryDirectory(prefix="thermal-stock-batch-test-") as scratch:
        path = Path(scratch)
        check_protected_trim_custody(path)
        baseline = _stock_measurement(shape, path, "source", locked)
        scope = baseline.failures
        if opts.edge:
            scope = [row for row in scope if row["edgeIndex"] in opts.edge]
            assert {row["edgeIndex"] for row in scope} == set(opts.edge)
        faces = {i: i for i in range(1, len(subshapes(shape, TopAbs_FACE)) + 1)}
        state = StockNeighborhood(shape, baseline, faces, set(), set(), locked, locked)
        receipts, excluded = [], set()

        def inspect(tag, builder):
            candidate, receipt = builder()
            remapped_locks = {receipt["faceIndexMap"][i] for i in locked}
            sampled = _stock_measurement(candidate, path, f"{tag}-{len(receipts)}", remapped_locks)
            proof, bad = certify_regenerated_edges(candidate, sampled, receipt)
            images, moved = verify_stock_trim_images(candidate, sampled, retained_trim_targets(receipt))
            regressions = stock_edit_regressions(candidate, baseline.report, sampled.report, receipt)
            receipt.update(freshEdgeProof=proof, failedRegeneratedEdges=sorted(set(bad) | set(moved)),
                           regressedSourceEdges=regressions)
            rejected = sorted(p["sourceEdgeIndex"] for p in receipt["partitions"]
                              if set(bad).intersection(p["subcurveEdgeIndices"]))
            introduced = sorted(introduced_stock_issues(baseline.report, sampled.report, receipt))
            receipts.append({"failedSourceEdges": rejected, "freshBoundaries": proof,
                             "attributedStockRegressions": regressions, "introducedStockIssues": introduced,
                             "freshPhysicalTrimImages": images, "movedFreshPhysicalTrimEdges": moved,
                             "subdividedSourceEdgeCount": len(receipt["partitions"]),
                             "remainingRelations": len(sampled.failures)})
            if not bad and not moved and _choice_is_improvement(baseline, sampled, receipt):
                return _remap_state(state, candidate, sampled, receipt), receipt, sampled
            return None, receipt, sampled

        result = recover_trace_batch(state, scope, inspect, excluded)
        assert result is not None
        if opts.expected_rejected_edge is not None:
            assert {i for attempt in receipts for i in attempt["failedSourceEdges"]} == set(opts.expected_rejected_edge)
        assert not receipts[-1]["introducedStockIssues"]
        assert not receipts[-1]["movedFreshPhysicalTrimEdges"]
        assert receipts[-1]["subdividedSourceEdgeCount"] >= opts.minimum_certified_source_edges
        assert all(row["localExactAndNoGrowth"] for row in receipts[-1]["freshBoundaries"])
        assert len(result.snapshot.failures) < len(baseline.failures)
    opts.report.write_text(json.dumps({
        "sourceSha256": opts.source_sha256, "sourceFailedRelations": len(baseline.failures),
        "candidateFailedRelations": len(result.snapshot.failures), "readbacks": receipts,
    }, indent=2) + "\n")
    print(f"Verified disjoint stock subdivisions in {len(receipts)} trial transfers.")


if __name__ == "__main__":
    main()
