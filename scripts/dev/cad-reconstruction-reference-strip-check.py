"""Check the approved reference strip on private native snapshots and stock export.

Run with the CAD runtime and src/engine/cad on PYTHONPATH. This accepts frozen
verification inputs without bundling proprietary CAD, and never adopts output.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BinTools import BinTools
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.BRep import BRep_Tool
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopExp import TopExp

from assembly_repair import LocalBooleans
from assembly_step import inventory, read_step, subshapes
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_protection import require_unbroken_gaps, required_contact
from reconstruction_reference_gap import measure_reference_source, verify_reference_gap
from reconstruction_reference_strip import reconstruct_reference_strip
from reconstruction_stock import write_stock_donor


def load_bin(path):
    result = TopoDS_Shape()
    assert BinTools.Read_s(result, str(path)) and not result.IsNull()
    return result


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def anchors(shape):
    return sorted((BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord(), BRep_Tool.Tolerance_s(TopoDS.Vertex(v)))
                  for v in subshapes(shape, TopAbs_VERTEX))


def edge_endpoints(edge):
    return sorted(BRep_Tool.Pnt_s(v).Coord() for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)))


def transport_edge_rows(candidate, received, ids):
    edge_map = indexed(candidate, TopAbs_EDGE)
    result = []
    for edge_index in ids:
        before = TopoDS.Edge(edge_map.FindKey(edge_index))
        expected = edge_endpoints(before)
        found = [TopoDS.Edge(item) for item in subshapes(received, TopAbs_EDGE)
                 if not BRep_Tool.Degenerated_s(TopoDS.Edge(item)) and
                 all(max(abs(a-b) for a, b in zip(p, q)) <= 1.e-9
                     for p, q in zip(expected, edge_endpoints(TopoDS.Edge(item))))]
        assert len(found) == 1, (edge_index, len(found), expected)
        after, = found
        faces = [TopoDS.Face(item) for item in subshapes(received, TopAbs_FACE)
                 if any(after.IsSame(edge) for edge in subshapes(item, TopAbs_EDGE))]
        assert len(faces) == 2
        limit = BRep_Tool.Tolerance_s(after)
        residuals = [curve_deviation(after, face)["maxDeviationMm"] for face in faces]
        result.append({"edgeIndex": edge_index, "anchorMm": expected, "receiverEdgeToleranceMm": limit,
                       "sourceEdgeToleranceMm": BRep_Tool.Tolerance_s(before),
                       "actualCurveToSurfaceMm": residuals, "newToleranceIncrease":
                           limit > BRep_Tool.Tolerance_s(before) + 1.e-12,
                       "exactLocal": max(residuals) <= limit})
    return result


def protection_checks(frozen, current, protection):
    patches = [required_contact(current, row, LocalBooleans())[0] for row in protection["contacts"]]
    return {
        "contacts": [{"patchCount": len(group), "areaMm2": math.fsum(patch.area for patch in group)}
                     for group in patches],
        "gaps": [require_unbroken_gaps(frozen, current, row) for row in protection["gaps"]],
    }


def donor(shape, file):
    write_stock_donor(shape, file)
    _, instances, _ = inventory(read_step(str(file)))
    assert len(instances) == 1
    return instances[0].shape


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("al-source", "pc-source", "al-reconstructed", "pc-native", "reference", "other-rays", "protection", "report"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    options = parser.parse_args()
    profile = json.loads(options.reference.read_text())
    row = profile["profile"]
    index_al, index_pc = row["bodyIndices"]
    pair_size = max(index_al, index_pc) + 1
    frozen = [None] * pair_size
    frozen[index_al], frozen[index_pc] = load_bin(options.al_source), load_bin(options.pc_source)
    assert [digest(options.al_source), digest(options.pc_source)] == profile["sourceSnapshothashes"]
    recorded = measure_reference_source(frozen, row)
    regions = json.loads(options.other_rays.read_text())["observations"]
    other_rays = [ray for collection in regions.values() for ray in collection]
    source_candidate = load_bin(options.pc_native)
    before = anchors(source_candidate)
    candidate, proof = reconstruct_reference_strip(source_candidate, row, source=source_candidate, excluded_rays=other_rays)
    assert all(analyzer(candidate, exact).IsValid() for exact in (False, True))
    assert set(before).issubset(anchors(candidate))
    assert proof["guardedOtherRays"] == len(other_rays)
    current = frozen[:]
    al_candidate = load_bin(options.al_reconstructed)
    current[index_al], current[index_pc] = al_candidate, candidate
    protection = json.loads(options.protection.read_text())["protection"]
    native_protection = protection_checks(frozen, current, protection)
    native = verify_reference_gap(current, row, recorded)
    assert native["maxCrossingDriftMm"] <= 1.e-9
    with TemporaryDirectory(prefix="thermal-reference-strip-") as folder:
        al_step = Path(folder) / "al-reference-seam-private.step"
        pc_step = Path(folder) / "pc-reference-strip-private.step"
        current[index_al] = donor(al_candidate, al_step)
        current[index_pc] = received = donor(candidate, pc_step)
        fresh_protection = protection_checks(frozen, current, protection)
        fresh = verify_reference_gap(current, row, recorded)
        selected_edges = [*proof["edgeDescendants"][proof["sourceEdgeIndex"]][1:-1], *proof["newCollarEdgeIndices"]]
        local = transport_edge_rows(candidate, received, selected_edges)
        assert all(not edge["newToleranceIncrease"] for edge in local)
        assert all(edge["exactLocal"] for edge in local), local
        standard, exact = analyzer(received, False), analyzer(received, True)
        report = {"proof": proof, "nativeReferenceGap": native, "freshReferenceGap": fresh,
                  "freshCompleteBodyStandard": standard.IsValid(), "freshCompleteBodyExact": exact.IsValid(),
                  "freshCompleteInvalidFaceCount": sum(not exact.IsValid(f) for f in subshapes(received, TopAbs_FACE)),
                  "freshLocalEdges": local, "sourceProofSha256": digest(options.reference),
                  "nativeProtection": native_protection, "freshProtection": fresh_protection,
                  "nativePcInputSha256": digest(options.pc_native), "nativeAlInputSha256": digest(options.al_reconstructed),
                  "freshPrivateStepSha256": [digest(al_step), digest(pc_step)]}
    options.report.write_text(json.dumps(report, indent=2) + "\n")
    print(f"Reference rays: {native['sampleCount']} native and both freshly imported; all {len(local)} local edges exact.")
    print(f"Complete fresh solid: standard={report['freshCompleteBodyStandard']}, exact={report['freshCompleteBodyExact']}.")


if __name__ == "__main__":
    main()
