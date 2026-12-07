"""Synchronize physical stations of a retained 3D curve and both source pcurves."""

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.Geom import Geom_BSplineCurve
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_Line, Geom2d_TrimmedCurve
from OCP.Geom2dAPI import Geom2dAPI_ProjectPointOnCurve
from OCP.Geom2dConvert import Geom2dConvert
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double

from assembly_step import subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, edge_range, interval_samples
from reconstruction_stock_inspection import face_correspondence


def _synchronize(curve, first, last, station, relocate):
    spline = curve.Copy()
    spline.Segment(first, last, 1e-12)
    neighbors = [spline.Knot(i) for i in range(1, spline.NbKnots() + 1)
                 if abs(spline.Knot(i) - station) < 1e-12]
    if any(abs(knot - station) > 1e-14 for knot in neighbors):
        raise BoundaryError("A nearby native knot prevents exact shared station subdivision.")
    if isinstance(spline, Geom_BSplineCurve):
        spline.InsertKnot(station, spline.Degree(), 1e-12, False)
    else:
        spline.InsertKnot(station, spline.Degree(), 1e-12)
    knots = Array1_double(1, spline.NbKnots())
    for i in range(1, spline.NbKnots() + 1):
        knots.SetValue(i, relocate(spline.Knot(i)))
    spline.SetKnots(knots)
    return spline


def _coedge_stations(edge, pair):
    _, first, last = edge_range(edge)
    guide = BRep_Tool.Curve_s(edge, first, last)
    trims = [BRep_Tool.CurveOnSurface_s(edge, face, first, last) for face in pair]
    if (not isinstance(guide, Geom_BSplineCurve)
            or any(not isinstance(trim, (Geom2d_BSplineCurve, Geom2d_Line)) for trim in trims)):
        raise BoundaryError("Shared station synchronization needs a bounded spline guide and spline or linear coedges.")
    bounded_trims = [
        Geom2dConvert.CurveToBSplineCurve_s(Geom2d_TrimmedCurve(trim, first, last))
        if isinstance(trim, Geom2d_Line) else trim for trim in trims
    ]
    curves = (guide, *bounded_trims)
    if any(curve.IsPeriodic() or curve.FirstParameter() > first or curve.LastParameter() < last for curve in curves):
        raise BoundaryError("An original curve does not have a bounded open shared spline range.")
    inspections = [curve_deviation(edge, face) for face in pair]
    if any(witness is None for witness in inspections):
        raise BoundaryError("An original coedge has no physical station witness.")
    witness = max(inspections, key=lambda row: row["maxDeviationMm"])
    station = witness["parameter"]
    if not 0.04 < (station - first) / (last - first) < 0.96:
        raise BoundaryError("The measured source station leaves no stable interior parameter intervals.")
    middle = (first + last) / 2

    def relocate(parameter):
        if parameter <= station:
            return first + (parameter - first) * (middle - first) / (station - first)
        return middle + (parameter - station) * (last - middle) / (last - station)

    rebuilt = [_synchronize(curve, first, last, station, relocate) for curve in curves]
    stations = set(interval_samples(first, last, 193))
    for curve in curves:
        for i in range(1, curve.NbKnots()):
            lo, hi = max(first, curve.Knot(i)), min(last, curve.Knot(i + 1))
            if lo <= hi:
                stations.update((lo, (lo + hi) / 2, hi))
    supports = [BRep_Tool.Surface_s(face) for face in pair]
    drift = max(
        max(guide.Value(t).Distance(rebuilt[0].Value(relocate(t))) for t in stations),
        max(support.Value(*trim.Value(t).Coord()).Distance(support.Value(*updated.Value(relocate(t)).Coord()))
            for trim, updated, support in zip(trims, rebuilt[1:], supports) for t in stations),
    )
    if drift > 1e-9:
        raise BoundaryError("The source guide or either physical trim moved during station synchronization.")
    return rebuilt, (first, last), {
        "sourceSharedStation": station, "newSharedStation": middle,
        "sourceResidualAtStationMm": witness["maxDeviationMm"], "measuredPhysicalDriftMm": drift,
        "originalTrimsAndSupportsRetained": True,
    }


