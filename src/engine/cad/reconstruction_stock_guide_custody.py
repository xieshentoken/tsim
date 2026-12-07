"""Correct measured peak deviations on the shared guide without moving its physical trims."""

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.Geom import Geom_BSplineCurve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Vec

from assembly_step import subshapes
from cad_reconstruction import topology_copy
from cad_validity import analyzer, curve_deviation, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim, curve_samples, deviation_witness, edge_range
from reconstruction_surfaces import basis, knots


def _anchor_ids(edge, index):
    return {index.FindIndex(vertex) for vertex in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))}


def _guide_fit(edge, trims, tolerance, displacement):
    original, first, last = edge_range(edge)
    shape = BRep_Tool.Curve_s(edge, first, last)
    if not isinstance(shape, Geom_BSplineCurve) or shape.IsPeriodic():
        raise BoundaryError("Peak correction requires a nonperiodic native B-spline edge.")
    source = [curve_deviation(edge, trim.face) for trim in trims]
    if any(row is None for row in source):
        raise BoundaryError("The original native trim peak could not be measured.")
    active = max(range(len(trims)), key=lambda i: source[i]["maxDeviationMm"])
    peak = source[active]["parameter"]
    if not first < peak < last:
        raise BoundaryError("The independently measured mismatch is at an original anchored endpoint.")
    half_window = min(peak - first, last - peak) * .5
    active_trim = trims[active]
    target = active_trim.adaptor.Value(*active_trim.pcurve.Value(peak).Coord())
    direction = gp_Vec(original.Value(peak), target)
    if direction.Magnitude() <= displacement:
        raise BoundaryError("The source deviation has no meaningful bounded physical correction.")
    direction.Normalize()

    replacement = shape.Copy()
    degree = replacement.Degree()
    for t in (peak - half_window, peak - half_window / 2, peak,
              peak + half_window / 2, peak + half_window):
        replacement.InsertKnot(t, max(1, degree - 1), 1e-12)
    sequence = knots(replacement.NbKnots(), replacement.Knot, replacement.Multiplicity)
    support = [(pole, coefficient) for pole, coefficient in basis(sequence, degree, peak)
               if sequence[pole - 1] >= peak - half_window - 1e-12
               and sequence[pole + degree] <= peak + half_window + 1e-12]
    if sum(weight for _, weight in support) < .9:
        raise BoundaryError("The original basis cannot keep this peak correction local.")
    for pole, _ in support:
        point = replacement.Pole(pole).Translated(direction.Multiplied(displacement))
        replacement.SetPole(pole, point)
    fitted = GeomAdaptor_Curve(replacement, first, last)
    residuals = [deviation_witness(fitted, trim.pcurve, trim.adaptor)[0] for trim in trims]
    if max(residuals) >= min(tolerance, source[active]["maxDeviationMm"]):
        raise BoundaryError("The physical correction did not reduce the maximum source trim mismatch.")
    samples = curve_samples((shape, replacement), first, last, 129)
    measured = max(original.Value(t).Distance(fitted.Value(t)) for t in samples)
    if (measured > displacement * 1.01
            or max(original.Value(t).Distance(fitted.Value(t)) for t in (first, last)) > 1e-9):
        raise BoundaryError("The guide correction changed an original anchor or exceeded its physical footprint.")
    return replacement, {"sourceNativeToleranceMm": tolerance, "sourcePeakMm": source[active]["maxDeviationMm"],
        "nativeResidualsMm": residuals, "sampledGuideDisplacementMm": measured,
        "changedGuideParameterRange": (peak - half_window, peak + half_window),
        "originalPcurveAndSupportGeometryRetained": True}


def correct_stock_guide_custody(source, increases, excluded):
    """Repair individually observed sub-budget guide growth without changing source tolerances."""
    shape, _ = topology_copy(source)
    edges, faces, vertices = [indexed(shape, kind) for kind in (TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX)]
    locks = {vertices.FindIndex(v) for i in excluded for v in subshapes(faces.FindKey(i), TopAbs_VERTEX)}
    changed, proof, rejected = set(), [], []
    builder = BRep_Builder()
    for row in increases:
        if row["kind"] != "edge":
            continue
        i = row["index"]
        before, after = row["stagedToleranceMm"], row["receiverToleranceMm"]
        displacement = min(1e-7, .005 * before)
        if not 0 < after - before < displacement:
            continue
        edge = TopoDS.Edge(edges.FindKey(i).Oriented(TopAbs_FORWARD))
        incident = [j for j in range(1, faces.Extent() + 1)
                    if any(edge.IsSame(other) for other in subshapes(faces.FindKey(j), TopAbs_EDGE))]
        if len(incident) != 2 or excluded.intersection(incident):
            continue
        anchors = _anchor_ids(edge, vertices)
        if len(anchors) != 2 or anchors.intersection(locks | {0}):
            continue
        trims = [Trim.from_face(j, edge, TopoDS.Face(faces.FindKey(j))) for j in incident]
        if (not BRep_Tool.SameParameter_s(edge) or not BRep_Tool.SameRange_s(edge)
                or any(BRep_Tool.IsClosed_s(edge, trim.face) for trim in trims)):
            continue
        try:
            curve, evidence = _guide_fit(edge, trims, before, displacement)
        except NATIVE_ERRORS as error:
            rejected.append({"edgeIndex": i, "reason": str(error) or type(error).__name__})
            continue
        first, last = BRep_Tool.Range_s(edge)
        builder.UpdateEdge(edge, curve, TopLoc_Location(), 0.)
        builder.Range(edge, first, last, True)
        if BRep_Tool.Tolerance_s(edge) != before:
            raise BoundaryError("The old native edge budget changed during physical fitting.")
        proof.append({"edgeIndex": i, "incidentFaceIndices": incident, **evidence})
        changed.update(incident)
        locks.update(anchors)
    if not proof or not all(analyzer(shape, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("No bounded set of peak corrections retained an exact native shell.")
    return shape, {"method": "stock-native-guide-custody",
        "faceIndexMap": {i: i for i in range(1, faces.Extent() + 1)},
        "edgeIndexMap": {i: i for i in range(1, edges.Extent() + 1)},
        "vertexIndexMap": {i: i for i in range(1, vertices.Extent() + 1)},
        "affectedFaceIndicesBefore": sorted(changed), "nativeGuideEvidence": proof, "skipped": rejected,
        "regeneratedEdgeIndices": [row["edgeIndex"] for row in proof]}
