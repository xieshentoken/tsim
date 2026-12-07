"""Continue a common boundary through two transverse native support surfaces."""

from bisect import bisect_left
from collections.abc import Sequence
from math import isfinite, sqrt
from typing import TypedDict

from OCP.BRep import BRep_Tool
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.GeomAbs import GeomAbs_BSplineCurve
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.TopoDS import TopoDS_Edge
from OCP.collections import HArray1_gp_Pnt, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from reconstruction_curves import (
    BoundaryError, CommonBoundary, NATIVE_ERRORS, Trim, TrimResult, curve_samples, deviation_witness,
    edge_range, endpoint_deviation, interpolate,
)

STATION_ROUNDOFF_MM = 2e-12
MIN_TRANSVERSE_SINE = .035
MIN_STATION_ALIGNMENT = .25
MAX_SCALED_CONDITION = 2e5
MAX_STATIONS = 900


class TransverseEvidence(TypedDict):
    inputToleranceMm: float
    targetResidualMm: float
    stationCount: int
    checkSampleCount: int
    maxCurveOnSurfaceMm: float
    maxPointwiseDisplacementMm: float
    maxVertexDeviationMm: float
    conditionMax: float
    minTransverseAngleSine: float
    maxStationPlaneResidualMm: float
    maxNativeSolveResidualMm: float


def _length(values):
    return sqrt(sum(value * value for value in values))


def _scaled_system(matrix, residual):
    """Use physical derivative magnitudes to scale UV columns before pivoting."""
    columns = [tuple(row[j] for row in matrix) for j in range(4)]
    scales = [_length(column) for column in columns]
    if any(scale < 1e-20 or not isfinite(scale) for scale in scales):
        raise BoundaryError("A native support has a singular UV derivative.")
    scaled = [[entry / scales[j] for j, entry in enumerate(row)] for row in matrix]
    norm = max(sum(abs(entry) for entry in row) for row in scaled)
    system = [[*row, -error, *(float(i == j) for j in range(4))]
              for i, (row, error) in enumerate(zip(scaled, residual))]
    for j in range(4):
        index = max(range(j, 4), key=lambda i: abs(system[i][j]))
        pivot = system[index][j]
        if abs(pivot) < 1e-12 or not isfinite(pivot):
            raise BoundaryError("The transverse station Jacobian is singular.")
        system[index], system[j] = system[j], [value / pivot for value in system[index]]
        for i, row in enumerate(system):
            if i != j:
                system[i] = [a - row[j] * b for a, b in zip(row, system[j])]
    condition = norm * max(sum(abs(value) for value in row[5:]) for row in system)
    return [row[4] / scale for row, scale in zip(system, scales)], condition


def _reference(adaptor, parameter):
    point, tangent = gp_Pnt(), gp_Vec()
    adaptor.D1(parameter, point, tangent)
    if tangent.SquareMagnitude() < 1e-25:
        raise BoundaryError("The original 3D boundary has no regular tangent at a station.")
    return point, tangent.Normalized()


def _native_derivatives(surface, u, v):
    domains = ((u, surface.IsUPeriodic(), surface.FirstUParameter(), surface.LastUParameter()),
               (v, surface.IsVPeriodic(), surface.FirstVParameter(), surface.LastVParameter()))
    if any(not isfinite(value) or (not periodic and not lo - 1e-12 <= value <= hi + 1e-12)
           for value, periodic, lo, hi in domains):
        raise BoundaryError("A corrected parameter leaves its native support domain.")
    point, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    surface.D1(u, v, point, du, dv)
    return point, du, dv


