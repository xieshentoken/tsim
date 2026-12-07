"""Fit one true 3D section and both native trims against a machined cylinder."""
from dataclasses import dataclass
import math
from typing import TypedDict

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
from OCP.Bnd import Bnd_Box2d
from OCP.BndLib import BndLib_Add2dCurve
from OCP.ElSLib import ElSLib
from OCP.Geom import Geom_BSplineSurface
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate, GeomAPI_IntSS
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GeomAdaptor import GeomAdaptor_Curve, GeomAdaptor_Surface
from OCP.GeomProjLib import GeomProjLib
from OCP.Precision import Precision
from OCP.TopExp import TopExp
from OCP.collections import HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from reconstruction_curves import (
    BoundaryError, CommonBoundary, NATIVE_ERRORS, TrimResult, align_periodic,
    curve_samples, deviation, edge_range, endpoint_deviation, interpolate, interval_samples, trace_displacement,
)


@dataclass(frozen=True)
class CylinderSection:
    edge: object
    max_residual_mm: tuple[float, float]
    max_seed_correction_mm: float


class CylinderContinuationEvidence(TypedDict):
    method: str
    inputToleranceMm: float
    targetResidualMm: float
    stationCount: int
    checkSampleCount: int
    maxCurveOnSurfaceMm: float
    maxPointwiseDisplacementMm: float
    maxVertexDeviationMm: float
    retainedParameter: str


def _limits(adaptor):
    return ((adaptor.FirstUParameter(), adaptor.LastUParameter()),
            (adaptor.FirstVParameter(), adaptor.LastVParameter()))


def _within(value, limits):
    return limits[0] <= value <= limits[1]


def _radial(point, cylinder, axial_direction):
    direction = gp_Vec(cylinder.Location(), point)
    perpendicular = direction - axial_direction * direction.Dot(axial_direction)
    return perpendicular.Magnitude() - cylinder.Radius(), perpendicular.Normalized()


def _differentiate(support, uv, cylinder, axial_direction):
    point, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    support.D1(*uv, point, du, dv)
    error, normal = _radial(point, cylinder, axial_direction)
    return point, error, normal, (du, dv)


def _section_point(support, cylinder, axial_direction, seed, tangent, uv, correction_limit, endpoint):
    limit = _limits(support)
    uv = list(uv)
    for _ in range(32):
        point, gap, normal, (du, dv) = _differentiate(support, uv, cylinder, axial_direction)
        distance = gp_Vec(seed, point).Dot(tangent)
        if max(abs(gap), abs(distance)) < 1e-12:
            break
        a, b, c, d = normal.Dot(du), normal.Dot(dv), tangent.Dot(du), tangent.Dot(dv)
        det = a * d - b * c
        if abs(det) < 1e-18:
            raise BoundaryError("The two supports have no unique section in the observation plane.")
        uv[0] -= (d * gap - b * distance) / det
        uv[1] -= (a * distance - c * gap) / det
    else:
        raise BoundaryError("The shared cylinder section could not converge on the source support.")
    outside = [i for i, value in enumerate(uv) if not _within(value, limit[i])]
    if outside:
        if not endpoint or len(outside) != 1:
            raise BoundaryError("The shared cylinder section leaves the finite source support.")
        fixed, = outside
        other = 1 - fixed
        uv[fixed] = min(max(limit[fixed][0], uv[fixed]), limit[fixed][1])
        for _ in range(32):
            point, gap, normal, tangents = _differentiate(support, uv, cylinder, axial_direction)
            if abs(gap) < 1e-12 and _within(uv[other], limit[other]):
                break
            slope = normal.Dot(tangents[other])
            if abs(slope) < 1e-18:
                raise BoundaryError("No unique section terminates on the finite support boundary.")
            uv[other] -= gap / slope
        else:
            raise BoundaryError("The section could not reach its original finite support boundary.")
    if point.Distance(seed) > correction_limit:
        raise BoundaryError("The new section no longer corresponds to the measured local branch.")
    return point, gp_Pnt2d(*uv)


def _root_bracket(function, start, end, s0):
    for _ in range(55):
        mid = .5 * (start + end)
        smid = function(mid)
        if abs(smid) <= 1e-13:
            return mid
        if s0 * smid > 0.:
            start, s0 = mid, smid
        else:
            end = mid
    return .5 * (start + end)


