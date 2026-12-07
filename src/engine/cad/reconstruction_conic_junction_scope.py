"""Validate a source-bound corner move without authorizing other trim edits."""

from dataclasses import dataclass
from math import isfinite
import re

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt

from assembly_step import subshapes
from cad_validity import indexed
from reconstruction_conic_corner import measure_retained_support_junction
from reconstruction_conic_scope import source_curve_digest
from reconstruction_conic_shared_edge import trace_shared_conic_guide


POSITION_MM = 1e-9


@dataclass(frozen=True)
class BoundJunction:
    retained_index: int
    moving_index: int
    retained_support_guide: object
    root: object
    evidence: dict


def _keys(row, keys):
    return isinstance(row, dict) and set(row) == set(keys.split())


def _indices(values, count, minimum):
    return (isinstance(values, list) and len(values) == count and
            all(type(i) is int and i >= minimum for i in values) and len(set(values)) == count)


def _numbers(values, count):
    return (isinstance(values, list) and len(values) == count and
            all(type(x) in (float, int) and isfinite(x) for x in values))


def _guide(row, interval_key):
    return (_keys(row, f"edgeIndex faceIndices guideSha256 {interval_key}") and
            _indices([row["edgeIndex"]], 1, 1) and _indices(row["faceIndices"], 2, 1) and
            isinstance(row["guideSha256"], str) and re.fullmatch(r"[a-f0-9]{64}", row["guideSha256"]) and
            _numbers(row[interval_key], 2) and row[interval_key][0] < row[interval_key][1])


def validate_junction_scope(scope, digest, selected, protections):
    if not _keys(scope, "schemaVersion sourceSha256 bodyIndices instancePaths retainedGuide movingCorner"):
        raise ValueError("A corner move requires an explicit source-bound versioned scope.")
    if type(scope["schemaVersion"]) is not int or scope["schemaVersion"] != 1 or scope["sourceSha256"] != digest:
        raise ValueError("The corner approval must identify the current frozen STEP and version 1.")
    indices = scope["bodyIndices"]
    if not _indices(indices, 2, 0) or selected != [indices[1]]:
        raise ValueError("Only the moving corner occurrence may be selected for this repair.")
    if any(protections.get(key) for key in ("pairedConicTrims", "referenceGaps", "overlapWindows", "naturalInterfaces")):
        raise ValueError("Approve the corner move separately from the other boundary operations.")
    paths = scope["instancePaths"]
    if (not isinstance(paths, list) or len(paths) != 2 or
            any(not isinstance(path, list) or not 1 <= len(path) <= 64 or
                any(not isinstance(name, str) or not 1 <= len(name) <= 512 for name in path) for path in paths)):
        raise ValueError("The two frozen occurrence paths are required for a corner move.")
    corner = scope["movingCorner"]
    if (not _guide(scope["retainedGuide"], "rootInterval") or
            not _keys(corner, "faceIndex vertexIndex originalPointMm approvedPointMm masterEdgeIndex incidentEdges") or
            not all(_indices([corner[key]], 1, 1) for key in ("faceIndex", "vertexIndex", "masterEdgeIndex")) or
            not all(_numbers(corner[key], 3) for key in ("originalPointMm", "approvedPointMm")) or
            corner["originalPointMm"] == corner["approvedPointMm"]):
        raise ValueError("The retained guide, moving vertex and exact approved position must be bound.")
    rows = corner["incidentEdges"]
    if not isinstance(rows, list) or len(rows) != 3 or not all(_guide(row, "cornerInterval") for row in rows):
        raise ValueError("Supply three original incident edge bindings and their finite corner intervals.")
    by_index = {row["edgeIndex"]: row for row in rows}
    source_face, master = corner["faceIndex"], by_index.get(corner["masterEdgeIndex"])
    if len(by_index) != len(rows) or not master or source_face in master["faceIndices"]:
        raise ValueError("The distinct incident edges must bind the source three-face corner.")
    for face in master["faceIndices"]:
        if not any(set(row["faceIndices"]) == {face, source_face} for row in rows):
            raise ValueError("The original corner edges must describe the three incident supports.")


def _bound_edge(shape, row):
    faces, edges = indexed(shape, TopAbs_FACE), indexed(shape, TopAbs_EDGE)
    index = row["edgeIndex"]
    if index > edges.Extent():
        raise ValueError("An approved original corner edge is absent from the frozen occurrence.")
    edge = TopoDS.Edge(edges.FindKey(index).Oriented(TopAbs_FORWARD))
    incidence = {i for i in range(1, faces.Extent() + 1)
                 if any(item.IsSame(edge) for item in subshapes(faces.FindKey(i), TopAbs_EDGE))}
    if incidence != set(row["faceIndices"]) or source_curve_digest(edge) != row["guideSha256"]:
        raise ValueError("An original corner edge has different incident faces or a different 3D guide.")
    return edge