def _evaluate(trims, uv, reference, tangent):
    a, au, av = _native_derivatives(trims[0].adaptor, *uv[:2])
    b, bu, bv = _native_derivatives(trims[1].adaptor, *uv[2:])
    normal_a, normal_b = au.Crossed(av), bu.Crossed(bv)
    if min(normal_a.SquareMagnitude(), normal_b.SquareMagnitude()) < 1e-30:
        raise BoundaryError("A support has a singular local normal.")
    axis = normal_a.Normalized().Crossed(normal_b.Normalized())
    sine = axis.Magnitude()
    if sine < MIN_TRANSVERSE_SINE or abs(axis.Dot(tangent)) < MIN_STATION_ALIGNMENT * sine:
        raise BoundaryError("The incident supports are not transverse to this station.")
    midpoint = gp_Pnt(*((x + y) / 2 for x, y in zip(a.Coord(), b.Coord())))
    residual = [*gp_Vec(b, a).Coord(), tangent.Dot(gp_Vec(reference, midpoint))]
    columns = (au, av, bu, bv)
    coordinates = [vector.Coord() for vector in columns]
    jacobian = [[value[k] if j < 2 else -value[k] for j, value in enumerate(coordinates)] for k in range(3)]
    jacobian.append([.5 * tangent.Dot(vector) for vector in columns])
    return midpoint, residual, jacobian, sine


def _station(trims, uv, reference, tangent, radius):
    condition = 0.
    for _ in range(18):
        point, residual, jacobian, sine = _evaluate(trims, uv, reference, tangent)
        step, estimate = _scaled_system(jacobian, residual)
        condition = max(condition, estimate)
        if condition > MAX_SCALED_CONDITION:
            raise BoundaryError("The transverse station has an ill-conditioned UV correspondence.")
        distance = _length(residual)
        if distance < STATION_ROUNDOFF_MM:
            if point.Distance(reference) > radius:
                raise BoundaryError("The support intersection leaves the approved local 3D envelope.")
            return uv, point, sine, condition, distance
        for iteration in range(13):
            scale = 2 ** -iteration
            corrected = tuple(value + scale * delta for value, delta in zip(uv, step))
            try:
                candidate, error, _, _ = _evaluate(trims, corrected, reference, tangent)
            except NATIVE_ERRORS:
                continue
            if candidate.Distance(reference) <= max(radius, point.Distance(reference) * 1.5) and _length(error) < distance:
                uv = corrected
                break
        else:
            raise BoundaryError("The transverse correction could not follow the stored support branch.")
    raise BoundaryError("The transverse station solve did not converge.")


def solve_transverse_station(trims: Sequence[Trim], parameters, reference, tangent, radius):
    """Solve the two-support intersection in one bounded world-space station."""
    return _station(trims, parameters, reference, tangent, radius)


def _rail_samples(adaptor, trims, times, radius):
    samples, track_before, solved_before = [], None, None
    for parameter in times:
        track = tuple(value for tr in trims for value in tr.pcurve.Value(parameter).Coord())
        seed = track if solved_before is None else tuple(a + b - c for a, b, c in zip(solved_before, track, track_before))
        reference, tangent = _reference(adaptor, parameter)
        try:
            solution = _station(trims, seed, reference, tangent, radius)
        except NATIVE_ERRORS:
            if seed == track:
                raise
            solution = _station(trims, track, reference, tangent, radius)
        solved = solution[0]
        for i, trim in enumerate(trims):
            surface = trim.adaptor
            directions = ((0, surface.IsUPeriodic(), surface.UPeriod), (1, surface.IsVPeriodic(), surface.VPeriod))
            if any(periodic and abs(solved[i * 2 + axis] - seed[i * 2 + axis]) > period() / 2
                   for axis, periodic, period in directions):
                raise BoundaryError("The fit crossed a periodic seam away from the stored branch.")
        samples.append(solution)
        track_before, solved_before = track, solved
    return samples


def transverse_stations(adaptor, trims: Sequence[Trim], times: Sequence[float], radius: float):
    """Measure both UV tracks at immutable source-curve stations."""
    return _rail_samples(adaptor, trims, times, radius)


def _fit_rails(times, samples):
    curve = interpolate(times, [row[1] for row in samples], HArray1_gp_Pnt, GeomAPI_Interpolate)
    trims = [interpolate(times, [gp_Pnt2d(*row[0][2 * i:2 * i + 2]) for row in samples],
                         HArray1_gp_Pnt2d, Geom2dAPI_Interpolate) for i in range(2)]
    if curve is None or any(trim is None for trim in trims):
        raise BoundaryError("Could not fit the common 3D curve and both synchronized native trims.")
    return curve, trims


