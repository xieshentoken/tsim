"""Trace the two physical trims of a natural overlap against an existing cylinder."""

from dataclasses import dataclass
import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.gp import gp_Pnt, gp_Vec

from reconstruction_curves import deviation, interval_samples
from reconstruction_natural_atlas import EqualityGuide, fit_chart_curves
from reconstruction_rays import RAY_ROUNDOFF_MM
from reconstruction_reference_strip import project_transverse_section


@dataclass(frozen=True)
class CylindricalRim:
    retained: EqualityGuide
    trimmed: EqualityGuide
    radius_mm: float


class _CylindricalSection:
    def __init__(self, first, second, side, world_axis):
        self.first, self.second, self.side = [BRepAdaptor_Surface(f, False) for f in (first, second, side)]
        if self.side.GetType() != GeomAbs_Cylinder:
            raise ValueError("The natural cylindrical rim requires an actual retained cylinder.")
        cylinder = self.side.Cylinder()
        if abs(abs(cylinder.Axis().Direction().Coord()[world_axis]) - 1) > 1e-13:
            raise ValueError("A cylindrical natural rim requires rays parallel to the cylinder axis.")
        self.center = cylinder.Location().Coord()
        self.radius = cylinder.Radius()
        self.transverse = tuple(i for i in range(3) if i != world_axis)
        self.axis = world_axis
        self.to_second = ShapeAnalysis_Surface(BRep_Tool.Surface_s(second))
        self.to_side = ShapeAnalysis_Surface(BRep_Tool.Surface_s(side))

    def measure(self, parameter, seed):
        point, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
        u = seed
        for _ in range(32):
            self.first.D1(u, parameter, point, du, dv)
            position, tangent = point.Coord(), du.Coord()
            radial = [position[i] - self.center[i] for i in self.transverse]
            delta = math.fsum(r * r for r in radial) - self.radius ** 2
            if abs(delta) / (2 * self.radius) <= 1e-12:
                break
            derivative = 2 * math.fsum(v * tangent[i] for v, i in zip(radial, self.transverse, strict=True))
            if not math.isfinite(derivative) or abs(derivative) <= 1e-12:
                raise ValueError("The retained face does not have a regular intersection with the native cylinder.")
            u -= delta / derivative
        else:
            raise ValueError("The native cylinder intersection does not converge.")
        opposed, chart = project_transverse_section(self.second, point.Coord(),
                                                   self.to_second.ValueOfUV(point, 1e-12).Coord(), self.transverse)
        advance = point.Coord()[self.axis] - opposed.Coord()[self.axis]
        first_chart = (u, parameter), self.to_side.ValueOfUV(point, 1e-12).Coord()
        second_chart = chart, self.to_side.ValueOfUV(opposed, 1e-12).Coord()
        return advance, ((point, first_chart), (opposed, second_chart))


def _station_at_zero(section, lo, hi, seed):
    left, right = section.measure(lo, seed)[0], section.measure(hi, seed)[0]
    if left <= RAY_ROUNDOFF_MM or right >= -RAY_ROUNDOFF_MM:
        raise ValueError("The cylinder rim does not bracket a measured overlap-to-clearance junction.")
    for _ in range(64):
        mid = (lo + hi) / 2
        delta = section.measure(mid, seed)[0]
        if abs(delta) <= 2e-13:
            return mid
        if delta > 0:
            lo = mid
        else:
            hi = mid
    raise ValueError("The measured cylindrical rim junction could not be isolated.")


def trace_cylindrical_rim(first, second, side, *, start, stop_bracket, seed_u, world_axis, limit_mm):
    """Recompute both traces on the real radius, preserving the true signed endpoint."""
    lower, upper = stop_bracket
    if (world_axis not in (0, 1, 2) or not all(math.isfinite(n) for n in (start, lower, upper, seed_u, limit_mm)) or
            not start < lower < upper or limit_mm <= 0):
        raise ValueError("A cylindrical rim needs finite original chart stations and native limits.")
    section = _CylindricalSection(first, second, side, world_axis)
    stop = _station_at_zero(section, lower, upper, seed_u)
    stations = {t: section.measure(t, seed_u) for t in interval_samples(start, stop, 193)}
    if abs(stations[start][0]) > RAY_ROUNDOFF_MM:
        raise ValueError("The first cylindrical rim anchor does not coincide on the actual supports.")
    supports = ((section.first, section.side), (section.second, section.side))
    limits = start, stop
    for _ in range(12):
        parameters = sorted(stations)
        pairs = [[stations[t][1][i] for t in parameters] for i in range(2)]
        curves = [fit_chart_curves(parameters, values, True) for values in pairs]
        flagged = {}
        drift = [0., 0.]
        for a, b in zip(parameters, parameters[1:]):
            for fraction in (.25, .5, .75):
                t = a + (b - a) * fraction
                sign, measured = section.measure(t, seed_u)
                if sign < -RAY_ROUNDOFF_MM:
                    raise ValueError("The proposed cylindrical rim enters the measured open side.")
                for i, (curve, trims) in enumerate(curves):
                    estimated = curve.Value(t)
                    mismatch = max(estimated.Distance(measured[i][0]), *(estimated.Distance(s.Value(*p.Value(t).Coord()))
                                   for p, s in zip(trims, supports[i], strict=True)))
                    drift[i] = max(drift[i], mismatch)
                    if mismatch > limit_mm / 2:
                        flagged[t] = (sign, measured)
        if not flagged:
            results = []
            for i, (curve, trims) in enumerate(curves):
                discrepancies = tuple(deviation(GeomAdaptor_Curve(curve, *limits), Geom2dAdaptor_Curve(p, *limits), s)
                                      for p, s in zip(trims, supports[i], strict=True))
                if any(v is None or v > limit_mm for v in discrepancies):
                    raise ValueError("The cylinder rim does not fit both physical supports at their native limit.")
                results.append(EqualityGuide(curve, trims, limits, tuple(p.Coord() for p, _ in pairs[i]), discrepancies, drift[i]))
            return CylindricalRim(*results, section.radius)
        if len(stations) + len(flagged) > 8192:
            raise ValueError("The bounded cylinder rim exceeds its certified trace budget.")
        stations.update(flagged)
    raise ValueError("The natural rim could not be represented on both original supports.")
