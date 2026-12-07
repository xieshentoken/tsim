"""Trace an exact signed equality across two actual native support charts."""

from dataclasses import dataclass
import math

from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.Geom import Geom_BSplineCurve
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.TopAbs import TopAbs_IN, TopAbs_ON
from OCP.collections import Array1_double, Array1_gp_Pnt, Array1_gp_Pnt2d, Array1_int, HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from reconstruction_curves import deviation, interpolate, interval_samples
from reconstruction_rays import RAY_ROUNDOFF_MM
from reconstruction_reference_strip import project_transverse_section


@dataclass(frozen=True)
class AtlasStation:
    fixed_uv: float
    bracket_uv: tuple
    second_seed_uv: tuple


@dataclass(frozen=True)
class EqualityGuide:
    curve: object
    trims: tuple
    limits: tuple
    station_points_mm: tuple
    native_support_residuals_mm: tuple
    independently_probed_max_drift_mm: float


def _coords(fixed_axis, fixed, variable):
    return (fixed, variable) if fixed_axis == 0 else (variable, fixed)


class SignedSection:
    def __init__(self, first, second, fixed_axis, world_axis):
        self.faces = first, second
        self.supports = tuple(BRepAdaptor_Surface(face, False) for face in self.faces)
        self.fixed_axis = fixed_axis
        self.world_axis = world_axis
        self.transverse = tuple(i for i in range(3) if i != world_axis)

    def _sample(self, fixed, varying, seed):
        uv = _coords(self.fixed_axis, fixed, varying)
        return self.sample_at(uv, seed)

    def sample_at(self, uv, seed):
        left = self.supports[0].Value(*uv)
        right, remote = project_transverse_section(self.supports[1], left.Coord(), seed, self.transverse)
        return right.Coord()[self.world_axis] - left.Coord()[self.world_axis], left, (uv, remote)

    def solve(self, station):
        low, high = station.bracket_uv
        if (low >= high or not all(math.isfinite(x) for x in (low, high, station.fixed_uv, *station.second_seed_uv))):
            raise ValueError("The measured natural chart has an unordered or nonfinite sign bracket.")
        sections = [self._sample(station.fixed_uv, x, station.second_seed_uv)[0]
                    for x in interval_samples(low, high, 9)]
        # Require a resolved sign change across one bracket. Refuse repeated
        # branches, tangent contacts and a search interval entirely on one side.
        signs = [part < 0 for part in sections if abs(part) > RAY_ROUNDOFF_MM]
        if (abs(sections[0]) <= RAY_ROUNDOFF_MM or abs(sections[-1]) <= RAY_ROUNDOFF_MM or
                sum(a != b for a, b in zip(signs, signs[1:])) != 1):
            raise ValueError("The natural support station does not isolate one signed crossing.")
        left_side = signs[0]
        for _ in range(64):
            middle = (low + high) / 2
            separation, point, charts = self._sample(station.fixed_uv, middle, station.second_seed_uv)
            if abs(separation) <= 2e-12:
                states = [BRepClass_FaceClassifier(face, gp_Pnt2d(*uv), 1e-11).State()
                          for face, uv in zip(self.faces, charts, strict=True)]
                if any(state not in (TopAbs_IN, TopAbs_ON) for state in states):
                    raise ValueError("A signed equality lies outside one of the measured native face trims.")
                return point, charts
            if (separation < 0) == left_side:
                low = middle
            else:
                high = middle
        raise ValueError("The approved signed section did not converge against the two actual supports.")

    def locate(self, uv, seed, scale):
        gap, point, charts = self.sample_at(uv, seed)
        derivatives = []
        for support, uv in zip(self.supports, charts, strict=True):
            value, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
            support.D1(*uv, value, du, dv)
            derivatives.append((du.Coord(), dv.Coord()))
        first, (su, sv) = derivatives
        m, n = self.transverse
        determinant = su[m] * sv[n] - su[n] * sv[m]
        if not math.isfinite(determinant) or abs(determinant) <= 1e-15:
            raise ValueError("A natural contour support is tangent to its scoped observation direction.")
        gradient = []
        x = self.world_axis
        for derivative, scale_value in zip(first, scale, strict=True):
            du = (sv[n] * derivative[m] - sv[m] * derivative[n]) / determinant
            dv = (su[m] * derivative[n] - su[n] * derivative[m]) / determinant
            gradient.append((su[x] * du + sv[x] * dv - derivative[x]) * scale_value)
        return gap, point, charts, tuple(gradient)


def _tangent(gradient):
    length = math.hypot(*gradient)
    if not math.isfinite(length) or length <= 1e-15:
        raise ValueError("The actual natural contour branch has a degenerate signed gradient.")
    return -gradient[1] / length, gradient[0] / length


def _dot(a, b):
    return math.fsum(x * y for x, y in zip(a, b, strict=True))