def transverse_boundary(edge: TopoDS_Edge, trims: Sequence[Trim], fit_mm: float = 5e-8,
                        search_radius_mm: float | None = None) -> tuple[CommonBoundary, TransverseEvidence]:
    """Fit one regular common edge and both trims from the same transverse stations."""
    budget = BRep_Tool.Tolerance_s(edge)
    radius = 4 * budget if search_radius_mm is None else search_radius_mm
    if (len(trims) != 2 or trims[0].face.IsSame(trims[1].face) or not 0 < fit_mm < min(1e-7, budget) or
            not isfinite(radius) or radius <= 0 or any(trim.protected or BRep_Tool.IsClosed_s(edge, trim.face) for trim in trims) or
            not BRep_Tool.SameParameter_s(edge) or not BRep_Tool.SameRange_s(edge)):
        raise BoundaryError("Transverse reconstruction needs two editable non-seam trims and a tight measured fit target.")
    adaptor, first, last = edge_range(edge)
    original = BRep_Tool.Curve_s(edge, first, last)
    parameters = set(curve_samples((original,), first, last, 33))
    for trim in trims:
        if trim.pcurve.GetType() == GeomAbs_BSplineCurve:
            spline = trim.pcurve.BSpline()
            parameters.update(spline.Knot(i) for i in range(1, spline.NbKnots() + 1) if first < spline.Knot(i) < last)
    guard = 4e-12 * max(abs(first), abs(last), last - first)
    for _ in range(8):
        times = [first]
        for t in sorted(parameters):
            if t - times[-1] > guard and last - t > guard:
                times.append(t)
        times.append(last)
        if len(times) > MAX_STATIONS:
            raise BoundaryError("The transverse branch exceeds the bounded knot refinement.")
        samples = _rail_samples(adaptor, trims, times, radius)
        geometry, pcurves = _fit_rails(times, samples)
        fitted = GeomAdaptor_Curve(geometry, first, last)
        errors = [deviation_witness(fitted, Geom2dAdaptor_Curve(curve, first, last), trim.adaptor)
                  for curve, trim in zip(pcurves, trims)]
        # Check the source and fitted knot intervals as well as the exact optimizer's witnesses.
        checks = set(curve_samples((original, geometry), first, last, 129))
        checks.update(a + (b - a) * f for a, b in zip(times, times[1:]) for f in (.25, .5, .75))
        ordered = sorted(checks)
        drift, planes, residuals = [], [], []
        for t in ordered:
            reference, tangent = _reference(adaptor, t)
            point = fitted.Value(t)
            drift.append(reference.Distance(point))
            planes.append(abs(tangent.Dot(gp_Vec(reference, point))))
            residuals.append(max(point.Distance(trim.adaptor.Value(*curve.Value(t).Coord()))
                                 for trim, curve in zip(trims, pcurves)))
        worst = max(max(residuals), *(error for error, _ in errors))
        if max(drift) <= radius and worst < fit_mm and max(planes) <= fit_mm:
            vertex = endpoint_deviation(edge, geometry, first, last)
            proof = TransverseEvidence(inputToleranceMm=budget, targetResidualMm=fit_mm,
                stationCount=len(times), checkSampleCount=len(checks), maxCurveOnSurfaceMm=worst,
                maxPointwiseDisplacementMm=max(drift), maxVertexDeviationMm=vertex,
                conditionMax=max(row[3] for row in samples), minTransverseAngleSine=min(row[2] for row in samples),
                maxStationPlaneResidualMm=max(planes), maxNativeSolveResidualMm=max(row[4] for row in samples))
            return CommonBoundary(geometry, tuple(TrimResult(curve, error[0], "synchronized-station-trim")
                for curve, error in zip(pcurves, errors)), max(drift), None, "transverse-incident-support-station"), proof
        witnesses = [t for error, t in errors if error >= fit_mm and t is not None]
        witnesses.extend(t for t, error, plane, move in zip(ordered, residuals, planes, drift)
                         if error >= fit_mm or plane >= fit_mm or move > radius)
        count = len(parameters)
        for t in witnesses:
            index = bisect_left(times, t)
            left, right = times[max(0, index - 1)], times[min(index, len(times) - 1)]
            parameters.update((t, (left + t) / 2, (right + t) / 2))
        if len(parameters) == count:
            parameters.update((a + b) / 2 for a, b in zip(times, times[1:]))
    raise BoundaryError("The synchronized transverse support fit did not meet the measured design target.")