def _station_interval(edge, vertex, row):
    curve = BRepAdaptor_Curve(edge)
    lower, upper = curve.FirstParameter(), curve.LastParameter()
    first = TopExp.FirstVertex_s(edge).IsSame(vertex)
    last = TopExp.LastVertex_s(edge).IsSame(vertex)
    lo, hi = row["cornerInterval"]
    if (first == last or
            not (lo <= lower < hi < upper if first else lower < lo < upper <= hi)):
        raise ValueError("A bounded corner interval must reach one original endpoint and one interior rejoin station.")
    join = hi if first else lo
    return {"edgeIndex": row["edgeIndex"], "cornerAtFirstParameter": first,
            "sourceCurveInterval": [lower, upper], "rejoinParameter": join,
            "rejoinPointMm": list(curve.Value(join).Coord())}


def bind_junction_scope(originals, paths, scope):
    retained, moving = scope["bodyIndices"]
    if any(i >= len(originals) or list(paths[i]) != path
           for i, path in zip((retained, moving), scope["instancePaths"], strict=True)):
        raise ValueError("The retained guide or moving corner occurrence path differs from the approved source.")
    corner = scope["movingCorner"]
    shape = originals[moving]
    vertices = indexed(shape, TopAbs_VERTEX)
    if corner["vertexIndex"] > vertices.Extent():
        raise ValueError("The moving vertex is absent from the frozen occurrence.")
    vertex = TopoDS.Vertex(vertices.FindKey(corner["vertexIndex"]))
    original = BRep_Tool.Pnt_s(vertex)
    if original.Distance(gp_Pnt(*corner["originalPointMm"])) > POSITION_MM:
        raise ValueError("The actual frozen vertex differs from the approved original position.")
    edges = {row["edgeIndex"]: _bound_edge(shape, row) for row in corner["incidentEdges"]}
    actual = {i for i, edge in enumerate(subshapes(shape, TopAbs_EDGE), 1)
              if any(child.IsSame(vertex) for child in subshapes(edge, TopAbs_VERTEX))}
    if actual != edges.keys():
        raise ValueError("The edit must bind the complete original incident-edge set of the moving vertex.")
    stations = [_station_interval(edges[row["edgeIndex"]], vertex, row) for row in corner["incidentEdges"]]
    retained_guide = scope["retainedGuide"]
    master = _bound_edge(originals[retained], retained_guide)
    retained_faces = indexed(originals[retained], TopAbs_FACE)
    guide = trace_shared_conic_guide(master, *(TopoDS.Face(retained_faces.FindKey(i)) for i in retained_guide["faceIndices"]))
    face = TopoDS.Face(indexed(shape, TopAbs_FACE).FindKey(corner["faceIndex"]))
    span = max(original.Distance(gp_Pnt(*row["rejoinPointMm"])) for row in stations)
    root = measure_retained_support_junction(guide, face, retained_guide["rootInterval"], original, span)
    approved = gp_Pnt(*corner["approvedPointMm"])
    if root.position.Distance(approved) > POSITION_MM:
        raise ValueError("The measured support intersection differs from the approved corner position.")
    raw_first, raw_last = BRep_Tool.Range_s(master)
    source_curve = BRep_Tool.Curve_s(master, raw_first, raw_last)
    original_guide = GeomAPI_ProjectPointOnCurve(root.position, source_curve, raw_first, raw_last)
    retained_tolerance = BRep_Tool.Tolerance_s(master)
    if not original_guide.NbPoints() or original_guide.LowerDistance() > retained_tolerance:
        raise ValueError("The retained support intersection leaves the existing original 3D guide budget.")
    evidence = {
        "schemaVersion": 1,
        "bodyIndices": [retained, moving],
        "originalPointMm": list(original.Coord()),
        "approvedPointMm": corner["approvedPointMm"],
        "movingDistanceMm": original.Distance(approved),
        "originalVertexToleranceMm": BRep_Tool.Tolerance_s(vertex),
        "root": root.evidence,
        "spanToFurthestApprovedRejoinMm": span,
        "retainedOriginalGuideNearestParameter": original_guide.LowerDistanceParameter(),
        "retainedOriginalGuideDeviationMm": original_guide.LowerDistance(),
        "retainedOriginalGuideToleranceMm": retained_tolerance,
        "incidentRejoinStations": stations,
    }
    return BoundJunction(retained, moving, guide, root, evidence)


