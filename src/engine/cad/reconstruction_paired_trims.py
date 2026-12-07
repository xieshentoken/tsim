"""Measure and rebind trims on approved, physically coincident native supports."""

import math

from OCP.BOPAlgo import BOPAlgo_CUT
from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane
from OCP.Precision import Precision
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS

from assembly_repair import valid
from assembly_step import AREA_MM2, subshapes, surface_area
from cad_reconstruction import available
from cad_validity import analyzer, indexed
from pcurve_repair import same_support, verify_untouched_geometry
from reconstruction_curves import NATIVE_ERRORS, Trim, deviation, edge_range, fit_trim
from reconstruction_rays import RAY_ROUNDOFF_MM


def _indices(values, limit):
    return (isinstance(values, list) and 1 <= len(values) <= limit and
            all(type(i) is int and i > 0 for i in values) and len(set(values)) == len(values))


def validate_paired_trims(request, body_indices, selected):
    if (request.keys() != {"bodyIndices", "facePairs"} or not set(body_indices) <= set(selected) or
            not isinstance(request["facePairs"], list) or not 1 <= len(request["facePairs"]) <= 16):
        raise ValueError("Paired trim repair requires two selected occurrences and explicit frozen face and edge IDs.")
    lookup = [set(), set()]
    for item in request["facePairs"]:
        if (not isinstance(item, dict) or item.keys() != {"faceIndices", "edgeIndices"} or
                not isinstance(item["faceIndices"], list) or len(item["faceIndices"]) != 2 or
                not all(type(i) is int and i > 0 for i in item["faceIndices"]) or
                not isinstance(item["edgeIndices"], list) or len(item["edgeIndices"]) != 2 or
                not all(_indices(row, 128) for row in item["edgeIndices"])):
            raise ValueError("Each paired trim requires one frozen face and its bounded coedges per occurrence.")
        for i, face in enumerate(item["faceIndices"]):
            if face in lookup[i]:
                raise ValueError("A paired trim request repeats one frozen support face.")
            lookup[i].add(face)


def _bspline_equal(a, b):
    signature = lambda s: (s.UDegree(), s.VDegree(), s.IsUPeriodic(), s.IsVPeriodic(),
                           [(s.UKnot(i), s.UMultiplicity(i)) for i in range(1, s.NbUKnots() + 1)],
                           [(s.VKnot(i), s.VMultiplicity(i)) for i in range(1, s.NbVKnots() + 1)])
    if signature(a) != signature(b) or (a.NbUPoles(), a.NbVPoles()) != (b.NbUPoles(), b.NbVPoles()):
        return False
    weight_scale = a.Weight(1, 1) / b.Weight(1, 1)
    return all(a.Pole(i, j).Distance(b.Pole(i, j)) <= RAY_ROUNDOFF_MM and
               abs(a.Weight(i, j) / b.Weight(i, j) - weight_scale) <= 1e-12
               for i in range(1, a.NbUPoles() + 1) for j in range(1, a.NbVPoles() + 1))


def same_source_support_chart(a, b):
    sa, sb = (BRepAdaptor_Surface(shape, False) for shape in (a, b))
    kind = sa.GetType()
    if kind != sb.GetType():
        return False
    if kind == GeomAbs_BSplineSurface:
        return _bspline_equal(sa.BSpline(), sb.BSpline())
    if kind in (GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone):
        points = ((0., 0.), (.81, -.66), (1.41, .67), (2.13, -.4), (3.37, .51))
        return all(sa.Value(u, v).Distance(sb.Value(u, v)) <= RAY_ROUNDOFF_MM for u, v in points)
    return False


def measure_paired_scope(source, request, boolean):
    """Bind exact native support and trim ancestry when loaded from approved STEP."""
    ids = request["bodyIndices"]
    maps = {i: (indexed(source[i], TopAbs_FACE), indexed(source[i], TopAbs_EDGE)) for i in ids}
    scope = {i: set() for i in ids}
    receipts = []
    for row in request["facePairs"]:
        matched = []
        for index, face_index, boundary in zip(ids, row["faceIndices"], row["edgeIndices"], strict=True):
            faces, edges = maps[index]
            if not 1 <= face_index <= faces.Extent():
                raise ValueError("A paired trim names an unknown frozen source support.")
            face = TopoDS.Face(faces.FindKey(face_index))
            actual = {edges.FindIndex(e) for e in subshapes(face, TopAbs_EDGE)}
            if actual != set(boundary):
                raise ValueError("A paired trim no longer matches its frozen perimeter edges.")
            scope[index].update(actual)
            matched.append(face)
        first, second = matched
        if first.Orientation() == second.Orientation() or not same_source_support_chart(first, second):
            raise ValueError("The paired trims do not share the same opposed, native physical support.")
        small, big = sorted(matched, key=surface_area)
        extra = boolean(BOPAlgo_CUT, small, big, "Source paired trim containment")
        if surface_area(extra) > AREA_MM2:
            raise ValueError("Original paired trim is not contained on the other native support.")
        area = surface_area(small)
        if not math.isfinite(area) or area <= 0:
            raise ValueError("Original paired trim has no positive physical contact area.")
        receipts.append({"faceIndices": row["faceIndices"], "contactAreaMm2": area})
    return scope, receipts


