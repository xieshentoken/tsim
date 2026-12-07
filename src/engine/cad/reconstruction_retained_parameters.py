"""Synchronize a shared edge's original trim images by exact parameter subdivision."""

from dataclasses import dataclass, replace

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.BRepTools import BRepTools_ReShape
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS, TopoDS_Vertex
from OCP.collections import Array1_double

from assembly_step import subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer, indexed
from reconstruction_curves import (
    BoundaryError, NATIVE_ERRORS, Trim, curve_samples, deviation, edge_range, interval_samples,
    lifted_curve,
)
from reconstruction_reference_strip import make_strip_wire
from reconstruction_spline import blended_lift


@dataclass(frozen=True)
class _Interval:
    first: float
    last: float
    other_range: tuple
    guide: object
    pcurves: tuple
    residuals: tuple
    image_drift: float
    guide_displacement: float


def _affine_segment(curve, low, high, first, last):
    result = curve.Copy()
    result.Segment(low, high, 1e-12)
    count = result.NbKnots()
    knots = Array1_double(1, count)
    knots.SetValue(1, first)
    for i in range(2, count):
        knots.SetValue(i, first + (result.Knot(i) - low) * (last - first) / (high - low))
    knots.SetValue(count, last)
    result.SetKnots(knots)
    return result


def _pair_station(first_trim, rail, first, last):
    stations = {first: first, last: last}

    def at(parameter):
        if parameter not in stations:
            world = first_trim.adaptor.Value(*first_trim.pcurve.Value(parameter).Coord())
            projected = GeomAPI_ProjectPointOnCurve(world, rail, first, last)
            choices = [first, last]
            if projected.NbPoints():
                choices.append(projected.LowerDistanceParameter())
            stations[parameter] = min(choices, key=lambda t: world.Distance(rail.Value(t)))
        return stations[parameter]

    return at


def _partition_intervals(edge, trims, target):
    source, first, last = edge_range(edge)
    original = BRep_Tool.Curve_s(edge, first, last)
    curves = tuple(BRep_Tool.CurveOnSurface_s(edge, item.face, first, last) for item in trims)
    if not all(isinstance(c, Geom2d_BSplineCurve) and not c.IsPeriodic() for c in curves):
        raise BoundaryError("A retained parameter split requires two finite nonperiodic spline trims.")
    if any(BRep_Tool.Range_s(edge, trim.face) != (first, last) for trim in trims):
        raise BoundaryError("The two physical trims do not have the source edge's full range.")
    lift = lifted_curve(trims[1], first, last, target)
    if (lift is None or deviation(GeomAdaptor_Curve(lift, first, last), trims[1].pcurve,
                                 trims[1].adaptor) >= target / 20):
        raise BoundaryError("The retained trim cannot be lifted accurately enough to pair physical stations.")
    paired = _pair_station(trims[0], lift, first, last)
    places = [paired(t) for t in interval_samples(first, last, 33)]
    if any(a >= b for a, b in zip(places, places[1:])):
        raise BoundaryError("The physical station pairing is not uniquely monotone.")

    intervals = []
    budget = BRep_Tool.Tolerance_s(edge)

    def subdivide(low, high, depth):
        a, b = paired(low), paired(high)
        if a >= b:
            raise BoundaryError("An interval lost its ordered physical trim span.")
        pcurves = (_affine_segment(curves[0], low, high, low, high),
                   _affine_segment(curves[1], a, b, low, high))
        local = [replace(trim, pcurve=Geom2dAdaptor_Curve(pcurve, low, high))
                 for trim, pcurve in zip(trims, pcurves)]
        guide = blended_lift(local, low, high, target * .8)
        if guide is None:
            raise BoundaryError("The unchanged trim images did not form a resolved common guide.")
        adaptor = GeomAdaptor_Curve(guide, low, high)
        residuals = tuple(deviation(adaptor, trim.pcurve, trim.adaptor) for trim in local)
        if max(residuals) >= target:
            if depth == 11 or len(intervals) >= 64:
                raise BoundaryError("The common physical trace exceeds the bounded subdivision.")
            middle = (low + high) / 2
            subdivide(low, middle, depth + 1)
            subdivide(middle, high, depth + 1)
            return
        stations = interval_samples(0., 1., 65)
        drift = 0.
        for trim, raw, fitted, l, h in zip(trims, curves, pcurves, (low, a), (high, b)):
            drift = max(drift, max(
                trim.adaptor.Value(*raw.Value(l + t * (h - l)).Coord()).Distance(
                    trim.adaptor.Value(*fitted.Value(low + t * (high - low)).Coord()))
                for t in stations
            ))
        guide_displacement = max(source.Value(t).Distance(guide.Value(t))
                                 for t in curve_samples((original, guide), low, high, 65))
        if drift > 1e-10 or guide_displacement > budget:
            raise BoundaryError("Parameter alignment moved a physical trim or exceeded the old guide corridor.")
        if len(intervals) == 64:
            raise BoundaryError("The common physical trace exceeds the bounded subdivision.")
        intervals.append(_Interval(low, high, (a, b), guide, pcurves, residuals, drift, guide_displacement))

    subdivide(first, last, 0)
    if len(intervals) < 2:
        raise BoundaryError("This boundary does not need multiple physical parameter intervals.")
    return intervals