def rebuild_junction_scope(source, scope, bound):
    """Attempt only authorized prefixes and retain the independent stock failure."""
    from pathlib import Path
    from tempfile import TemporaryDirectory

    from assembly_step import inventory, metrics, read_step
    from cad_reconstruction import ReconstructionError
    from cad_validity import analyzer
    from reconstruction_conic_corner_splice import reshape_shared_conic_corner
    from reconstruction_identity import verify_selected_exchange
    from reconstruction_stock import write_stock_donor
    from reconstruction_stock_batch import certify_regenerated_edges
    from reconstruction_stock_inspection import inspect_stock

    candidate, proof = reshape_shared_conic_corner(source, scope, bound.retained_support_guide, bound.root)
    previous, examined = analyzer(source, True), analyzer(candidate, True)
    original_faces = subshapes(source, TopAbs_FACE)
    faces = subshapes(candidate, TopAbs_FACE)
    stock_exchange = {"accepted": False, "target": "default AP214 STEP readback", "passes": []}
    row = {
        "bodyIndex": bound.moving_index,
        "sourceExact": previous.IsValid(),
        "sourceFailedFaceCount": sum(not previous.IsValid(face) for face in original_faces),
        "exact": examined.IsValid(),
        "failedFaceIndices": [i for i, face in enumerate(faces, 1) if not examined.IsValid(face)],
        "nativeTolerancesPreserved": True,
        "sourceVerticesPreserved": False,
        "modifiedEdgeIndices": proof["modifiedEdgeIndices"],
        "reconstructedEdges": proof["incidentTrims"],
        "reconstructedSupports": [],
        "maxEdgeDisplacementMm": max(receipt["maxLocalGuideDisplacementMm"] for receipt in proof["incidentTrims"]),
        "stockExchange": stock_exchange,
    }
    evidence = {
        "schemaVersion": 1, "lengthUnit": "mm", "sourcePairedConicJunction": scope,
        "sourceJunction": bound.evidence, "nativeJunction": proof, "bodies": [row],
    }
    donor_proof = {"regeneratedEdgeIndices": row["modifiedEdgeIndices"]}
    with TemporaryDirectory(prefix="thermal-paired-corner-") as workspace:
        path = Path(workspace) / "corner.step"
        try:
            write_stock_donor(candidate, path)
            _, (receiver,), _ = inventory(read_step(str(path)))
            observation = inspect_stock(candidate, receiver.shape, set())
            stock_exchange["passes"].append({"pass": "scoped-corner", **observation.report,
                                             "measuredBoundaries": list(observation.failures)})
            guides, rejected = certify_regenerated_edges(candidate, observation, donor_proof)
            stock_exchange["approvedGuideReadback"] = guides
            stock_exchange["rejectedApprovedGuideIndices"] = rejected
            if observation.clear and row["exact"] and not rejected and len(guides) == len(row["modifiedEdgeIndices"]):
                matched, normalized = verify_selected_exchange(candidate, receiver.shape, metrics(candidate),
                                                              metrics(receiver.shape), "scoped conic corner")
                stock_exchange.update(accepted=True, verification={"matchedToleranceEntities": matched,
                                                                  "normalizedPointEdges": normalized})
        except (ValueError, RuntimeError, OSError, TypeError) as error:
            raise ReconstructionError(f"The bounded corner could not be verified through ordinary STEP: {error}", evidence) from error
    if not stock_exchange["accepted"]:
        raise ReconstructionError("The bounded corner did not pass complete native and ordinary STEP checks.", evidence)
    return {bound.moving_index: candidate}, evidence


def verify_junction_readback(shapes, scope, bound, proof):
    retained = shapes[bound.retained_index]
    _bound_edge(retained, scope["retainedGuide"])
    moving = shapes[bound.moving_index]
    candidates = [BRep_Tool.Pnt_s(TopoDS.Vertex(v)) for v in subshapes(moving, TopAbs_VERTEX)]
    approved = gp_Pnt(*scope["movingCorner"]["approvedPointMm"])
    matches = [p for p in candidates if p.Distance(approved) <= POSITION_MM]
    if len(matches) != 1 or len(candidates) - 1 != proof["unchangedOriginalVertexCount"]:
        raise ValueError("Ordinary STEP did not preserve a unique approved corner and all other anchors.")
    return {
        "schemaVersion": 1,
        "sourceSha256": scope["sourceSha256"],
        "bodyIndices": scope["bodyIndices"],
        "retainedGuide": scope["retainedGuide"],
        "movingCorner": scope["movingCorner"],
        "originalPointMm": bound.evidence["originalPointMm"],
        "readbackPointMm": list(matches[0].Coord()),
        "movedVertexIndex": proof["movedVertexIndex"],
        "modifiedEdgeIndices": proof["modifiedEdgeIndices"],
        "unchangedOriginalVertexCount": proof["unchangedOriginalVertexCount"],
        "preservedOriginalSupports": True,
        "preservedOutsideCorner": True,
        "preservedRetainedGuide": True,
    }