def synchronize_native_curve_stations(source, rows, excluded, *, keep_protected_geometry=False):
    """Synchronize disjoint retained native coedges without changing their world traces."""
    shape, _ = topology_copy(source)
    edges, faces, vertices = (indexed(shape, kind) for kind in (TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX))
    immutable = set() if keep_protected_geometry else excluded
    fixed_vertices = {vertices.FindIndex(v) for i in immutable for v in subshapes(faces.FindKey(i), TopAbs_VERTEX)}
    affected, rebuilt, skipped = set(), [], []
    builder = BRep_Builder()
    for row in rows:
        i, incident = row["edgeIndex"], row["incidentFaceIndices"]
        if len(incident) != 2 or (immutable | affected).intersection(incident):
            continue
        edge = TopoDS.Edge(edges.FindKey(i).Oriented(TopAbs_FORWARD))
        if BRep_Tool.Degenerated_s(edge) or not BRep_Tool.SameParameter_s(edge) or not BRep_Tool.SameRange_s(edge):
            continue
        anchors = {vertices.FindIndex(v) for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))}
        if len(anchors) != 2 or anchors.intersection(fixed_vertices | {0}):
            continue
        pair = [TopoDS.Face(faces.FindKey(j)) for j in incident]
        if any(BRep_Tool.IsClosed_s(edge, face) for face in pair):
            continue
        try:
            (guide, *trims), (first, last), proof = _coedge_stations(edge, pair)
        except NATIVE_ERRORS as error:
            skipped.append({"edgeIndex": i, "reason": str(error) or type(error).__name__})
            continue
        tolerance = BRep_Tool.Tolerance_s(edge)
        builder.UpdateEdge(edge, guide, TopLoc_Location(), 0.)
        builder.Range(edge, first, last, True)
        for face, trim in zip(pair, trims):
            builder.UpdateEdge(edge, trim, face, 0.)
            builder.Range(edge, face, first, last)
        if BRep_Tool.Tolerance_s(edge) != tolerance:
            raise BoundaryError("The shared station synchronization changed the original native edge budget.")
        affected.update(incident)
        fixed_vertices.update(anchors)
        rebuilt.append({"edgeIndex": i, "incidentFaceIndices": incident, **proof})
    if not rebuilt or not all(analyzer(shape, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("No synchronized source stations retained a native ordinary- and exact-valid solid.")
    return shape, {"method": "stock-shared-curve-stations", "affectedFaceIndicesBefore": sorted(affected),
        "faceIndexMap": {i: i for i in range(1, faces.Extent() + 1)},
        "edgeIndexMap": {i: i for i in range(1, edges.Extent() + 1)},
        "vertexIndexMap": {i: i for i in range(1, vertices.Extent() + 1)},
        "protectedRepresentationFaceIndices": sorted(affected.intersection(excluded)),
        "nativeProof": rebuilt, "skipped": skipped, "regeneratedEdgeIndices": [row["edgeIndex"] for row in rebuilt]}


def _lifted_trim(edge, face):
    first, last = BRep_Tool.Range_s(edge, face)
    pcurve = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
    if pcurve is None or not first < last:
        raise BoundaryError("A matched STEP coedge lost its physical trim domain.")
    return pcurve, BRep_Tool.Surface_s(face), first, last


def retained_trim_targets(receipt):
    """Return native coedges whose physical geometry is retained by the edit."""
    if receipt.get("method") == "stock-shared-curve-stations":
        return receipt["nativeProof"]
    if receipt.get("retainedGuideEvidence"):
        return receipt["retainedGuideEvidence"]
    face_map = receipt["faceIndexMap"]
    return [
        {"edgeIndex": edge, "incidentFaceIndices": [face_map[i] for i in row["incidentFaceIndices"]]}
        for row in receipt.get("partitions", ()) for edge in row["subcurveEdgeIndices"]
    ]


def _lifted_run_displacement(source, target, reverse):
    old, before, first, last = source
    new, after, lower, upper = target
    stations = set(interval_samples(first, last, 129))
    if isinstance(old, Geom2d_BSplineCurve):
        cuts = [first, *(old.Knot(i) for i in range(1, old.NbKnots() + 1) if first < old.Knot(i) < last), last]
        for lo, hi in zip(cuts, cuts[1:]):
            stations.update((lo, (lo + hi) / 2, hi))
    maximum = 0.
    for t in stations:
        fraction = (t - first) / (last - first)
        guess = lower + (1. - fraction if reverse else fraction) * (upper - lower)
        uv = old.Value(t)
        point = before.Value(*uv.Coord())
        distance = point.Distance(after.Value(*new.Value(guess).Coord()))
        if distance > 1e-9:
            # The reader may normalize the interval without moving the trim.
            # Stay on its corresponding local branch and measure in world space.
            width = (upper - lower) * .025
            a, b = max(lower, guess - width), min(upper, guess + width)
            projection = Geom2dAPI_ProjectPointOnCurve(uv, new, a, b)
            points = [new.Value(a), new.Value(b)]
            if projection.NbPoints():
                points.append(projection.NearestPoint())
            distance = min(distance, *(point.Distance(after.Value(*candidate.Coord())) for candidate in points))
        maximum = max(maximum, distance)
    return maximum


def verify_stock_trim_images(candidate, snapshot, retained, *, face_match=None):
    """Verify both retained physical coedge images against independently imported STEP."""
    if snapshot.edge_map is None:
        raise BoundaryError("The default STEP receiver did not preserve the synchronized edge correspondence.")
    imported = snapshot.shape
    native_faces, fresh_faces = (subshapes(shape, TopAbs_FACE) for shape in (candidate, imported))
    native_edges, fresh_edges = (indexed(shape, TopAbs_EDGE) for shape in (candidate, imported))
    if face_match is None:
        face_match = face_correspondence(native_faces, fresh_faces, native_edges, fresh_edges, snapshot.edge_map)
    receiver_faces = {a: b for b, a in face_match.items()}
    receiver_edges = {a: b for b, a in snapshot.edge_map.items()}
    measurements, rejected = [], []
    for row in retained:
        i = row["edgeIndex"]
        j = receiver_edges[i]
        native, fresh = (TopoDS.Edge(edges.FindKey(k).Oriented(TopAbs_FORWARD))
                         for edges, k in ((native_edges, i), (fresh_edges, j)))
        a, b = (BRep_Tool.Pnt_s(TopExp.FirstVertex_s(edge)) for edge in (native, fresh))
        reverse = a.Distance(b) > 1e-9
        displacements = []
        for face_index in row["incidentFaceIndices"]:
            match = receiver_faces[face_index]
            before = _lifted_trim(native, TopoDS.Face(native_faces[face_index - 1]))
            after = _lifted_trim(fresh, TopoDS.Face(fresh_faces[match - 1]))
            displacements.append(max(_lifted_run_displacement(before, after, reverse),
                                     _lifted_run_displacement(after, before, reverse)))
        measurements.append({"edgeIndex": i, "receiverEdgeIndex": j, "liftedTrimDriftMm": displacements})
        if max(displacements) > 1e-9:
            rejected.append(i)
    return measurements, rejected
