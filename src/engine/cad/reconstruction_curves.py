"""Construct common 3D boundaries and matching trims against native supports."""
from bisect import bisect_left
from dataclasses import dataclass
import math

from OCP.Adaptor3d import Adaptor3d_CurveOnSurface
from OCP.Approx import Approx_Curve3d, Approx_SameParameter
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.Geom import Geom_BSplineCurve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomAbs import GeomAbs_BSplineCurve, GeomAbs_C1
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate, GeomAPI_ProjectPointOnCurve
from OCP.GeomLib import GeomLib_CheckCurveOnSurface
from OCP.GeomProjLib import GeomProjLib
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.Standard import Standard_Failure
from OCP.TopExp import TopExp
from OCP.collections import HArray1_double, HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec, gp_Vec2d

from reconstruction_spline import blended_lift

NATIVE_ERRORS = (RuntimeError, ValueError, TypeError, Standard_Failure)
_ROUNDOFF_MM = 1e-12
_SAMPLE_COUNTS = (17, 33, 65, 129, 257)


class BoundaryError(ValueError):
    """A local native edge or trim cannot be reconstructed safely."""


@dataclass(frozen=True)
class Trim:
    face_index: int
    face: object
    adaptor: object
    surface: object
    pcurve: object
    projector: object
    protected: bool
    fit_tolerance_mm: float | None = None

    @classmethod
    def from_face(cls, face_index, edge, face, protected=False, fit_tolerance_mm=None):
        surface = BRep_Tool.Surface_s(face)
        return cls(face_index, face, BRepAdaptor_Surface(face, False), surface,
                   BRepAdaptor_Curve2d(edge, face), ShapeAnalysis_Surface(surface), protected, fit_tolerance_mm)

    def fit_limit(self, edge):
        return BRep_Tool.Tolerance_s(edge) if self.fit_tolerance_mm is None else self.fit_tolerance_mm


@dataclass(frozen=True)
class TrimResult:
    curve: object
    distance: float
    method: str


@dataclass(frozen=True)
class CommonBoundary:
    curve: object
    trims: tuple
    sampled_displacement: float
    sampled_trace_displacement: float | None
    method: str


def interval_samples(first, last, count):
    return [first + (last - first) * i / (count - 1) for i in range(count - 1)] + [last]


def interpolate(parameters, points, array_type, interpolation):
    count = len(parameters)
    native_points, native_parameters = array_type(1, count), HArray1_double(1, count)
    for i, (parameter, point) in enumerate(zip(parameters, points), 1):
        native_points.SetValue(i, point)
        native_parameters.SetValue(i, parameter)
    build = interpolation(native_points, native_parameters, False, 1e-13)
    build.Perform()
    return build.Curve() if build.IsDone() else None


def edge_range(edge):
    adaptor = BRepAdaptor_Curve(edge)
    first, last = adaptor.FirstParameter(), adaptor.LastParameter()
    if not adaptor.Is3DCurve() or not (math.isfinite(first) and math.isfinite(last) and first < last):
        raise BoundaryError("Expected a finite 3D edge with an ordered parameter range.")
    return adaptor, first, last


def align_periodic(reference, uv, surface):
    u, v = uv.Coord()
    if surface.IsUPeriodic():
        period = surface.UPeriod()
        u += period * round((reference.X() - u) / period)
    if surface.IsVPeriodic():
        period = surface.VPeriod()
        v += period * round((reference.Y() - v) / period)
    return gp_Pnt2d(u, v)


def deviation_witness(curve, pcurve, support):
    check = GeomLib_CheckCurveOnSurface(curve)
    try:
        check.Perform(Adaptor3d_CurveOnSurface(pcurve, support))
    except NATIVE_ERRORS:
        return math.inf, None
    if not check.IsDone() or check.ErrorStatus() != 0:
        return math.inf, None
    measured = check.MaxDistance()
    if not math.isfinite(measured) or measured < 0:
        return math.inf, None
    parameter = check.MaxParameter()
    if not curve.FirstParameter() <= parameter <= curve.LastParameter():
        return math.inf, None
    witness = support.Value(*pcurve.Value(parameter).Coord()).Distance(curve.Value(parameter))
    if not math.isclose(measured, witness, abs_tol=_ROUNDOFF_MM, rel_tol=1e-6):
        return math.inf, None
    # The exact optimizer and the standard native 23-point test can pick
    # different local extrema. Both must remain below the original limit.
    for t in interval_samples(curve.FirstParameter(), curve.LastParameter(), 23):
        sampled = support.Value(*pcurve.Value(t).Coord()).Distance(curve.Value(t))
        if sampled > measured:
            measured, parameter = sampled, t
    return measured, parameter


