"""Rebuild one scoped common trim on the original finite spline and cone."""

from bisect import bisect_left
from dataclasses import dataclass
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.ElSLib import ElSLib
from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cone
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate, GeomAPI_ProjectPointOnCurve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FORWARD
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.collections import HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from assembly_step import subshapes
from cad_reconstruction import same_support, topology_copy
from reconstruction_analytic_boundary import Analytic
from reconstruction_curves import (
    BoundaryError, Trim, align_periodic, closest_uv, deviation, deviation_witness, edge_range, interpolate, interval_samples,
)
from reconstruction_paired_trims import same_source_support_chart


@dataclass(frozen=True)
class SharedConicGuide:
    curve: object
    trims: tuple
    bounds: tuple
    supports: tuple
    residuals_mm: tuple
    station_count: int


class _FiniteGraph:
    def __init__(self, spline, cone, bounds):
        self.spline, self.cone = spline, cone
        self.implicit = Analytic.for_trim(cone)
        self.bounds = bounds
        self.ends = [spline.pcurve.Value(t).Coord() for t in bounds]
        spans = spline.surface.Bounds()
        self.fixed = max(range(2), key=lambda i: abs(self.ends[1][i] - self.ends[0][i]) / (spans[2*i+1] - spans[2*i]))
        self.variable = 1 - self.fixed
        self.variable_bounds = spans[2*self.variable:2*self.variable+2]
        change = self.ends[1][self.fixed] - self.ends[0][self.fixed]
        samples = [spline.pcurve.Value(t).Coord()[self.fixed] for t in interval_samples(*bounds, 129)]
        if not change or not all((b - a)*change > 0 for a, b in zip(samples, samples[1:])):
            raise BoundaryError("The approved conic trim has no strictly ordered finite spline chart.")

    def _native_seed(self, fixed):
        lo, hi = self.bounds
        increasing = self.ends[0][self.fixed] < self.ends[1][self.fixed]
        for _ in range(52):
            mid = (lo + hi) / 2
            uv = self.spline.pcurve.Value(mid).Coord()
            if abs(uv[self.fixed] - fixed) < 1e-13:
                return mid, uv[self.variable]
            if (uv[self.fixed] < fixed) == increasing:
                lo = mid
            else:
                hi = mid
        raise BoundaryError("A conic shared-trim station has no matched original spline parameter.")

    def _point(self, fixed, variable):
        uv = (fixed, variable) if self.fixed == 0 else (variable, fixed)
        point = self.spline.adaptor.Value(*uv)
        return self.implicit.signed(point), point, uv

    def solve(self, parameter):
        start, end = (row[self.fixed] for row in self.ends)
        fraction = (parameter - self.bounds[0]) / (self.bounds[1] - self.bounds[0])
        fixed = start + (end - start) * fraction
        old_t, seed = self._native_seed(fixed) if fraction not in (0., 1.) else (
            self.bounds[int(fraction)], self.ends[int(fraction)][self.variable])
        error, point, uv = self._point(fixed, seed)
        if abs(error) > 1e-12:
            value, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
            self.spline.adaptor.D1(*uv, value, du, dv)
            sensitivity = self.implicit.normal_at(value).Dot((du, dv)[self.variable])
            if abs(sensitivity) < 1e-10:
                raise BoundaryError("The source cone and spline are tangent in the chosen finite graph.")
            low, high = self.variable_bounds
            radius = max(4*abs(error/sensitivity), 1e-10)
            bracket = max(low, seed - radius), min(high, seed + radius)
            tests = [(t, self._point(fixed, t)[0]) for t in interval_samples(*bracket, 9)]
            intervals = [(a, b) for a, b in zip(tests, tests[1:]) if (a[1] < 0) != (b[1] < 0)]
            if len(intervals) != 1:
                raise BoundaryError("The local original spline span does not select one signed conic root.")
            (left, start_error), (right, _) = intervals[0]
            for _ in range(60):
                mid = (left + right) / 2
                error, point, uv = self._point(fixed, mid)
                if abs(error) <= 1e-12:
                    break
                if (error < 0) == (start_error < 0):
                    left = mid
                else:
                    right = mid
            else:
                raise BoundaryError("The finite conic shared trim did not converge on the original support.")
        cone_uv = gp_Pnt2d(*ElSLib.Parameters_s(self.cone.adaptor.Cone(), point))
        cone_uv = align_periodic(self.cone.pcurve.Value(old_t), cone_uv, self.cone.adaptor)
        return point, cone_uv, gp_Pnt2d(*uv)


