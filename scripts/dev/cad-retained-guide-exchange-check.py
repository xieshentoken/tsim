"""Exercise a bounded physical guide refill against independent ordinary STEP import."""

import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepTools import BRepTools
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS, TopoDS_Shape

from assembly_step import inventory, read_step, subshapes
from cad_reconstruction import protected_unchanged
from cad_validity import indexed
from reconstruction_curves import BoundaryError
from reconstruction_retained_guide import refit_retained_guides
from reconstruction_retained_parameters import align_retained_parameters
from reconstruction_stock import write_stock_donor
from reconstruction_stock_batch import certify_regenerated_edges
from reconstruction_stock_curve_stations import retained_trim_targets, verify_stock_trim_images
from reconstruction_stock_inspection import inspect_stock
from reconstruction_stock_locked_trims import verify_protected_representation


def measure(shape, path):
    write_stock_donor(shape, path)
    _, (actual,), _ = inventory(read_step(str(path)))
    return inspect_stock(shape, actual.shape, set())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--source-sha256", required=True)
    parser.add_argument("--expected-edge", required=True, type=int, action="append")
    parser.add_argument("--report", required=True, type=Path)
    parser.add_argument("--subdivide", action="store_true")
    options = parser.parse_args()

    assert hashlib.sha256(options.source.read_bytes()).hexdigest() == options.source_sha256
    native = TopoDS_Shape()
    assert BRepTools.Read_s(native, str(options.source), BRep_Builder())
    native, = subshapes(native, TopAbs_SOLID)
    expected = set(options.expected_edge)
    recover = align_retained_parameters if options.subdivide else refit_retained_guides

    with TemporaryDirectory(prefix="thermal-retained-guide-check-") as scratch:
        folder = Path(scratch)
        initial = measure(native, folder / "initial.step")
        rows = [row for row in initial.failures if row["edgeIndex"] in expected]
        assert {row["edgeIndex"] for row in rows} == expected
        protected = {i for row in rows for i in row["incidentFaceIndices"]}
        try:
            recover(native, rows, protected=protected)
        except BoundaryError:
            pass
        else:
            raise AssertionError("The helper rewrote explicitly protected guides.")

        current, fresh = native, initial
        remaining = {i: i for i in expected}
        completed = []
        while remaining:
            rows = [row for row in fresh.failures if row["edgeIndex"] in remaining.values()]
            candidate, receipt = recover(current, rows)
            partitions = receipt.get("partitions")
            edited = ({r["sourceEdgeIndex"] for r in partitions} if partitions
                      else set(receipt["regeneratedEdgeIndices"]))
            assert edited and edited <= set(remaining.values())
            old_faces, new_faces = (list(map(TopoDS.Face, subshapes(shape, TopAbs_FACE)))
                                    for shape in (current, candidate))
            assert len(old_faces) == len(new_faces)
            if partitions:
                assert all(i["maximumTrimImageDriftMm"] <= 1e-10
                           for row in partitions for i in row["intervals"])
            else:
                old_edges, new_edges = (list(map(TopoDS.Edge, subshapes(shape, TopAbs_EDGE)))
                                        for shape in (current, candidate))
                assert len(old_edges) == len(new_edges)
                ids = indexed(current, TopAbs_EDGE)
                affected = receipt["affectedFaceIndicesBefore"]
                face_edges = {i: [ids.FindIndex(edge) for edge in subshapes(old_faces[i - 1], TopAbs_EDGE)]
                              for i in affected}
                assert protected_unchanged(affected, old_faces, new_faces, old_edges, new_edges, face_edges)
            anchor_sets = [
                [(BRep_Tool.Pnt_s(vertex).Coord(), BRep_Tool.Tolerance_s(vertex))
                 for vertex in map(TopoDS.Vertex, subshapes(shape, TopAbs_VERTEX))]
                for shape in (current, candidate)
            ]
            assert anchor_sets[0] == [anchor_sets[1][receipt["vertexIndexMap"][i] - 1]
                                     for i in range(1, len(anchor_sets[0]) + 1)]
            old_unresolved = {r["edgeIndex"] for r in fresh.failures} - edited
            fresh = measure(candidate, folder / f"independent-{len(completed)}.step")
            proof, invalid = certify_regenerated_edges(candidate, fresh, receipt)
            assert not invalid and len(proof) == len(receipt["regeneratedEdgeIndices"])
            images, moved = verify_stock_trim_images(candidate, fresh, retained_trim_targets(receipt))
            assert not moved
            domains, rejected = verify_protected_representation(
                current, candidate, fresh, receipt["affectedFaceIndicesBefore"],
                lineage=receipt if partitions else None)
            assert not rejected, rejected
            assert fresh.report["standard"] and not fresh.report["transportIssues"]
            assert not fresh.report["toleranceIncreases"] and not fresh.report["normalizedPointEdges"]
            assert {r["edgeIndex"] for r in fresh.failures} == {receipt["edgeIndexMap"][i] for i in old_unresolved}
            assert all(row["localExactAndNoGrowth"] for row in proof)
            completed.append({"sourceEdges": sorted(i for i, j in remaining.items() if j in edited),
                              "guideEvidence": receipt.get("retainedGuideEvidence", partitions),
                              "independentlyReadRegeneratedEdges": proof,
                              "independentlyReadTrimImages": images, "retainedDomainProof": domains})
            remaining = {i: receipt["edgeIndexMap"][j] for i, j in remaining.items() if j not in edited}
            current = candidate
        options.report.write_text(json.dumps({
            "baselineSha256": options.source_sha256,
            "baselineStock": initial.report,
            "candidateStock": fresh.report,
            "originalNativeTrimsAndAnchorsIdentical": True,
            "independentBatches": completed,
        }, indent=2) + "\n")


if __name__ == "__main__":
    main()