def deviation(curve, pcurve, support):
    return deviation_witness(curve, pcurve, support)[0]


def closest_uv(trim, point, parameter, tolerance):
    prior = trim.pcurve.Value(parameter)
    uv = trim.projector.NextValueOfUV(prior, point, max(_ROUNDOFF_MM, tolerance / 100), tolerance)
    return align_periodic(prior, uv, trim.adaptor)


def refined_projection_parameters(curve, trim, first, last):
    parameters = set(curve_samples((curve,), first, last, 65))
    if trim.pcurve.GetType() == GeomAbs_BSplineCurve:
        native = trim.pcurve.BSpline()
        parameters.update(native.Knot(i) for i in range(1, native.NbKnots() + 1)
                          if first < native.Knot(i) < last)
    ordered = sorted(parameters)
    # Use the native knot intervals to retain sharp local changes in speed.
    parameters.update((a + b) / 2 for a, b in zip(ordered, ordered[1:]))
    return sorted(parameters)


def refined_trim(curve, adaptor, trim, first, last, tolerance, projection):
    parameters = refined_projection_parameters(curve, trim, first, last)
    minimum_step = max(abs(first), abs(last), last - first) * 2e-12
    for _ in range(8):
        separated = [first]
        for value in parameters[1:-1]:
            if value - separated[-1] > minimum_step and last - value > minimum_step:
                separated.append(value)
        separated.append(last)
        if len(separated) > 1536:
            return None
        points = [projection(t) for t in separated]
        if any(point is None for point in points):
            return None
        fitted = interpolate(separated, points, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
        if fitted is None:
            return None
        distance, witness = deviation_witness(adaptor, Geom2dAdaptor_Curve(fitted, first, last), trim.adaptor)
        if distance < tolerance:
            return TrimResult(fitted, distance, "knot-refined-surface-projection")
        if witness is None:
            return None
        pos = bisect_left(separated, witness)
        left = separated[max(pos - 1, 0)]
        right = separated[min(pos, len(separated) - 1)]
        parameters = sorted({*separated, witness, (left + witness) / 2, (witness + right) / 2})
        if parameters == separated:
            return None
    return None


def fit_trim(curve, adaptor, trim, first, last, tolerance):
    def accept(candidate, method):
        if candidate is None:
            return None
        measured = deviation(adaptor, Geom2dAdaptor_Curve(candidate, first, last), trim.adaptor)
        return TrimResult(candidate, measured, method) if measured < tolerance else None

    if (trim.pcurve.FirstParameter(), trim.pcurve.LastParameter()) == (first, last):
        measured = deviation(adaptor, trim.pcurve, trim.adaptor)
        if measured < tolerance:
            return TrimResult(None, measured, "preserved")
    if trim.protected:
        return None
    try:
        aligned = Approx_SameParameter(adaptor, trim.pcurve, trim.adaptor, tolerance / 50)
        if aligned.IsDone():
            corrected = accept(aligned.Curve2d(), "original-trace-reparameterized")
            if corrected:
                return corrected
    except NATIVE_ERRORS:
        pass
    try:
        projected = GeomProjLib.Curve2d_s(curve, first, last, trim.surface, tolerance / 40)
        if projected is not None:
            start = projected.Value(first)
            aligned = align_periodic(trim.pcurve.Value(first), start, trim.adaptor)
            projected.Translate(gp_Vec2d(start, aligned))
            corrected = accept(projected, "native-surface-projection")
            if corrected:
                return corrected
    except NATIVE_ERRORS:
        pass
    uv_by_parameter = {}

    def project(parameter):
        if parameter not in uv_by_parameter:
            point = adaptor.Value(parameter)
            uv = closest_uv(trim, point, parameter, tolerance)
            uv_by_parameter[parameter] = uv if trim.adaptor.Value(*uv.Coord()).Distance(point) < tolerance else None
        return uv_by_parameter[parameter]

    for count in _SAMPLE_COUNTS:
        parameters = interval_samples(first, last, count)
        points = [project(t) for t in parameters]
        if any(point is None for point in points):
            return None
        try:
            fitted = interpolate(parameters, points, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
            corrected = accept(fitted, "seeded-surface-projection")
        except NATIVE_ERRORS:
            continue
        if corrected:
            return corrected
    return refined_trim(curve, adaptor, trim, first, last, tolerance, project)


def endpoint_deviation(edge, curve, first, last):
    errors = []
    for vertex, parameter in ((TopExp.FirstVertex_s(edge), first), (TopExp.LastVertex_s(edge), last)):
        if vertex.IsNull():
            raise BoundaryError("A reconstructed edge needs both original vertices.")
        error = BRep_Tool.Pnt_s(vertex).Distance(curve.Value(parameter))
        if error > BRep_Tool.Tolerance_s(vertex) + _ROUNDOFF_MM:
            raise BoundaryError("A reconstructed edge exceeds its original vertex tolerance.")
        errors.append(error)
    return max(errors)


def lifted_curve(trim, first, last, tolerance):
    adaptor = Adaptor3d_CurveOnSurface(trim.pcurve.Trim(first, last, _ROUNDOFF_MM), trim.adaptor)
    fit = Approx_Curve3d(adaptor, tolerance / 40, GeomAbs_C1, 96, 10)
    if fit.IsDone() and fit.MaxError() < tolerance / 20:
        return fit.Curve()
    return None


def support_normal(trim, uv, point):
    location, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    trim.adaptor.D1(*uv.Coord(), location, du, dv)
    normal = du.Crossed(dv)
    if normal.SquareMagnitude() <= 1e-28:
        raise BoundaryError("The edge meets a singular support parameter.")
    normal.Normalize()
    return normal, normal.Dot(gp_Vec(point, location))


def common_point(trims, reference, parameter, tolerance, search_radius=None):
    """Newton correction normal to two supports, seeded by the source trims."""
    point = reference
    radius = 4 * tolerance if search_radius is None else search_radius
    for _ in range(6):
        uv_a, uv_b = (closest_uv(trim, point, parameter, tolerance) for trim in trims)
        n_a, res_a = support_normal(trims[0], uv_a, point)
        n_b, res_b = support_normal(trims[1], uv_b, point)
        if max(abs(res_a), abs(res_b)) <= tolerance / 12:
            return point
        coupling = n_a.Dot(n_b)
        determinant = 1 - coupling * coupling
        if determinant > 1e-8:
            move = n_a.Multiplied((res_a - res_b * coupling) / determinant)
            move.Add(n_b.Multiplied((res_b - res_a * coupling) / determinant))
        else:
            # Coincident or tangent supports have only one well-conditioned normal.
            # The two resulting trims still have to pass independent exact checks.
            move = n_a.Multiplied(res_a / 2)
            move.Add(n_b.Multiplied(res_b / 2))
        if move.Magnitude() > radius or not math.isfinite(move.Magnitude()):
            return None
        point = point.Translated(move)
    return point


def common_tolerance_point(trims, reference, parameter, tolerance, search_radius=None):
    """Find a nearby point inside both original support error bands."""
    point = reference
    radius = 4 * tolerance if search_radius is None else search_radius
    for _ in range(24):
        constraints = []
        for trim in trims:
            uv = closest_uv(trim, point, parameter, tolerance)
            on_surface = trim.adaptor.Value(*uv.Coord())
            constraints.append((point.Distance(on_surface), on_surface))
        distance, nearest = max(constraints, key=lambda item: item[0])
        if distance <= 0.65 * tolerance:
            return point
        correction = gp_Vec(point, nearest).Multiplied(1. - 0.52 * tolerance / distance)
        point = point.Translated(correction)
        if point.Distance(reference) > radius:
            return None
    return None


def curve_samples(curves, first, last, count):
    parameters = set(interval_samples(first, last, count))
    for curve in curves:
        if isinstance(curve, Geom_BSplineCurve):
            parameters.update(curve.Knot(i) for i in range(1, curve.NbKnots() + 1) if first < curve.Knot(i) < last)
    return sorted(parameters)


def trace_displacement(original, candidate, first, last):
    """Measure both directions when change of parameter masks geometric proximity."""
    maximum = 0.
    parameters = curve_samples((original, candidate), first, last, 65)
    for source, target in ((original, candidate), (candidate, original)):
        endpoints = (target.Value(first), target.Value(last))
        for t in parameters:
            point = source.Value(t)
            projection = GeomAPI_ProjectPointOnCurve(point, target, first, last)
            distance = min(point.Distance(end) for end in endpoints)
            if projection.NbPoints():
                distance = min(distance, projection.LowerDistance())
            maximum = max(maximum, distance)
    return maximum


def common_edge(edge, adaptor, first, last, trims, tolerance):
    if len(trims) != 2:
        raise BoundaryError("A changed common edge needs exactly two incident faces.")
    original = BRep_Tool.Curve_s(edge, first, last)
    # A tighter design fit does not redefine the source correspondence envelope.
    search_radius = 4 * BRep_Tool.Tolerance_s(edge)

    def accept(curve, method):
        if curve is None:
            return None
        try:
            endpoint_deviation(edge, curve, first, last)
            candidate = GeomAdaptor_Curve(curve, first, last)
            displacement = max(adaptor.Value(t).Distance(candidate.Value(t))
                               for t in curve_samples((original, curve), first, last, 129))
            # Keep the candidate in the source edge's neighbourhood.  A remote
            # intersection branch can satisfy both surface equations.
            if not math.isfinite(displacement):
                return None
            geometric = trace_displacement(original, curve, first, last) if displacement > search_radius else None
            if geometric is not None and geometric > search_radius:
                return None
            results = tuple(fit_trim(curve, candidate, trim, first, last, tolerance) for trim in trims)
            if all(results):
                return CommonBoundary(curve, results, displacement, geometric, method)
        except NATIVE_ERRORS:
            return None
        return None

    # A protected face supplies the 3D boundary; its pcurve trace is retained.
    for trim in sorted(trims, key=lambda item: not item.protected):
        try:
            boundary = accept(lifted_curve(trim, first, last, tolerance), "lifted-native-trim")
            if boundary:
                return boundary
        except NATIVE_ERRORS:
            continue
    if any(trim.protected for trim in trims):
        return None

    endpoints = (adaptor.Value(first), adaptor.Value(last))
    vertices = (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))
    vertex_points = (tuple(BRep_Tool.Pnt_s(vertex) for vertex in vertices)
                     if all(not vertex.IsNull() for vertex in vertices) else endpoints)
    for point_solver, method in ((common_point, "incident-support-intersection"),
                                 (common_tolerance_point, "incident-support-tolerance-intersection")):
        for count in _SAMPLE_COUNTS[:-1]:
            parameters = interval_samples(first, last, count)
            points = []
            for t in parameters[1:-1]:
                point = point_solver(trims, adaptor.Value(t), t, tolerance, search_radius)
                if point is None:
                    break
                points.append(point)
            else:
                corrected_endpoints = tuple(point_solver(trims, point, t, tolerance, search_radius)
                                            for point, t in zip(endpoints, (first, last)))
                for start, finish in (endpoints, vertex_points, corrected_endpoints):
                    if start is None or finish is None:
                        continue
                    boundary = accept(interpolate(parameters, [start, *points, finish],
                                                  HArray1_gp_Pnt, GeomAPI_Interpolate), method)
                    if boundary:
                        return boundary
    try:
        return accept(blended_lift(trims, first, last, tolerance), "blended-incident-native-trims")
    except NATIVE_ERRORS:
        return None