def _correct_section(eval_at, guess, tangent):
    trial = guess
    for _ in range(24):
        gap, _, _, gradient = eval_at(trial)
        section = _dot((trial[0] - guess[0], trial[1] - guess[1]), tangent)
        if abs(gap) <= 2e-13 and abs(section) <= 1e-10:
            return trial, eval_at(trial)
        det = gradient[0] * tangent[1] - gradient[1] * tangent[0]
        if abs(det) <= 1e-18:
            raise ValueError("The measured natural contour has no regular continuation at this station.")
        du = (gap * tangent[1] - section * gradient[1]) / det
        dv = (section * gradient[0] - gap * tangent[0]) / det
        trial = (trial[0] - du, trial[1] - dv)
    raise ValueError("The local natural boundary predictor did not converge on the signed root.")


def _trimmed_point(signed, measured):
    _, point, charts, _ = measured
    if any(BRepClass_FaceClassifier(face, gp_Pnt2d(*uv), 1e-11).State() not in (TopAbs_IN, TopAbs_ON)
           for face, uv in zip(signed.faces, charts, strict=True)):
        raise ValueError("A true natural contour left an approved native trim domain.")
    return point, charts


def _walk_contour(signed, start_uv, stop_uv, seeds, scales, step):
    root = (0., 0.)
    end = tuple((b - a) / scale for a, b, scale in zip(start_uv, stop_uv, scales, strict=True))
    previous_seed = seeds[0]

    def eval_at(position):
        uv = tuple(a + scale * p for a, scale, p in zip(start_uv, scales, position, strict=True))
        return signed.locate(uv, previous_seed, scales)

    first = eval_at(root)
    last = signed.locate(stop_uv, seeds[1], scales)
    if any(abs(item[0]) > RAY_ROUNDOFF_MM for item in (first, last)) or math.hypot(*end) <= step:
        raise ValueError("The two scoped endpoints must be distinct actual signed roots.")
    path = [_trimmed_point(signed, first)]
    forward = 1 if _dot(_tangent(first[3]), end) >= 0 else -1
    for _ in range(4094):
        baseline = eval_at(root)
        direction = tuple(forward * a for a in _tangent(baseline[3]))
        remaining = math.dist(root, end)
        towards_end = (end[0] - root[0], end[1] - root[1])
        if remaining < step * 1.5 and _dot(direction, towards_end) > 0:
            path.append(_trimmed_point(signed, last))
            return path
        local = step if remaining > step * 2 else step / 4
        guess = tuple(p + local * a for p, a in zip(root, direction, strict=True))
        next_root, actual = _correct_section(eval_at, guess, direction)
        advance = math.dist(next_root, root)
        if not 1e-12 < advance <= step * 2:
            raise ValueError("The local continuation left the intended stable signed branch.")
        path.append(_trimmed_point(signed, actual))
        previous_seed, root = actual[2][1], next_root
    raise ValueError("The measured contour exceeds the scoped native tracing budget.")


