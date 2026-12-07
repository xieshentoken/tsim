"""Geometry-preserving subdivision for verified STEP exchange residuals."""

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, replace
from math import isfinite
from typing import TypedDict

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeVertex
from OCP.BRepTools import BRepTools_ReShape
from OCP.Geom import Geom_BSplineCurve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS, TopoDS_Shape, TopoDS_Wire
from OCP.TopExp import TopExp

from assembly_step import subshapes
from cad_reconstruction import available, same_support, topology_copy
from cad_validity import analyzer, indexed
from reconstruction_curves import BoundaryError, Trim, curve_samples, deviation, edge_range, fit_trim
from worker_progress import progress

TRACE_ROUNDOFF_MM = 1e-9   # STEP decimal exchange roundoff for this physical comparison.
TOLERANCE_ROUNDOFF_MM = 1e-12
MAX_SPLIT_DEPTH = 5
PointMm = tuple[float, float, float]


@dataclass(frozen=True)
class ExchangeSplitTarget:
    """One stock-readback edge and its two incident faces, using native 1-based indices."""

    edge_index: int
    incident_face_indices: tuple[int, int]
    max_residual_mm: float


class SplitSegment(TypedDict):
    parameterRange: tuple[float, float]
    anchorsMm: tuple[PointMm, PointMm]
    maxDeviationMm: float
    pointwiseTraceDriftMm: float
    edgeToleranceMm: float
    vertexTolerancesMm: tuple[float, float]


class SplitProof(TypedDict):
    sourceEdgeIndex: int
    incidentFaceIndices: tuple[int, int]
    source3dBounds: tuple[float, float]
    sourceEdgeToleranceMm: float
    maxResidualMm: float
    segments: list[SplitSegment]


def _inventory(shape):
    edges = indexed(shape, TopAbs_EDGE)
    faces = [TopoDS.Face(item) for item in subshapes(shape, TopAbs_FACE)]
    incident = defaultdict(list)
    for index, face in enumerate(faces, 1):
        for edge in subshapes(face, TopAbs_EDGE):
            incident[edges.FindIndex(edge)].append(index)
    return edges, faces, incident


def _edge_at(edges, index):
    return TopoDS.Edge(edges.FindKey(index).Oriented(TopAbs_FORWARD))


def _anchors(edge):
    return (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))


def _coordinates(edge):
    return tuple(BRep_Tool.Pnt_s(vertex).Coord() for vertex in _anchors(edge))


def _volume_topology(shape):
    return [len(subshapes(shape, kind)) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]


def _close_points(actual, expected):
    return sum((a - b) ** 2 for a, b in zip(actual, expected)) <= TRACE_ROUNDOFF_MM ** 2


def _match_trace(original, candidate, source_curve, candidate_curve, first, last):
    parameters = curve_samples((source_curve, candidate_curve), first, last, 33)
    return max(original.Value(t).Distance(candidate.Value(t)) for t in parameters)


def _fit_segments(curve, trims, first, last, limit, depth=0):
    segment = curve.Copy()
    segment.Segment(first, last, TOLERANCE_ROUNDOFF_MM)
    adaptor = GeomAdaptor_Curve(segment, first, last)
    projected = [fit_trim(segment, adaptor, replace(trim, pcurve=trim.pcurve.Trim(first, last, TOLERANCE_ROUNDOFF_MM)),
                          first, last, limit * .7) for trim in trims]
    if all(projected):
        return [(first, last, segment, projected)]
    midpoint = (first + last) / 2
    if depth >= MAX_SPLIT_DEPTH or not first < midpoint < last:
        raise BoundaryError("Bounded subdivision could not fit both stock STEP trim relations within the measured residual limit.")
    return (_fit_segments(curve, trims, first, midpoint, limit, depth + 1) +
            _fit_segments(curve, trims, midpoint, last, limit, depth + 1))