def _source_parameter_section(seed, pcurve, support, cylinder, axis, first, last, limit):
    """Track a branch with one native coordinate where a station plane is tangent."""
    bounds = _limits(support)
    samples = [pcurve.Value(t).Coord() for t in interval_samples(first, last, 33)]
    possible = []
    for i, (lo, hi) in enumerate(bounds):
        stations = [q[i] for q in samples]
        sign = 1 if stations[0] < stations[-1] else -1
        if (abs(stations[-1] - stations[0]) >= .95 * (hi - lo)
                and all(sign * (b - a) > 0 for a, b in zip(stations, stations[1:]))):
            possible.append((i, sign))
    if len(possible) != 1:
        raise BoundaryError("There is no unique monotone source coordinate for the tangent section.")
    (fixed, direction), = possible
    free = 1 - fixed
    low, high = bounds[fixed] if direction > 0 else tuple(reversed(bounds[fixed]))

    def point_at(fraction):
        value = low + fraction * (high - low)
        if fraction in (0., 1.):
            t = first if fraction == 0. else last
        else:
            def station_error(k):
                return pcurve.Value(k).Coord()[fixed] - value

            t = _root_bracket(station_error, first, last, station_error(first))
        expected = pcurve.Value(t).Coord()[free]

        def parameters(v):
            return (value, v) if fixed == 0 else (v, value)

        def gap(v):
            return _radial(support.Value(*parameters(v)), cylinder, axis)[0]

        stations = sorted({*interval_samples(*bounds[free], 65), min(max(expected, bounds[free][0]), bounds[free][1])})
        values = [gap(x) for x in stations]
        roots = [_root_bracket(gap, a, b, sa) for a, b, sa, sb in
                 zip(stations, stations[1:], values, values[1:]) if sa * sb < 0.]
        roots.extend(x for x, residual in zip(stations, values)
                     if abs(residual) < (limit / 100. if fraction in (0., 1.) else 1e-13))
        if not roots:
            raise BoundaryError("The finite source coordinate has no cylinder crossing.")
        v = min(roots, key=lambda candidate: abs(candidate - expected))
        uv = parameters(v)
        return seed.Value(t), support.Value(*uv), gp_Pnt2d(*uv)

    return point_at


def _edge(guide, rails, faces, first, last):
    made = BRepBuilderAPI_MakeEdge(guide, first, last)
    if not made.IsDone():
        raise BoundaryError("The fitted section could not form a native 3D edge.")
    result = made.Edge()
    builder = BRep_Builder()
    for face, trim in zip(faces, rails):
        builder.UpdateEdge(result, trim, face, 0.)
        builder.Range(result, face, first, last)
    builder.SameParameter(result, True)
    builder.SameRange(result, True)
    return result


def _uv(parameters, points):
    return interpolate(parameters, points, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)


def _residuals(curve, pcurves, surfaces, first, last):
    c = GeomAdaptor_Curve(curve, first, last)
    return tuple(deviation(c, Geom2dAdaptor_Curve(trim, first, last), support)
                 for trim, support in zip(pcurves, surfaces))


def _fit_line(seed, faces, supports, adaptors, cylinder, limit, max_correction):
    first, last = seed.FirstParameter(), seed.LastParameter()
    if not all(math.isfinite(t) and not Precision.IsInfinite_s(t) for t in (first, last)) or first >= last:
        raise BoundaryError("The native support intersection has an unbounded branch.")
    pcurves = tuple(GeomProjLib.Curve2d_s(seed, first, last, s, limit / 100.) for s in supports)
    if pcurves[0] is None:
        raise BoundaryError("The native section does not locate a branch on the finite support.")
    if pcurves[1] is not None:
        residuals = _residuals(seed, pcurves, adaptors, first, last)
        if max(residuals) < limit:
            return CylinderSection(_edge(seed, pcurves, faces, first, last), residuals, 0.)

    direction = gp_Vec(cylinder.Axis().Direction())

    def section_at(fraction):
        t = first + fraction * (last - first)
        reference, tangent = gp_Pnt(), gp_Vec()
        seed.D1(t, reference, tangent)
        point, uv = _section_point(adaptors[0], cylinder, direction, reference, tangent.Normalized(),
                                   pcurves[0].Value(t).Coord(), max_correction, fraction in (0., 1.))
        return reference, point, uv

    try:
        return _fit_curve(section_at, faces, adaptors, cylinder, first, last, limit, max_correction)
    except BoundaryError:
        stations = _source_parameter_section(seed, pcurves[0], adaptors[0], cylinder, direction, first, last, limit)
        return _fit_curve(stations, faces, adaptors, cylinder, first, last, limit, max_correction)