def _build_edge_chain(edge, trims, intervals, builder):
    first, last = intervals[0].first, intervals[-1].last
    anchors = {first: TopExp.FirstVertex_s(edge), last: TopExp.LastVertex_s(edge)}
    for interval in intervals[:-1]:
        vertex = TopoDS_Vertex()
        builder.MakeVertex(vertex, interval.guide.Value(interval.last), 1e-7)
        anchors[interval.last] = vertex
    result = []
    for interval in intervals:
        low, high = interval.first, interval.last
        create = BRepBuilderAPI_MakeEdge(interval.guide, anchors[low], anchors[high], low, high)
        if not create.IsDone():
            raise BoundaryError("An unchanged trim interval could not retain its anchored 3D edge.")
        candidate = create.Edge()
        if BRep_Tool.Tolerance_s(candidate) > BRep_Tool.Tolerance_s(edge):
            raise BoundaryError("A child edge exceeded the original native edge tolerance.")
        for pcurve, trim in zip(interval.pcurves, trims):
            builder.UpdateEdge(candidate, pcurve, trim.face, 0.)
            builder.Range(candidate, trim.face, low, high)
        builder.SameRange(candidate, True)
        builder.SameParameter(candidate, True)
        result.append(candidate)
    return result


def align_retained_parameters(source, relations, protected=()):
    """Build an independent branch with disjoint spatially unchanged trim intervals.

    The caller must independently transfer and read the complete occurrence
    and verify every descendant before invoking the normal final CAD gates.
    """
    shape, maps = topology_copy(source)
    native_faces, native_edges, native_vertices = [mapping[1] for mapping in maps]
    edge_ids = indexed(shape, TopAbs_EDGE)
    vertex_ids = indexed(shape, TopAbs_VERTEX)
    rows = {row["edgeIndex"]: row for row in relations}
    incident = {i: [] for i in rows}
    for i, face in enumerate(native_faces, 1):
        for edge in subshapes(face, TopAbs_EDGE):
            index = edge_ids.FindIndex(edge)
            if index in incident:
                incident[index].append(i)

    protected = set(protected)
    occupied_faces = set(protected)
    occupied_anchors = {vertex_ids.FindIndex(vertex) for i in protected
                        for vertex in subshapes(native_faces[i - 1], TopAbs_VERTEX)}
    reshape, builder = BRepTools_ReShape(), BRep_Builder()
    edits, rejected = [], []
    for i, row in rows.items():
        attached = incident[i]
        if (len(attached) != 2 or occupied_faces.intersection(attached)
                or set(attached) != set(row["incidentFaceIndices"])
                or not 0 < row["receiverToleranceMm"] < row["maxReceiverResidualMm"]):
            continue
        edge = TopoDS.Edge(native_edges[i - 1].Oriented(TopAbs_FORWARD))
        budget = BRep_Tool.Tolerance_s(edge)
        if (budget != row["stagedToleranceMm"] or BRep_Tool.Degenerated_s(edge)
                or not BRep_Tool.SameRange_s(edge) or not BRep_Tool.SameParameter_s(edge)):
            continue
        anchors = {vertex_ids.FindIndex(vertex) for vertex in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))}
        if len(anchors) != 2 or anchors.intersection(occupied_anchors | {0}):
            continue
        try:
            trims = [Trim.from_face(index, edge, TopoDS.Face(native_faces[index - 1])) for index in attached]
            if any(BRep_Tool.IsClosed_s(edge, trim.face) for trim in trims):
                continue
            target = min(7.5e-8, budget, .75 * row["receiverToleranceMm"])
            intervals = _partition_intervals(edge, trims, target)
            chain = _build_edge_chain(edge, trims, intervals, builder)
        except NATIVE_ERRORS as error:
            rejected.append({"edgeIndex": i, "reason": str(error) or type(error).__name__})
            continue
        reshape.Replace(edge, make_strip_wire(builder, chain))
        edits.append((i, attached, chain, intervals))
        occupied_faces.update(attached)
        occupied_anchors.update(anchors)

    result = reshape.Apply(shape)
    if not edits or not all(analyzer(result, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("No parameter subdivision preserved the whole native solid.")
    successors = [indexed(result, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    correspondence = [
        {i: after.FindIndex(reshape.Apply(item)) for i, item in enumerate(original, 1)
         if after.Contains(reshape.Apply(item))}
        for after, original in zip(successors, (native_faces, native_edges, native_vertices))
    ]
    if (len(correspondence[0]) != len(native_faces) or len(correspondence[2]) != len(native_vertices)
            or len(correspondence[1]) != len(native_edges) - len(edits)):
        raise BoundaryError("The parameter subdivision lost an original supported face, edge, or world anchor.")
    for originals, after, matched, cast in zip(
            (maps[0][0], maps[1][0]), successors[:2], correspondence[:2], (TopoDS.Face, TopoDS.Edge)):
        if any(BRep_Tool.Tolerance_s(cast(originals[i - 1])) != BRep_Tool.Tolerance_s(cast(after.FindKey(j)))
               for i, j in matched.items()):
            raise BoundaryError("The parameter subdivision changed an original face or carried edge tolerance.")
    for i, item in enumerate(maps[2][0], 1):
        old, new = TopoDS.Vertex(item), TopoDS.Vertex(successors[2].FindKey(correspondence[2][i]))
        if (BRep_Tool.Pnt_s(old).Distance(BRep_Tool.Pnt_s(new)) != 0.
                or BRep_Tool.Tolerance_s(old) != BRep_Tool.Tolerance_s(new)):
            raise BoundaryError("The parameter subdivision modified an original world anchor or tolerance.")
    boundaries = []
    for i, incident_faces, chain, intervals in edits:
        boundaries.append({
            "sourceEdgeIndex": i, "incidentFaceIndices": incident_faces,
            "subcurveEdgeIndices": [successors[1].FindIndex(item) for item in chain],
            "originalTrimImagesRetained": True,
            "intervals": [{"firstTrimParameterRange": (item.first, item.last),
                           "secondTrimParameterRange": item.other_range, "residualsMm": item.residuals,
                           "maximumTrimImageDriftMm": item.image_drift,
                           "maximumGuideDisplacementMm": item.guide_displacement} for item in intervals],
        })
    return result, {
        "method": "stock-retained-parameter-alignment",
        **dict(zip(("faceIndexMap", "edgeIndexMap", "vertexIndexMap"), correspondence)),
        "affectedFaceIndicesBefore": sorted({j for _, ids, _, _ in edits for j in ids}),
        "partitions": boundaries,
        "regeneratedEdgeIndices": [i for row in boundaries for i in row["subcurveEdgeIndices"]],
        "skipped": rejected,
    }