def _make_segments(edge, trims, fits, limit):
    old_adaptor, first, last = edge_range(edge)
    old_curve = BRep_Tool.Curve_s(edge, first, last)
    native_budget = BRep_Tool.Tolerance_s(edge)
    first_anchor, last_anchor = _anchors(edge)
    anchors = [first_anchor, *(BRepBuilderAPI_MakeVertex(old_curve.Value(end)).Vertex()
                              for _, end, _, _ in fits[:-1]), last_anchor]
    original_anchor_tolerances = [BRep_Tool.Tolerance_s(vertex) for vertex in anchors]
    builder = BRep_Builder()
    wire = TopoDS_Wire()
    builder.MakeWire(wire)
    proofs = []
    for n, (start, end, curve, projected) in enumerate(fits):
        make = BRepBuilderAPI_MakeEdge(curve, anchors[n], anchors[n + 1], start, end)
        if not make.IsDone():
            raise BoundaryError("The split 3D edge cannot retain both of its vertex anchors.")
        segment = make.Edge()
        tolerance = BRep_Tool.Tolerance_s(segment)
        vertex_tolerances = tuple(BRep_Tool.Tolerance_s(vertex) for vertex in _anchors(segment))
        added_vertex_tolerances = [tol for offset, tol in enumerate(vertex_tolerances) if 0 < n + offset < len(fits)]
        if (tolerance > native_budget + TOLERANCE_ROUNDOFF_MM or
                any(tol > native_budget + TOLERANCE_ROUNDOFF_MM for tol in added_vertex_tolerances)):
            raise BoundaryError("The new topology exceeds the stock STEP edge tolerance budget.")
        if (not all(a.IsSame(b) for a, b in zip(_anchors(segment), anchors[n:n + 2])) or
                vertex_tolerances != tuple(original_anchor_tolerances[n:n + 2])):
            raise BoundaryError("The split edge changed a vertex anchor or its native tolerance.")
        for trim, fit in zip(trims, projected):
            pcurve = fit.curve if fit.curve is not None else BRep_Tool.CurveOnSurface_s(edge, trim.face, first, last)
            if pcurve is None:
                raise BoundaryError("A split segment needs both incident surface trims.")
            builder.UpdateEdge(segment, pcurve, trim.face, 0.)
            builder.Range(segment, trim.face, start, end)
        builder.SameParameter(segment, True)
        builder.SameRange(segment, True)
        adaptor, _, _ = edge_range(segment)
        drift = _match_trace(old_adaptor, adaptor, old_curve, curve, start, end)
        residuals = [deviation(adaptor, Trim.from_face(trim.face_index, segment, trim.face).pcurve, trim.adaptor)
                     for trim in trims]
        if (not isfinite(drift) or drift > TRACE_ROUNDOFF_MM or max(residuals) > min(limit, tolerance) or
                BRep_Tool.Tolerance_s(segment) != tolerance):
            raise BoundaryError("A split segment changed the anchored 3D curve or exceeded an incident trim tolerance.")
        proofs.append(SplitSegment(parameterRange=(start, end), anchorsMm=_coordinates(segment), maxDeviationMm=max(residuals),
                                   pointwiseTraceDriftMm=drift, edgeToleranceMm=tolerance, vertexTolerancesMm=vertex_tolerances))
        builder.Add(wire, segment)
    return wire, proofs


def split_exchange_edges(shape: TopoDS_Shape, targets: Sequence[ExchangeSplitTarget],
                         protected_face_indices: Sequence[int] = ()) -> tuple[TopoDS_Shape, list[SplitProof]]:
    """Refit both trims of explicitly identified boundaries; split only failed intervals.

    Targets come from measured stock-reader evidence in the current shape's index
    space. The returned shape may still have unrelated faults. Publication needs
    independent default STEP readback and all assembly protection checks.
    """
    if shape.ShapeType() != TopAbs_SOLID or not targets:
        raise BoundaryError("Exchange subdivision needs a selected solid with measured trim failures.")
    shape, _ = topology_copy(shape)
    edges, faces, incident = _inventory(shape)
    protected = set(protected_face_indices)
    if any(type(index) is not int or not 1 <= index <= len(faces) for index in protected):
        raise BoundaryError("A protected face index leaves the exchange shape.")
    seen, proofs = set(), []
    reshaper = BRepTools_ReShape()
    for target in targets:
        index, limit = target.edge_index, target.max_residual_mm
        if type(index) is not int or not 1 <= index <= edges.Size() or index in seen or not isfinite(limit) or limit <= 0:
            raise BoundaryError("An exchange target needs a unique edge index and measured positive residual budget.")
        actual_incident = tuple(incident[index])
        if len(actual_incident) != 2 or set(actual_incident) != set(target.incident_face_indices):
            raise BoundaryError("The target no longer has the two measured incident faces.")
        if protected.intersection(actual_incident):
            raise BoundaryError("Exchange subdivision cannot edit a protected contact or support face.")
        seen.add(index)
        edge = _edge_at(edges, index)
        old_adaptor, first, last = edge_range(edge)
        curve = BRep_Tool.Curve_s(edge, first, last)
        trims = [Trim.from_face(i, edge, faces[i - 1]) for i in actual_incident]
        if (not isinstance(curve, Geom_BSplineCurve) or curve.IsPeriodic() or
                _anchors(edge)[0].IsSame(_anchors(edge)[1]) or not all(available(edge, trim) for trim in trims)):
            raise BoundaryError("Subdivision requires an open B-spline with two unambiguous native trims.")
        if limit > BRep_Tool.Tolerance_s(edge) + TOLERANCE_ROUNDOFF_MM:
            raise BoundaryError("The exchange residual budget exceeds the original edge tolerance.")
        if all(deviation(old_adaptor, trim.pcurve, trim.adaptor) <= limit for trim in trims):
            raise BoundaryError("The target does not have a measured trim error beyond its exchange budget.")
        fits = _fit_segments(curve, trims, first, last, limit)
        wire, segments = _make_segments(edge, trims, fits, limit)
        reshaper.Replace(edge, wire if len(segments) > 1 else subshapes(wire, TopAbs_EDGE)[0])
        proofs.append(SplitProof(sourceEdgeIndex=index, incidentFaceIndices=actual_incident,
                                 source3dBounds=(first, last), sourceEdgeToleranceMm=BRep_Tool.Tolerance_s(edge),
                                 maxResidualMm=limit, segments=segments))
        progress("reconstruction-exchange-split", edgeIndex=index, segments=len(segments))
    replacement = reshaper.Apply(shape)
    added = sum(len(proof["segments"]) - 1 for proof in proofs)
    old_counts = _volume_topology(shape)
    if (replacement.ShapeType() != TopAbs_SOLID or
            _volume_topology(replacement) != [old_counts[0], old_counts[1] + added, old_counts[2] + added] or
            any(not same_support(face, TopoDS.Face(reshaper.Apply(face))) for face in faces) or
            any(not reshaper.Apply(faces[index - 1]).IsSame(faces[index - 1]) for index in protected)):
        raise BoundaryError("The subdivision changed the solid inventory, an original support or a protected face.")
    old_vertices = indexed(shape, TopAbs_VERTEX)
    new_vertices = indexed(replacement, TopAbs_VERTEX)
    if any(not new_vertices.Contains(old_vertices.FindKey(i)) for i in range(1, old_vertices.Size() + 1)):
        raise BoundaryError("The subdivision changed an original vertex anchor.")
    return replacement, proofs