def _fit_curve(section, faces, adaptors, cylinder, first, last, limit, max_correction):
    for count in (33, 65, 129, 257, 513):
        fractions = tuple(.5 - .5 * math.cos(math.pi * i / (count - 1)) for i in range(count))
        parameters = tuple(first + (last - first) * value for value in fractions)
        points, uvs, stations = [], [], []
        max_motion = 0.
        for fraction in fractions:
            reference, point, uv = section(fraction)
            max_motion = max(max_motion, point.Distance(reference))
            if max_motion > max_correction:
                raise BoundaryError("The fitted cylinder section lost its source branch correspondence.")
            points.append(point)
            uvs.append(uv)
            u, v = ElSLib.Parameters_s(cylinder, point)
            if stations:
                period = 2. * math.pi
                u += period * round((stations[-1].X() - u) / period)
            stations.append(gp_Pnt2d(u, v))
        guide = interpolate(parameters, points, HArray1_gp_Pnt, GeomAPI_Interpolate)
        rails = (_uv(parameters, uvs), _uv(parameters, stations))
        if guide is None or any(p is None for p in rails):
            continue
        residuals = _residuals(guide, rails, adaptors, first, last)
        if max(residuals) < limit:
            return CylinderSection(_edge(guide, rails, faces, first, last), residuals, max_motion)
    raise BoundaryError("The section does not fit both native supports at the requested precision.")


def fit_cylinder_sections(freeform_face, cylinder_face, *, limit_mm, max_seed_correction_mm):
    """Create common 3D sections on unmodified supports supplied by the caller.

    The caller still proves which sections lie inside the active trim loops.
    Fit and correspondence limits constrain the new geometry only.
    """
    if (not math.isfinite(limit_mm) or limit_mm <= 0 or not math.isfinite(max_seed_correction_mm)
            or max_seed_correction_mm <= 0):
        raise BoundaryError("Supply finite positive section fit and branch correspondence limits.")
    faces = (freeform_face, cylinder_face)
    supports = tuple(BRep_Tool.Surface_s(f) for f in faces)
    adaptors = tuple(BRepAdaptor_Surface(f, False) for f in faces)
    if not isinstance(supports[0], Geom_BSplineSurface) or adaptors[1].GetType() != GeomAbs_Cylinder:
        raise BoundaryError("The cylinder section requires one finite spline and one analytical cylinder.")
    limit_mm = min(limit_mm, Precision.Confusion_s())
    shared = GeomAPI_IntSS(*supports, limit_mm / 80.)
    if not shared.IsDone():
        raise BoundaryError("OCCT could not establish the native cylinder section branches.")
    results = []
    for i in range(1, shared.NbLines() + 1):
        try:
            results.append(_fit_line(shared.Line(i), faces, supports, adaptors, adaptors[1].Cylinder(),
                                     limit_mm, max_seed_correction_mm))
        except NATIVE_ERRORS as exc:
            raise BoundaryError(f"Cylinder section branch {i} failed. {exc}") from exc
    return results


def _cylinder_station(base, cylinder, axis, projected_axis, quadratic, seed):
    u, nearest_v = ElSLib.Parameters_s(base.Cylinder(), seed)
    displacement = gp_Vec(cylinder.Location(), base.Value(u, 0.))
    normal = displacement - axis * displacement.Dot(axis)
    linear = projected_axis.Dot(normal)
    discriminant = linear ** 2 - quadratic * (normal.Dot(normal) - cylinder.Radius() ** 2)
    if discriminant <= 0.:
        raise BoundaryError("The analytical cylinders have no unique transverse section at a source station.")
    root = math.sqrt(discriminant)
    candidates = ((-linear - root) / quadratic, (-linear + root) / quadratic)
    offsets = tuple(abs(v - nearest_v) for v in candidates)
    if abs(offsets[0] - offsets[1]) <= 1e-12:
        raise BoundaryError("Two analytical cylinder branches are equally close to the source station.")
    return base.Value(u, candidates[0] if offsets[0] < offsets[1] else candidates[1])


def _machined_cylinder_section(base, other, source_curve, params, anchors):
    cylinder = other.Cylinder()
    axis = gp_Vec(cylinder.Axis().Direction())
    base_axis = gp_Vec(base.Cylinder().Axis().Direction())
    projected_axis = base_axis - axis * base_axis.Dot(axis)
    quadratic = projected_axis.SquareMagnitude()
    if quadratic < 1e-12:
        raise BoundaryError("An axial station does not distinguish parallel cylinder intersections.")
    return [anchors[0], *(_cylinder_station(base, cylinder, axis, projected_axis, quadratic,
                                             source_curve.Value(t))
                          for t in params[1:-1]), anchors[1]]