def _private_trim_projection(source, edges):
    faces = indexed(source, TopAbs_FACE)
    original_edges = indexed(source, TopAbs_EDGE)
    copy = BRepBuilderAPI_Copy(source, False, False)
    builder = BRep_Builder()
    changes, unresolved = [], []
    for i in sorted(edges):
        edge = TopoDS.Edge(original_edges.FindKey(i).Oriented(TopAbs_FORWARD))
        if BRep_Tool.Degenerated_s(edge):
            continue
        incident = [(j, TopoDS.Face(faces.FindKey(j))) for j in range(1, faces.Extent() + 1)
                    if any(edge.IsSame(e) for e in subshapes(faces.FindKey(j), TopAbs_EDGE))]
        if not 1 <= len(incident) <= 2:
            raise ValueError("The approved source trim is not a manifold occurrence edge.")
        if len(incident) == 2 and same_support(incident[0][1], incident[1][1]):
            raise ValueError("The approved source edge uses one stored trim across incident faces.")
        for face_index, face in incident:
            try:
                trim = Trim.from_face(face_index, edge, face)
                if not available(edge, trim):
                    continue
                adaptor, low, high = edge_range(edge)
                tolerance = BRep_Tool.Tolerance_s(edge)
                fit = min(tolerance, Precision.Confusion_s())
                prior = deviation(adaptor, trim.pcurve, trim.adaptor)
                result = fit_trim(BRep_Tool.Curve_s(edge, low, high), adaptor, trim, low, high, fit)
                if result is None:
                    raise ValueError(f"the preserved 3D guide cannot be projected within {fit} mm")
                if result.curve is not None:
                    replacement = TopoDS.Edge(copy.ModifiedShape(edge))
                    new_face = TopoDS.Face(copy.ModifiedShape(face))
                    builder.UpdateEdge(replacement, result.curve, new_face, 0.)
                    builder.Range(replacement, new_face, low, high)
                    changes.append({"faceIndex": face_index, "edgeIndex": i, "sourceResidualMm": prior,
                                    "candidateResidualMm": result.distance, "method": result.method,
                                    "toleranceMm": tolerance})
            except NATIVE_ERRORS as error:
                unresolved.append({"faceIndex": face_index, "edgeIndex": i, "reason": str(error)})
    verify_untouched_geometry(source, copy)
    output = copy.Shape()
    ordinary, exact = valid(output)
    if not ordinary or not exact:
        check = analyzer(output, True)
        failed = [j for j, face in enumerate(subshapes(output, TopAbs_FACE), 1) if not check.IsValid(face)]
    else:
        failed = []
    return output, {"standard": ordinary, "exact": exact, "boundEdgeIndices": sorted(edges),
                    "trimUpdates": changes, "failedFaceIndices": failed, "unresolvedGuides": unresolved}


def rebind_paired_trims(source, request, boolean):
    """Attempt only pcurves attached to the same immutable, approved 3D edges."""
    scoped, source_receipt = measure_paired_scope(source, request, boolean)
    private, readings = {}, []
    for index, edge_scope in scoped.items():
        output, evidence = _private_trim_projection(source[index], edge_scope)
        private[index] = output
        readings.append({"bodyIndex": index, **evidence})
    if any(not body["exact"] or not body["standard"] or not body["trimUpdates"] for body in readings):
        error = ValueError("Approved pcurve rebinding does not yield two changed exact-valid scopes.")
        error.geometry_details = {"sourcePairedTrims": source_receipt, "pairedTrimRebinding": readings}
        raise error
    _, final = measure_paired_scope(private, request, boolean)
    if any(abs(a["contactAreaMm2"] - b["contactAreaMm2"]) > AREA_MM2 for a, b in zip(source_receipt, final, strict=True)):
        raise ValueError("Approved pcurve rebinding changed a physical source contact area.")
    return private, {"sourcePairedTrims": source_receipt, "pairedTrimRebinding": readings, "nativePairedTrims": final}