def verify_exchange_splits(expected_shape: TopoDS_Shape, actual_shape: TopoDS_Shape, proofs: Sequence[SplitProof]):
    """Verify each staged split against the normal, independently imported STEP solid."""
    if (not proofs or actual_shape.ShapeType() != TopAbs_SOLID or
            _volume_topology(actual_shape) != _volume_topology(expected_shape) or
            not analyzer(actual_shape, False).IsValid() or not analyzer(actual_shape, True).IsValid()):
        raise BoundaryError("Default STEP readback did not preserve the staged topology and pass both whole-solid validity checks.")
    before, _, before_incident = _inventory(expected_shape)
    after, after_faces, after_incident = _inventory(actual_shape)

    def curve_by_anchors(index):
        for i in range(1, index.Size() + 1):
            edge = _edge_at(index, i)
            if not BRep_Tool.Degenerated_s(edge) and all(not v.IsNull() for v in _anchors(edge)):
                yield i, edge, _coordinates(edge)

    expected, actual = list(curve_by_anchors(before)), list(curve_by_anchors(after))

    def identify(edges, anchors):
        matches = [(index, edge) for index, edge, ends in edges if all(_close_points(p, q) for p, q in zip(ends, anchors))]
        if len(matches) != 1:
            raise BoundaryError("A split STEP segment cannot be identified uniquely from its two retained anchors.")
        return matches[0]

    matches, max_drift, max_residual = set(), 0., 0.
    for proof in proofs:
        intervals = [segment["parameterRange"] for segment in proof["segments"]]
        if (not intervals or (intervals[0][0], intervals[-1][1]) != proof["source3dBounds"] or
                any(a >= b for a, b in intervals) or any(left[1] != right[0] for left, right in zip(intervals, intervals[1:]))):
            raise BoundaryError("A split STEP receipt does not cover the original edge in a continuous parameter order.")
        realized_faces = None
        for points in proof["segments"]:
            before_index, before_edge = identify(expected, points["anchorsMm"])
            index, after_edge = identify(actual, points["anchorsMm"])
            incident = set(after_incident[index])
            if (index in matches or len(incident) != 2 or (realized_faces is not None and realized_faces != incident) or
                    set(before_incident[before_index]) != set(proof["incidentFaceIndices"])):
                raise BoundaryError("A split STEP segment lost its distinct shared topology.")
            realized_faces = incident
            matches.add(index)
            a, first, last = edge_range(before_edge)
            b, new_first, new_last = edge_range(after_edge)
            scale = max(1., abs(first), abs(last))
            if max(abs(first - new_first), abs(last - new_last)) > TOLERANCE_ROUNDOFF_MM * scale:
                raise BoundaryError("Default STEP readback changed the ordered parameter coverage of a split segment.")
            drift = _match_trace(a, b, BRep_Tool.Curve_s(before_edge, first, last),
                                 BRep_Tool.Curve_s(after_edge, new_first, new_last), first, last)
            budget = BRep_Tool.Tolerance_s(after_edge)
            residual = max(deviation(b, trim.pcurve, trim.adaptor) for trim in (
                Trim.from_face(i, after_edge, after_faces[i - 1]) for i in after_incident[index]))
            if (not isfinite(drift) or drift > TRACE_ROUNDOFF_MM or residual > min(budget, proof["maxResidualMm"]) or
                    budget > points["edgeToleranceMm"] + TOLERANCE_ROUNDOFF_MM or any(
                        BRep_Tool.Tolerance_s(v) > limit + TOLERANCE_ROUNDOFF_MM
                        for v, limit in zip(_anchors(after_edge), points["vertexTolerancesMm"]))):
                raise BoundaryError("Default STEP readback changed a split segment or exceeded an individual tolerance budget.")
            max_drift, max_residual = max(drift, max_drift), max(residual, max_residual)
    return {"sharedSegments": len(matches), "addedVertices": sum(len(p["segments"]) - 1 for p in proofs),
            "maxTraceDriftMm": max_drift, "maxDeviationMm": max_residual}
