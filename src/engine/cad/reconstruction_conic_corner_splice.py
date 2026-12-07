"""Reshape only the incident trim prefixes of one approved support junction."""
from math import isfinite

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.Geom import Geom_BSplineCurve
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate, GeomAPI_ProjectPointOnCurve, GeomAPI_ProjectPointOnSurf
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.Precision import Precision
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double, Array1_int, Array1_gp_Pnt, Array1_gp_Pnt2d, HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from assembly_step import subshapes
from cad_reconstruction import same_support, topology_copy
from cad_validity import analyzer
from reconstruction_curves import BoundaryError, Trim, deviation, edge_range, interpolate, interval_samples
from reconstruction_paired_trims import same_source_support_chart
from reconstruction_transverse import solve_transverse_station


TRACE_MM = 1e-9
COORDINATE_MM = 2e-12


def _array(kind, values):
    array = kind(1, len(values))
    for i, item in enumerate(values, 1):
        array.SetValue(i, item)
    return array


def _join_original_tail(prefix, source, join, end, is_uv=False):
    if not isinstance(source, Geom2d_BSplineCurve if is_uv else Geom_BSplineCurve) or source.IsPeriodic() or source.IsRational():
        raise BoundaryError("A bounded corner splice requires an open polynomial native guide and trim.")
    tail = source.Copy()
    tail.Segment(join, end, 1e-14)
    degree = max(prefix.Degree(), tail.Degree())
    prefix.IncreaseDegree(degree)
    tail.IncreaseDegree(degree)
    if prefix.EndPoint().Distance(tail.StartPoint()) > COORDINATE_MM:
        raise BoundaryError("The approved corner has no continuous physical attachment to its original trim.")
    knots = [prefix.Knot(i) for i in range(1, prefix.NbKnots()+1)] + [tail.Knot(i) for i in range(2, tail.NbKnots()+1)]
    mults = [prefix.Multiplicity(i) for i in range(1, prefix.NbKnots())] + [degree] + [
        tail.Multiplicity(i) for i in range(2, tail.NbKnots()+1)]
    poles = [prefix.Pole(i) for i in range(1, prefix.NbPoles()+1)] + [tail.Pole(i) for i in range(2, tail.NbPoles()+1)]
    curve, pole_type = (Geom2d_BSplineCurve, Array1_gp_Pnt2d) if is_uv else (Geom_BSplineCurve, Array1_gp_Pnt)
    return curve(_array(pole_type, poles), _array(Array1_double, knots), _array(Array1_int, mults), degree)


def _nearest(curve, point, lo, hi):
    projection = GeomAPI_ProjectPointOnCurve(point, curve, lo, hi)
    options = [(point.Distance(curve.Value(t)), t) for t in (lo, hi)]
    options.extend((projection.Distance(i), projection.Parameter(i)) for i in range(1, projection.NbPoints()+1))
    error, parameter = min(options)
    matched = curve.Value(parameter)
    if any(delta - error <= COORDINATE_MM and curve.Value(t).Distance(matched) > TRACE_MM
           for delta, t in options):
        raise BoundaryError("The approved corner does not resolve to one finite trim branch.")
    return error, parameter


def _incident_station(trims, position, tangent, radius):
    guesses = [GeomAPI_ProjectPointOnSurf(position, trim.surface) for trim in trims]
    if not all(project.IsDone() and project.NbPoints() for project in guesses):
        raise BoundaryError("An incident trim has no finite support solution at its approved corner.")
    uv = tuple(n for project in guesses for n in project.LowerDistanceParameters())
    parameters, point, _, _, _ = solve_transverse_station(trims, uv, position, tangent, radius)
    return point, (parameters[:2], parameters[2:])


def _mix(a, b, weight):
    return tuple(x + weight * (y - x) for x, y in zip(a, b, strict=True))