def trace_shared_conic_guide(edge, cone_face, spline_face, fit_mm=4e-8):
    """Regenerate the exact guide and its two trims within the original bounded chart."""
    if (not math.isfinite(fit_mm) or not 0 < fit_mm < min(1e-7, BRep_Tool.Tolerance_s(edge)) or
            BRep_Tool.Degenerated_s(edge) or any(BRep_Tool.IsClosed_s(edge, f) for f in (cone_face, spline_face))):
        raise BoundaryError("A shared conic guide requires a finite, non-seam source trim and a tighter fit.")
    cone, spline = (Trim.from_face(i, edge, face) for i, face in enumerate((cone_face, spline_face)))
    if cone.adaptor.GetType() != GeomAbs_Cone or spline.adaptor.GetType() != GeomAbs_BSplineSurface:
        raise BoundaryError("The approved shared trim must join an analytic cone and a finite spline.")
    _, first, last = edge_range(edge)
    graph = _FiniteGraph(spline, cone, (first, last))
    low, high = (row[graph.fixed] for row in graph.ends)
    lookup, count = ((spline.surface.UKnot, spline.surface.NbUKnots()) if graph.fixed == 0 else
                     (spline.surface.VKnot, spline.surface.NbVKnots()))
    knots = [first + (last - first)*(lookup(i) - low)/(high - low) for i in range(1, count + 1)
             if min(low, high) < lookup(i) < max(low, high)]
    parameters = set((*interval_samples(first, last, 257), *knots))
    cache = {}
    for _ in range(36):
        times = [first]
        for t in sorted(parameters):
            if min(t - times[-1], last - t) > (last - first)*1e-12:
                times.append(t)
        times.append(last)
        if len(times) > 4096:
            raise BoundaryError("The finite conic graph exceeds its native recovery station limit.")
        for t in times:
            if t not in cache:
                cache[t] = graph.solve(t)
        xyz, *native_uv = zip(*(cache[t] for t in times))
        curve = interpolate(times, xyz, HArray1_gp_Pnt, GeomAPI_Interpolate)
        trims = tuple(interpolate(times, uv, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate) for uv in native_uv)
        if curve is None or any(trim is None for trim in trims):
            raise BoundaryError("The finite conic root stations cannot form two bounded native trims.")
        guide = GeomAdaptor_Curve(curve, first, last)
        errors = [deviation_witness(guide, Geom2dAdaptor_Curve(pc, first, last), surface.adaptor)
                  for pc, surface in zip(trims, (cone, spline), strict=True)]
        if all(error < fit_mm for error, _ in errors):
            return SharedConicGuide(curve, trims, (first, last), (cone_face, spline_face),
                                   tuple(error for error, _ in errors), len(times))
        before = len(parameters)
        for error, t in errors:
            if error < fit_mm or t is None:
                continue
            i = bisect_left(times, t)
            local = times[max(0, i - 6):i + 6]
            parameters.add(t)
            parameters.update((a+b)/2 for a, b in zip(local, local[1:]))
        if len(parameters) == before:
            break
    raise BoundaryError("The finite cone/spline intersection does not fit both original trimmed supports.")


def _closest_parameter(point, curve, limits, *, unique=False):
    first, last = limits
    projection = GeomAPI_ProjectPointOnCurve(point, curve, first, last)
    options = [(point.Distance(curve.Value(t)), t) for t in limits]
    options.extend((projection.Distance(i), projection.Parameter(i)) for i in range(1, projection.NbPoints() + 1))
    distance, parameter = min(options)
    if unique and any(other - distance <= 1e-10 and curve.Value(t).Distance(curve.Value(parameter)) > 1e-9
                      for other, t in options):
        raise BoundaryError("An immutable source vertex has ambiguous finite common-guide correspondence.")
    return distance, parameter


def _displacement(first, first_range, second, second_range):
    return max(_closest_parameter(first.Value(t), second, second_range)[0] for t in interval_samples(*first_range, 193))


