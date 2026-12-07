"""Schedule and isolate independent CAD boundary groups for stock STEP exchange."""

from collections import defaultdict

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS

from assembly_step import subshapes
from cad_validity import indexed
from reconstruction_stock_point_corner import partition_trace_batch, verify_point_corner_exchange


def stock_families(shape, rows):
    faces = indexed(shape, TopAbs_FACE)
    supports = {}
    for row in rows:
        for i in row["incidentFaceIndices"]:
            if i not in supports:
                adaptor = BRepAdaptor_Surface(TopoDS.Face(faces.FindKey(i)))
                supports[i] = adaptor.GetType().name
    families = defaultdict(list)
    for row in rows:
        kinds = tuple(sorted(supports[i] for i in row["incidentFaceIndices"]))
        families[row["category"], kinds].append(row)
    return families


def introduced_stock_issues(before, after, receipt):
    """Identify new per-entity issues in the candidate's native index space."""
    same_inventory = before["beforeCounts"] == after["beforeCounts"]

    def candidate_id(kind, source):
        return receipt.get(f"{kind}IndexMap", {}).get(source, source if same_inventory else None)

    previous_growth = {
        (row["kind"], candidate_id(row["kind"], row["index"])): row["receiverToleranceMm"]
        for row in before["toleranceIncreases"]
    }
    previous_drift = {
        candidate_id("edge", row["edgeIndex"]): row["sampledExchangeDisplacementMm"]
        for row in before["displacedTraces"]
    }
    new_growth = {(row["kind"], row["index"]) for row in after["toleranceIncreases"]
                  if row["receiverToleranceMm"] > previous_growth.get((row["kind"], row["index"]), 0.) + 1e-12}
    new_drift = {("edge", row["edgeIndex"]) for row in after["displacedTraces"]
                 if row["sampledExchangeDisplacementMm"] > previous_drift.get(row["edgeIndex"], 0.) + 1e-12}
    return new_growth | new_drift


def stock_edit_regressions(candidate, before, after, receipt):
    """Attribute a fresh regression to a unique modifier with shared physical topology."""
    issues = introduced_stock_issues(before, after, receipt)
    if not issues:
        return []
    edges, faces, vertices = (indexed(candidate, kind) for kind in (TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX))
    ownership = defaultdict(set)
    partitions = receipt.get("partitions")
    if partitions:
        groups = [(row["sourceEdgeIndex"], row["subcurveEdgeIndices"],
                   [receipt["faceIndexMap"][face] for face in row["incidentFaceIndices"]])
                  for row in partitions]
    elif before["beforeCounts"] == after["beforeCounts"]:
        reverse = {i: j for j, i in receipt.get("edgeIndexMap", {}).items()}
        groups = [(reverse.get(i, i), [i], []) for i in receipt["regeneratedEdgeIndices"]]
    else:
        return []
    for source, descendants, face_ids in groups:
        for edge_index in descendants:
            edge = edges.FindKey(edge_index)
            ownership["edge", edge_index].add(source)
            for vertex in subshapes(edge, TopAbs_VERTEX):
                ownership["vertex", vertices.FindIndex(vertex)].add(source)
        for face in face_ids:
            ownership["face", face].add(source)
    if not partitions:
        face_map = receipt["faceIndexMap"]
        for i in receipt["affectedFaceIndicesBefore"]:
            face_index = face_map[i]
            for edge in subshapes(faces.FindKey(face_index), TopAbs_EDGE):
                ownership["face", face_index].update(ownership.get(("edge", edges.FindIndex(edge)), ()))
    for kind, index in issues:
        if kind != "edge" or ownership[kind, index]:
            continue
        for vertex in subshapes(edges.FindKey(index), TopAbs_VERTEX):
            ownership[kind, index].update(ownership["vertex", vertices.FindIndex(vertex)])
        if not ownership[kind, index]:
            edge = edges.FindKey(index)
            for face_index in range(1, faces.Extent() + 1):
                owners = ownership.get(("face", face_index))
                if owners and any(edge.IsSame(other) for other in subshapes(faces.FindKey(face_index), TopAbs_EDGE)):
                    ownership[kind, index].update(owners)
    return sorted({next(iter(ownership[issue])) for issue in issues if len(ownership[issue]) == 1})


def recover_trace_batch(current, rows, inspect_trial, rejected_partition_anchors):
    """Find a certified disjoint subset against actual full-shape stock evidence."""
    edges = indexed(current.shape, TopAbs_EDGE)
    signatures = {}
    ranked = []
    eligible = (row for row in rows
                if 0 < row["receiverToleranceMm"] < row["maxReceiverResidualMm"] <= row["stagedToleranceMm"])
    for row in sorted(eligible, key=lambda item: item["maxReceiverResidualMm"] / item["receiverToleranceMm"]):
        i = row["edgeIndex"]
        if current.locked.intersection(row["incidentFaceIndices"]):
            continue
        edge = TopoDS.Edge(edges.FindKey(i).Oriented(TopAbs_FORWARD))
        signatures[i] = tuple(sorted(BRep_Tool.Pnt_s(v).Coord() for v in
                                     (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))))
        if signatures[i] not in rejected_partition_anchors:
            ranked.append(row)
    # One native copy filters these rows to disjoint physical neighborhoods.
    # Use lineage to remove identified regressions before dividing ambiguous groups.
    queue = [ranked]
    for _ in range(8):
        if not queue:
            break
        group = queue.pop(0)
        if len(group) < 2:
            continue
        updated, receipt, _ = inspect_trial("disjoint-retained-trace-partitions",
            lambda: partition_trace_batch(current.shape, group, current.locked))
        if updated:
            return updated
        bad = set((receipt or {}).get("failedRegeneratedEdges", ()))
        affected = {p["sourceEdgeIndex"] for p in (receipt or {}).get("partitions", ())
                    if bad.intersection(p["subcurveEdgeIndices"])}
        affected.update((receipt or {}).get("regressedSourceEdges", ()))
        affected.update(row["sourceEdgeIndex"] for row in (receipt or {}).get("skippedPartitions", ()))
        if affected:
            rejected_partition_anchors.update(signatures[i] for i in affected)
            queue.insert(0, [row for row in group if row["edgeIndex"] not in affected])
        else:
            planned = {p["sourceEdgeIndex"] for p in (receipt or {}).get("partitions", ())}
            divide = [row for row in group if not planned or row["edgeIndex"] in planned]
            if len(divide) >= 4:
                center = len(divide) // 2
                queue.extend((divide[:center], divide[center:]))
    return None



def certify_regenerated_edges(candidate, snapshot, receipt):
    """Report each old guide's independently matched physical STEP descendants."""
    proof = verify_point_corner_exchange(candidate, snapshot.shape, receipt, edge_map=snapshot.edge_map)
    drift = {row["edgeIndex"] for row in snapshot.report["displacedTraces"]}
    bad = {row["edgeIndex"] for row in proof if not row["localExactAndNoGrowth"]}
    return proof, sorted(bad | drift.intersection(receipt["regeneratedEdgeIndices"]))