def trace_continuation(first, second, start_uv, stop_uv, seeds, scales, *, world_axis, limit_mm):
    """Follow a signed transition around folds in the original native chart."""
    if (world_axis not in (0, 1, 2) or not math.isfinite(limit_mm) or limit_mm <= 0 or
            not all(math.isfinite(n) for n in (*start_uv, *stop_uv, *seeds[0], *seeds[1], *scales)) or
            any(n <= 0 for n in scales)):
        raise ValueError("A folded contour needs finite original chart ranges and limits.")
    section = SignedSection(first, second, 0, world_axis)
    for step in (.01, .004, .0015, .0005):
        try:
            path = _walk_contour(section, start_uv, stop_uv, seeds, scales, step)
        except ValueError:
            continue
        stations = [0.]
        for a, b in zip(path, path[1:]):
            stations.append(stations[-1] + a[0].Distance(b[0]))
        curve = interpolate(stations, [r[0] for r in path], HArray1_gp_Pnt, GeomAPI_Interpolate)
        trims = tuple(interpolate(stations, [gp_Pnt2d(*r[1][i]) for r in path], HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
                      for i in range(2))
        if curve is None or any(trim is None for trim in trims):
            continue
        limits = stations[0], stations[-1]
        residuals = tuple(deviation(GeomAdaptor_Curve(curve, *limits), Geom2dAdaptor_Curve(trim, *limits), support)
                          for trim, support in zip(trims, section.supports, strict=True))
        if any(value is None or value > limit_mm for value in residuals):
            continue
        drift = 0.
        for left, right in zip(stations, stations[1:]):
            for fraction in (.25, .5, .75):
                param = left + fraction * (right - left)
                uv, seed = (trim.Value(param).Coord() for trim in trims)
                gap, point, _ = section.sample_at(uv, seed)
                drift = max(drift, abs(gap), point.Distance(curve.Value(param)))
        if drift <= limit_mm:
            return EqualityGuide(curve, trims, limits, tuple(r[0].Coord() for r in path), residuals, drift)
    raise ValueError("The actual signed support branch cannot be represented within the original native limits.")


def _between(left, right, fraction):
    def linear(a, b):
        return a + fraction * (b - a)

    return AtlasStation(linear(left.fixed_uv, right.fixed_uv),
                        tuple(linear(a, b) for a, b in zip(left.bracket_uv, right.bracket_uv, strict=True)),
                        tuple(linear(a, b) for a, b in zip(left.second_seed_uv, right.second_seed_uv, strict=True)))


def _probe_between_sections(signed, station):
    try:
        return signed.solve(station)
    except ValueError as failure:
        initial_failure = failure
    lo, hi = station.bracket_uv
    varying = (lo + hi) / 2
    seed = station.second_seed_uv
    for _ in range(20):
        uv = _coords(signed.fixed_axis, station.fixed_uv, varying)
        delta, _, charts, gradient = signed.locate(uv, seed, (1., 1.))
        if abs(delta) <= 2e-12:
            break
        derivative = gradient[1 - signed.fixed_axis]
        if not math.isfinite(derivative) or abs(derivative) <= 1e-15:
            raise initial_failure
        varying -= delta / derivative
        seed = charts[1]
        if not lo < varying < hi:
            raise initial_failure
    else:
        raise initial_failure
    radius = min(varying - lo, hi - varying)
    for fraction in (1., .5, .25, .125, .0625):
        bracket = varying - radius * fraction, varying + radius * fraction
        try:
            return signed.solve(AtlasStation(station.fixed_uv, bracket, seed))
        except ValueError:
            pass
    raise initial_failure


def fit_chart_curves(parameters, measured, linear):
    points = [point for point, _ in measured]
    by_trim = [[gp_Pnt2d(*chart[i]) for _, chart in measured] for i in range(2)]
    if not linear:
        curve = interpolate(parameters, points, HArray1_gp_Pnt, GeomAPI_Interpolate)
        return curve, tuple(interpolate(parameters, points, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate) for points in by_trim)
    count = len(parameters)
    knots, mults = Array1_double(1, count), Array1_int(1, count)
    for i, parameter in enumerate(parameters, 1):
        knots.SetValue(i, parameter)
        mults.SetValue(i, 2 if i in (1, count) else 1)

    def polyline(points, container, spline):
        poles = container(1, count)
        for i, point in enumerate(points, 1):
            poles.SetValue(i, point)
        return spline(poles, knots, mults, 1)

    curve = polyline(points, Array1_gp_Pnt, Geom_BSplineCurve)
    return curve, tuple(polyline(points, Array1_gp_Pnt2d, Geom2d_BSplineCurve) for points in by_trim)


def trace_equality(first, second, stations, *, fixed_axis, world_axis, limit_mm, trace_limit_mm):
    """Recompute signs on the actual face supports and build one shared native guide."""
    if (fixed_axis not in (0, 1) or world_axis not in (0, 1, 2) or not 3 <= len(stations) <= 4096 or
            not 0 < trace_limit_mm <= limit_mm or not math.isfinite(limit_mm)):
        raise ValueError("A natural equality needs finite scoped sections and original geometry limits.")
    limits = stations[0].fixed_uv, stations[-1].fixed_uv
    stations = list(stations)
    if any(a.fixed_uv >= b.fixed_uv for a, b in zip(stations, stations[1:])):
        raise ValueError("Natural equality stations must be ordered on one native chart axis.")
    signed = SignedSection(first, second, fixed_axis, world_axis)
    measured = [signed.solve(station) for station in stations]
    linear = False
    for _ in range(12):
        parameters = [s.fixed_uv for s in stations]
        curve, trims = fit_chart_curves(parameters, measured, linear)
        if curve is None or any(trim is None for trim in trims):
            linear = True
            continue
        probes, flagged = [], []
        for left, right in zip(stations, stations[1:]):
            interior = [_between(left, right, f) for f in (.25, .5, .75)]
            for station in interior:
                point, charts = _probe_between_sections(signed, station)
                curve_point = curve.Value(station.fixed_uv)
                drift = point.Distance(curve_point)
                offsets = [curve_point.Distance(support.Value(*trim.Value(station.fixed_uv).Coord()))
                           for trim, support in zip(trims, signed.supports, strict=True)]
                probes.append(drift)
                if drift > trace_limit_mm or max(offsets) > limit_mm / 2:
                    flagged.append((station, (point, charts)))
        residuals = tuple(deviation(GeomAdaptor_Curve(curve, *limits), Geom2dAdaptor_Curve(trim, *limits), support)
                          for trim, support in zip(trims, signed.supports, strict=True))
        if not flagged and all(value is not None and value <= limit_mm for value in residuals):
            return EqualityGuide(curve, trims, limits, tuple(point.Coord() for point, _ in measured), residuals, max(probes))
        if not flagged and not linear:
            linear = True
            continue
        if not flagged or len(stations) + len(flagged) > 8192:
            raise ValueError("The shared guide cannot preserve the signed trace and both exact native supports.")
        samples = sorted([*zip(stations, measured, strict=True), *flagged], key=lambda pair: pair[0].fixed_uv)
        stations = [x for x, _ in samples]
        measured = [x for _, x in samples]
    raise ValueError("The bounded native atlas did not converge to one measured common guide.")