def fit_existing_cylinder_boundary(edge, source_curve, trims, first, last, fit_mm, search_radius_mm):
    """Refit a shared boundary while retaining both original cylinders and endpoints."""
    if (len(trims) != 2 or any(trim.protected or trim.adaptor.GetType() != GeomAbs_Cylinder for trim in trims)):
        raise BoundaryError("The analytical boundary requires two unprotected cylindrical incident trims.")
    anchored = (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))
    if any(vertex.IsNull() for vertex in anchored):
        raise BoundaryError("The analytical boundary is missing an original endpoint.")
    anchors = tuple(BRep_Tool.Pnt_s(v) for v in anchored)
    surfaces = tuple(trim.adaptor for trim in trims)
    cylinders = tuple(surface.Cylinder() for surface in surfaces)
    fit_mm = min(fit_mm, .8 * Precision.Confusion_s())
    if any(abs(_radial(p, c, gp_Vec(c.Axis().Direction()))[0]) >= fit_mm
           for p in anchors for c in cylinders):
        raise BoundaryError("An original endpoint does not lie on both physical cylinder supports.")
    for base, other in (surfaces, surfaces[::-1]):
        for count in (33, 65, 129, 257):
            params = interval_samples(first, last, count)
            try:
                points = _machined_cylinder_section(base, other, source_curve, params, anchors)
            except BoundaryError:
                break
            guide = interpolate(params, points, HArray1_gp_Pnt, GeomAPI_Interpolate)
            pcurves = tuple(_uv(params, [align_periodic(trim.pcurve.Value(t),
                                                       gp_Pnt2d(*ElSLib.Parameters_s(c, p)), trim.surface)
                                        for t, p in zip(params, points)])
                            for trim, c in zip(trims, cylinders))
            if guide is None or any(pcurve is None for pcurve in pcurves):
                continue
            residuals = _residuals(guide, pcurves, surfaces, first, last)
            if not all(d < fit_mm for d in residuals):
                continue
            parameters = curve_samples((source_curve, guide), first, last, 129)
            maximum = max(source_curve.Value(t).Distance(guide.Value(t)) for t in parameters)
            geometric = None
            if maximum > search_radius_mm:
                geometric = trace_displacement(source_curve, guide, first, last)
                if geometric > search_radius_mm:
                    continue
            results = tuple(TrimResult(pc, distance, "analytical-cylinder-intersection")
                            for pc, distance in zip(pcurves, residuals))
            return CommonBoundary(guide, results, maximum, geometric, "analytical-cylinder-intersection")
    raise BoundaryError("No analytical cylinder boundary preserved the source endpoints and local branch.")


def _monotone_coordinate(trim, first, last):
    bounds = _limits(trim.adaptor)
    rails = list(zip(*(trim.pcurve.Value(t).Coord() for t in interval_samples(first, last, 33))))
    choices = [i for i, (rail, (low, high)) in enumerate(zip(rails, bounds))
               if abs(rail[-1] - rail[0]) >= .95 * (high - low)
               and all((b - a) * (rail[-1] - rail[0]) > 0. for a, b in zip(rail, rail[1:]))]
    if len(choices) != 1:
        raise BoundaryError("The original trim does not identify one monotone spline coordinate.")
    return choices[0]


def _radial_station(spline, cylinder, axis, uv, fixed, bounds):
    def parameters(v):
        return (uv[0], v) if fixed == 0 else (v, uv[1])

    def gap(v):
        return _radial(spline.Value(*parameters(v)), cylinder, axis)[0]

    expected = min(max(uv[1 - fixed], bounds[0]), bounds[1])
    if abs(gap(expected)) < 1e-13:
        return gp_Pnt2d(*parameters(expected))
    width = (bounds[1] - bounds[0]) / 20000
    for _ in range(16):
        first, last = max(bounds[0], expected - width), min(bounds[1], expected + width)
        residuals = [gap(v) for v in interval_samples(first, last, 9)]
        start, finish = residuals[0], residuals[-1]
        if start * finish <= 0. and all((b - a) * (finish - start) > 0.
                                       for a, b in zip(residuals, residuals[1:])):
            root = _root_bracket(gap, first, last, start)
            return gp_Pnt2d(*parameters(root))
        if first == bounds[0] and last == bounds[1]:
            break
        width *= 2
    raise BoundaryError("The measured terminal polynomial has no unique local radial crossing.")