def _fit_prefix(edge, trims, authorized, original_anchor, target, maximum, master):
    _, old_start, end = edge_range(edge)
    lo, join = authorized
    original = BRep_Tool.Curve_s(edge, old_start, end)
    curves = [BRep_Tool.CurveOnSurface_s(edge, trim.face, old_start, end) for trim in trims]
    if not isinstance(original, Geom_BSplineCurve) or any(not isinstance(c, Geom2d_BSplineCurve) for c in curves):
        raise BoundaryError("The selected bounded corner needs native B-spline guides and coedges.")
    old_limit = BRep_Tool.Tolerance_s(edge)
    error, start = _nearest(original, target, max(lo, original.FirstParameter()), join)
    if (not start < join < end or not lo <= old_start < join or error > min(maximum, 4*old_limit)
            or original.Value(join).Distance(original_anchor) > maximum):
        raise BoundaryError("The shared corner leaves the approved original incident curve extent.")
    at_join = original.Value(join)
    join_radii = [trim.adaptor.Value(*curve.Value(join).Coord()).Distance(at_join) for curve, trim in zip(curves, trims)]
    if max(join_radii) > old_limit:
        raise BoundaryError("The original far attachment already exceeds its native boundary tolerance.")

    # Use the actual transverse intersection through the corner. Approach the
    # original guides smoothly only inside the authorized interval.
    inner_fraction = .95 if max(join_radii) <= Precision.Confusion_s()/2 else .4
    core_end = start + inner_fraction*(join - start)
    parameters = sorted({*interval_samples(start, core_end, 97), *interval_samples(core_end, join, 65)})
    positions, coordinates, master_stations = [], [[], []], []
    maximum_motion = 0.
    for t in parameters:
        previous, tangent = gp_Pnt(), gp_Vec()
        original.D1(t, previous, tangent)
        at_root = t == start
        if master is None:
            point, uv = _incident_station(trims, target if at_root else previous, tangent.Normalized(), 4*old_limit)
        else:
            guide, root = master
            if at_root:
                station = root.parameter
            else:
                _, station = _nearest(guide.curve, previous, *guide.bounds)
            master_stations.append(station)
            point = guide.curve.Value(station)
            uv = tuple(curve.Value(station).Coord() for curve in guide.trims)
        if at_root and point.Distance(target) > TRACE_MM:
            raise BoundaryError("An actual common trim cannot reach the approved three-support corner.")
        s = max(0., (t - core_end)/(join - core_end))
        weight = s**3*(10. + s*(-15. + 6.*s))
        point = target if at_root else gp_Pnt(*_mix(point.Coord(), previous.Coord(), weight))
        if point.Distance(original_anchor) > maximum + TRACE_MM:
            raise BoundaryError("A newly fitted incident trim leaves the bounded physical corner.")
        maximum_motion = max(maximum_motion, previous.Distance(point))
        positions.append(point)
        for track, xy, old in zip(coordinates, uv, curves, strict=True):
            original_uv = old.Value(max(t, old_start)).Coord()
            track.append(gp_Pnt2d(*_mix(xy, original_uv, weight)))
    if master_stations:
        direction = master_stations[-1] - master_stations[0]
        if not direction or any((b-a)*direction <= 0. for a, b in zip(master_stations, master_stations[1:])):
            raise BoundaryError("The bounded corner would reverse or repeat a retained guide station.")
    fitted_positions = interpolate(parameters, positions, HArray1_gp_Pnt, GeomAPI_Interpolate)
    fitted_trims = [interpolate(parameters, track, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate) for track in coordinates]
    if fitted_positions is None or any(curve is None for curve in fitted_trims):
        raise BoundaryError("The bounded corner trim cannot form three linked native representations.")
    if any(fitted_positions.Pole(i).Distance(original_anchor) > maximum + TRACE_MM
           for i in range(1, fitted_positions.NbPoles()+1)):
        raise BoundaryError("The fitted trim has a 3D control span outside the approved physical corner.")
    replacement = _join_original_tail(fitted_positions, original, join, end)
    rim = [_join_original_tail(new, old, join, end, is_uv=True) for new, old in zip(fitted_trims, curves)]
    guide_prefix = GeomAdaptor_Curve(replacement, start, join)
    measured = [deviation(guide_prefix, Geom2dAdaptor_Curve(curve, start, join), trim.adaptor)
                for curve, trim in zip(rim, trims)]
    if max(measured) > old_limit:
        raise BoundaryError("The localized junction exceeds an original incident edge tolerance.")
    drift, trim_drift = 0., 0.
    for t in interval_samples(join, end, 257):
        drift = max(drift, replacement.Value(t).Distance(original.Value(t)))
        for a, b, trim in zip(rim, curves, trims, strict=True):
            trim_drift = max(trim_drift, trim.adaptor.Value(*a.Value(t).Coord()).Distance(trim.adaptor.Value(*b.Value(t).Coord())))
    if max(drift, trim_drift) > TRACE_MM or not all(isfinite(x) for x in measured):
        raise BoundaryError("The localized corner would change an original boundary outside the approved interval.")
    return replacement, rim, (start, end), {
        "originalRange": [old_start, end],
        "newRange": [start, end],
        "certifiedStationAndJoinRange": [start, core_end, join],
        "maxLocalGuideToIncidentSupportMm": measured,
        "maxLocalGuideDisplacementMm": maximum_motion,
        "maxFarGuideDriftMm": drift,
        "maxFarTrimImageDriftMm": trim_drift,
        "originalEdgeToleranceMm": old_limit,
    }


