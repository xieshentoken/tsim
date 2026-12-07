"""Approximate the centre of two native face traces without resampling their topology."""
from OCP.Adaptor3d import Adaptor3d_CurveOnSurface
from OCP.Geom import Geom_BSplineCurve
from OCP.GeomAbs import GeomAbs_BSplineCurve
from OCP.collections import Array1_double, Array1_gp_Pnt, Array1_int
from OCP.gp import gp_Pnt, gp_Vec

_MAX_SEGMENTS = 1024


def trace_breakpoints(trims, first, last, spacing):
    boundaries = {first, last}
    for trim in trims:
        if trim.pcurve.GetType() != GeomAbs_BSplineCurve:
            continue
        spline = trim.pcurve.BSpline()
        boundaries.update(spline.Knot(i) for i in range(1, spline.NbKnots() + 1)
                          if first < spline.Knot(i) < last)
    # The STEP writer emits twelve significant digits. Near-coincident knots
    # from two different trims must still be distinct at that precision.
    separated = [first]
    for parameter in sorted(boundaries)[1:-1]:
        if parameter - separated[-1] > spacing and last - parameter > spacing:
            separated.append(parameter)
    separated.append(last)
    return separated


def bezier_value(controls, fraction):
    rest = 1 - fraction
    weights = (rest ** 3, 3 * fraction * rest ** 2, 3 * rest * fraction ** 2, fraction ** 3)
    coordinate_rows = zip(*(point.Coord() for point in controls))
    return gp_Pnt(*(sum(weight * value for weight, value in zip(weights, row)) for row in coordinate_rows))


def blended_lift(trims, first, last, tolerance):
    """Build an adaptive cubic spline from both source traces and their tangents."""
    spacing = max(abs(first), abs(last), last - first) * 2e-12
    lifts = [Adaptor3d_CurveOnSurface(trim.pcurve, trim.adaptor) for trim in trims]
    sampled = {}
    segments = []

    def center(parameter):
        if parameter not in sampled:
            a, b, da, db = gp_Pnt(), gp_Pnt(), gp_Vec(), gp_Vec()
            lifts[0].D1(parameter, a, da)
            lifts[1].D1(parameter, b, db)
            sampled[parameter] = (a.Translated(gp_Vec(a, b).Multiplied(.5)), da.Added(db).Multiplied(.5))
        return sampled[parameter]

    def fit(left, right, depth):
        start, tangent_start = center(left)
        end, tangent_end = center(right)
        step = (right - left) / 3
        controls = (start, start.Translated(tangent_start.Multiplied(step)),
                    end.Translated(tangent_end.Multiplied(-step)), end)
        for fraction in (.25, .5, .75):
            target, _ = center(left + (right - left) * fraction)
            if bezier_value(controls, fraction).Distance(target) > tolerance / 40:
                midpoint = left + (right - left) / 2
                return (depth < 20 and midpoint - left > spacing and right - midpoint > spacing and
                        fit(left, midpoint, depth + 1) and fit(midpoint, right, depth + 1))
        segments.append((left, controls))
        return len(segments) <= _MAX_SEGMENTS

    parameters = trace_breakpoints(trims, first, last, spacing)
    if not all(fit(left, right, 0) for left, right in zip(parameters, parameters[1:])):
        return None
    count = len(segments)
    poles = Array1_gp_Pnt(1, 3 * count + 1)
    knots, multiplicities = Array1_double(1, count + 1), Array1_int(1, count + 1)
    for i, (parameter, controls) in enumerate(segments, 1):
        knots.SetValue(i, parameter)
        multiplicities.SetValue(i, 4 if i == 1 else 3)
        for j, point in enumerate(controls[:3], 1):
            poles.SetValue(3 * (i - 1) + j, point)
    knots.SetValue(count + 1, last)
    multiplicities.SetValue(count + 1, 4)
    poles.SetValue(3 * count + 1, segments[-1][1][-1])
    return Geom_BSplineCurve(poles, knots, multiplicities, 3)