def fit_seeded_cylinder_continuation(edge, trims, fit_mm, allowed_bounds, extend, search_radius_mm):
    """Fit a shared boundary from a retained spline coordinate and a radial root."""
    if len(trims) != 2 or any(trim.protected for trim in trims):
        raise BoundaryError("A radial continuation needs two editable incident trims.")
    splines = [i for i, trim in enumerate(trims) if isinstance(trim.surface, Geom_BSplineSurface)]
    if len(splines) != 1 or trims[1 - splines[0]].adaptor.GetType() != GeomAbs_Cylinder:
        raise BoundaryError("A radial continuation needs a spline and a cylindrical support.")
    spline_idx, = splines
    spline, machined = trims[spline_idx], trims[1 - spline_idx]
    if spline.surface.IsUPeriodic() or spline.surface.IsVPeriodic():
        raise BoundaryError("A periodic spline has no finite terminal polynomial to continue.")
    adaptor, first, last = edge_range(edge)
    original = BRep_Tool.Curve_s(edge, first, last)
    fixed = _monotone_coordinate(spline, first, last)
    free = 1 - fixed
    domain = spline.surface.Bounds()
    cylinder = machined.adaptor.Cylinder()
    axis = gp_Vec(cylinder.Axis().Direction())
    allowed = allowed_bounds[spline.face_index]
    native_tolerance = BRep_Tool.Tolerance_s(edge)
    fit_mm = min(fit_mm, .8 * Precision.Confusion_s())
    for count in (65, 129, 257, 513, 1025, 2049):
        parameters = [first]
        guard = 1e-11 * max(1., last - first)
        for t in curve_samples((original,), first, last, count):
            if t - parameters[-1] > guard and last - t > guard:
                parameters.append(t)
        parameters.append(last)
        rail = [_radial_station(spline.surface, cylinder, axis, spline.pcurve.Value(t).Coord(), fixed,
                                allowed[2 * free:2 * free + 2]) for t in parameters]
        points = [spline.surface.Value(*uv.Coord()) for uv in rail]
        if any(adaptor.Value(t).Distance(point) > search_radius_mm for t, point in zip(parameters, points)):
            raise BoundaryError("The radial crossing leaves the measured source neighborhood.")
        guide = interpolate(parameters, points, HArray1_gp_Pnt, GeomAPI_Interpolate)
        spline_trim = _uv(parameters, rail)
        cylinder_trim = _uv(parameters, [align_periodic(machined.pcurve.Value(t),
                              gp_Pnt2d(*ElSLib.Parameters_s(cylinder, point)), machined.adaptor)
                              for t, point in zip(parameters, points)])
        if any(curve is None for curve in (guide, spline_trim, cylinder_trim)):
            continue
        box = Bnd_Box2d()
        BndLib_Add2dCurve.AddOptimal_s(spline_trim, first, last, Precision.PConfusion_s(), box)
        lower, upper = ((box.GetXMin(), box.GetXMax()), (box.GetYMin(), box.GetYMax()))[free]
        if lower < allowed[2 * free] or upper > allowed[2 * free + 1]:
            raise BoundaryError("The fitted radial trim leaves its measured terminal polynomial.")
        needed = list(domain)
        needed[2 * free] = min(needed[2 * free], lower)
        needed[2 * free + 1] = max(needed[2 * free + 1], upper)
        if tuple(needed) == domain:
            raise BoundaryError("The measured radial branch needs no finite support continuation.")
        updated, _ = extend(spline.surface, needed)
        residuals = _residuals(guide, (spline_trim, cylinder_trim),
                               (GeomAdaptor_Surface(updated), machined.adaptor), first, last)
        if not all(d < fit_mm for d in residuals):
            continue
        checks = curve_samples((original, guide), first, last, 129)
        displacement = max(adaptor.Value(t).Distance(guide.Value(t)) for t in checks)
        if displacement > search_radius_mm:
            continue
        endpoint_error = endpoint_deviation(edge, guide, first, last)
        method = "finite-spline-cylinder-radial-section"
        fitted = tuple(TrimResult(c, d, method) for c, d in zip((spline_trim, cylinder_trim), residuals))
        if spline_idx:
            fitted = fitted[::-1]
        evidence = CylinderContinuationEvidence(method=method, inputToleranceMm=native_tolerance,
            targetResidualMm=fit_mm, stationCount=len(parameters), checkSampleCount=len(checks),
            maxCurveOnSurfaceMm=max(residuals), maxPointwiseDisplacementMm=displacement,
            maxVertexDeviationMm=endpoint_error, retainedParameter="uv"[fixed])
        return CommonBoundary(guide, fitted, displacement, None, method), (spline, needed), evidence
    raise BoundaryError("The radial section cannot meet the strict native curve-on-surface fit.")