def _plan_edge(old, supports, guide):
    if not all(same_source_support_chart(a, b) for a, b in zip(guide.supports, supports, strict=True)):
        raise BoundaryError("The receiving paired trim does not share the two original mathematical supports.")
    adaptor, first, last = edge_range(old)
    vertices = (TopExp.FirstVertex_s(old), TopExp.LastVertex_s(old))
    anchors = [BRep_Tool.Pnt_s(v) for v in vertices]
    found = [_closest_parameter(point, guide.curve, guide.bounds, unique=True) for point in anchors]
    for vertex, (distance, _) in zip(vertices, found, strict=True):
        if distance > BRep_Tool.Tolerance_s(vertex):
            raise BoundaryError("The common conic guide cannot reach an original anchor within its source limit.")
    ranges = tuple(t for _, t in found)
    if not ranges[0] < ranges[1]:
        raise BoundaryError("The paired source edge has no unique directionally ordered finite conic interval.")
    before = BRep_Tool.Curve_s(old, first, last)
    initial_surface_errors = []
    for i, face in enumerate(supports):
        trim = Trim.from_face(i, old, face)
        initial_surface_errors.append(max(
            trim.adaptor.Value(*closest_uv(trim, adaptor.Value(t), t, BRep_Tool.Tolerance_s(old)).Coord()).Distance(adaptor.Value(t))
            for t in interval_samples(first, last, 129)))
    new_measurements = [deviation(GeomAdaptor_Curve(guide.curve, *ranges),
                                  Geom2dAdaptor_Curve(pc, *ranges), BRepAdaptor_Surface(face, False))
                        for pc, face in zip(guide.trims, supports, strict=True)]
    if max(new_measurements) >= min(BRep_Tool.Tolerance_s(old), 1e-7):
        raise BoundaryError("A received edge cannot represent both original supports at its stored tolerance.")
    return ranges, {"sourceRange": [first, last], "commonFiniteRange": ranges, "sourceGuideToSupportMm": initial_surface_errors,
                    "candidateGuideToSupportMm": new_measurements,
                    "sourceToCandidateTrimMm": _displacement(before, (first, last), guide.curve, ranges),
                    "candidateToSourceTrimMm": _displacement(guide.curve, ranges, before, (first, last)),
                    "anchorErrorsMm": [d for d, _ in found], "anchorTolerancesMm": [BRep_Tool.Tolerance_s(v) for v in vertices],
                    "anchorCoordinatesMm": [x.Coord() for x in anchors], "storedEdgeToleranceMm": BRep_Tool.Tolerance_s(old)}


def rebind_conic_trims(source, edits, allowed_edge_indices):
    """Attach proved common guides only to explicitly approved original coedges."""
    candidate, ((faces, copies), (edges, copied_edges), (vertices, copied_vertices)) = topology_copy(source)
    builder = BRep_Builder()
    proofs, used = [], set()
    for index, face_ids, guide in edits:
        if (type(index) is not int or index in used or index not in allowed_edge_indices or
                not 1 <= index <= len(edges) or not all(type(i) is int and 1 <= i <= len(faces) for i in face_ids)):
            raise BoundaryError("The conic shared trim leaves its approved frozen coedge scope.")
        used.add(index)
        old = TopoDS.Edge(edges[index - 1].Oriented(TopAbs_FORWARD))
        current = TopoDS.Edge(copied_edges[index - 1].Oriented(TopAbs_FORWARD))
        original_faces = tuple(faces[i - 1] for i in face_ids)
        actual_faces = {i for i, face in enumerate(faces, 1) if any(old.IsSame(e) for e in subshapes(face, TopAbs_EDGE))}
        if len(face_ids) != 2 or set(face_ids) != actual_faces:
            raise BoundaryError("The exact original conic edge incidence does not match its approved pair.")
        ranges, evidence = _plan_edge(old, original_faces, guide)
        builder.UpdateEdge(current, guide.curve, TopLoc_Location(), 0.)
        builder.Range(current, *ranges, True)
        for i, trim in zip(face_ids, guide.trims, strict=True):
            builder.UpdateEdge(current, trim, copies[i - 1], 0.)
            builder.Range(current, copies[i - 1], *ranges)
        for vertex, parameter in zip((TopExp.FirstVertex_s(current), TopExp.LastVertex_s(current)), ranges, strict=True):
            builder.UpdateVertex(vertex, parameter, current, 0.)
        proofs.append({"edgeIndex": index, "incidentFaceIndices": face_ids, **evidence})
    if not proofs or not all(same_support(a, b) for a, b in zip(faces, copies, strict=True)):
        raise BoundaryError("The paired conic edit did not preserve every original support.")
    for before, after in ((faces, copies), (edges, copied_edges), (vertices, copied_vertices)):
        if any(BRep_Tool.Tolerance_s(a) != BRep_Tool.Tolerance_s(b) for a, b in zip(before, after, strict=True)):
            raise BoundaryError("The paired conic edit changed an original nominal entity tolerance.")
    if any(BRep_Tool.Pnt_s(a).Coord() != BRep_Tool.Pnt_s(b).Coord() for a, b in zip(vertices, copied_vertices, strict=True)):
        raise BoundaryError("The paired conic edit moved an immutable source vertex.")
    return candidate, proofs