def reshape_shared_conic_corner(source, scope, guide, root):
    """Return a private candidate or reject any out-of-scope native change.

    A fresh default STEP receiver and all publication checks remain required.
    """
    corner = scope["movingCorner"]
    candidate, ((source_faces, faces), (source_edges, edges), (old_vertices, vertices)) = topology_copy(source)
    vertex_index = corner["vertexIndex"]
    vertex = TopoDS.Vertex(vertices[vertex_index-1])
    original_vertex = old_vertices[vertex_index-1]
    original_point = BRep_Tool.Pnt_s(original_vertex)
    requested = {row["edgeIndex"] for row in corner["incidentEdges"]}
    actual = {i for i, candidate_edge in enumerate(source_edges, 1)
              if any(v.IsSame(original_vertex) for v in subshapes(candidate_edge, TopAbs_VERTEX))}
    if actual != requested or root.position.Distance(gp_Pnt(*corner["approvedPointMm"])) > TRACE_MM:
        raise BoundaryError("The approved three-boundary junction does not match the frozen native occurrence.")
    maximum = max(
        BRep_Tool.Curve_s(e, *BRep_Tool.Range_s(e)).Value(row["cornerInterval"][1]).Distance(original_point)
        for row in corner["incidentEdges"] for e in (TopoDS.Edge(source_edges[row["edgeIndex"]-1]),))
    if maximum <= 0. or root.position.Distance(original_point) > maximum:
        raise BoundaryError("The fitted shared junction lies outside the original incident rejoin stations.")
    builder = BRep_Builder()
    builder.UpdateVertex(vertex, root.position, BRep_Tool.Tolerance_s(vertex))
    proofs = []
    for row in corner["incidentEdges"]:
        index, ids = row["edgeIndex"], row["faceIndices"]
        old = TopoDS.Edge(source_edges[index-1].Oriented(TopAbs_FORWARD))
        current = TopoDS.Edge(edges[index-1].Oriented(TopAbs_FORWARD))
        if not TopExp.FirstVertex_s(old).IsSame(original_vertex):
            raise BoundaryError("The scoped original trim does not start at the moving native corner.")
        incident = {i for i, face in enumerate(source_faces, 1)
                    if any(item.IsSame(old) for item in subshapes(face, TopAbs_EDGE))}
        if incident != set(ids):
            raise BoundaryError("The approved corner does not list every incident original support.")
        trims = [Trim.from_face(i, old, source_faces[i-1]) for i in ids]
        master = (guide, root) if index == corner["masterEdgeIndex"] else None
        if master and not all(same_source_support_chart(a.face, b) for a, b in zip(trims, guide.supports, strict=True)):
            raise BoundaryError("The receiving conic corner does not share the approved master support charts.")
        curve, pcurves, bounds, proof = _fit_prefix(old, trims, row["cornerInterval"], original_point,
                                                   root.position, maximum, master)
        builder.UpdateEdge(current, curve, TopLoc_Location(), 0.)
        builder.Range(current, *bounds, True)
        for i, trim in zip(ids, pcurves, strict=True):
            builder.UpdateEdge(current, trim, faces[i-1], 0.)
            builder.Range(current, faces[i-1], *bounds)
        for v, t in zip((TopExp.FirstVertex_s(current), TopExp.LastVertex_s(current)), bounds, strict=True):
            builder.UpdateVertex(v, t, current, 0.)
        builder.SameRange(current, True)
        builder.SameParameter(current, True)
        proofs.append({"edgeIndex": index, "incidentFaceIndices": ids, **proof})

    if not all(same_support(a, b) for a, b in zip(source_faces, faces, strict=True)):
        raise BoundaryError("The localized junction changed an original support.")
    for group in ((source_faces, faces), (source_edges, edges), (old_vertices, vertices)):
        if any(BRep_Tool.Tolerance_s(a) != BRep_Tool.Tolerance_s(b) for a, b in zip(*group, strict=True)):
            raise BoundaryError("The localized junction changed an original nominal entity tolerance.")
    if any(BRep_Tool.Pnt_s(a).Coord() != BRep_Tool.Pnt_s(b).Coord()
           for i, (a, b) in enumerate(zip(old_vertices, vertices, strict=True), 1) if i != vertex_index):
        raise BoundaryError("The localized junction changed an unapproved original vertex.")
    for i, (old, new) in enumerate(zip(source_edges, edges, strict=True), 1):
        if i in requested:
            continue
        state = BRep_Tool.Range_s(old)
        old_loc, new_loc = TopLoc_Location(), TopLoc_Location()
        if (state != BRep_Tool.Range_s(new) or BRep_Tool.Curve_s(old, old_loc, *state) is not
                BRep_Tool.Curve_s(new, new_loc, *state) or not old_loc.IsEqual(new_loc)):
            raise BoundaryError("The localized junction changed another original 3D guide.")
    if not analyzer(candidate, False).IsValid():
        raise BoundaryError("The scoped corner did not leave a closed ordinary-valid native solid.")
    return candidate, {
        **root.evidence,
        "modifiedEdgeIndices": sorted(requested),
        "movedVertexIndex": vertex_index,
        "unchangedOriginalVertexCount": len(vertices)-1,
        "preservedOriginalSupports": True,
        "preservedOutsideCorner": True,
        "nativeExact": analyzer(candidate, True).IsValid(),
        "incidentTrims": proofs,
    }
