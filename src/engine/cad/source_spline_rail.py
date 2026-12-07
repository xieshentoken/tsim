"""Compare two original clamped B-spline support curves on a shared edge."""

from OCP.BRep import BRep_Tool
from OCP.Geom import Geom_BSplineSurface
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_Line, Geom2d_TrimmedCurve
from OCP.Standard import Standard_Failure

from contact_bernstein import rational


def constant_trim_coordinate(face, edge):
    curve = BRep_Tool.CurveOnSurface_s(edge, face, *BRep_Tool.Range_s(edge, face))
    if isinstance(curve, Geom2d_TrimmedCurve):
        curve = curve.BasisCurve()
    if isinstance(curve, Geom2d_Line):
        return next(((axis, value) for axis, value in enumerate(curve.Location().Coord())
                     if curve.Direction().Coord()[axis] == 0), None)
    if isinstance(curve, Geom2d_BSplineCurve) and not curve.IsPeriodic() and not curve.IsRational():
        poles = [curve.Pole(i).Coord() for i in range(1, curve.NbPoles() + 1)]
        return next(((axis, value) for axis, value in enumerate(poles[0])
                     if all(p[axis] == value for p in poles)), None)
    return None


def _rail(face, edge):
    surface = BRep_Tool.Surface_s(face)
    if not isinstance(surface, Geom_BSplineSurface) or surface.IsUPeriodic() or surface.IsVPeriodic():
        return None
    coordinate = constant_trim_coordinate(face, edge)
    if coordinate is None:
        return None
    axis, value = coordinate
    if axis == 0:
        fixed_knots, fixed_mult, fixed_degree, fixed_count = surface.UKnot, surface.UMultiplicity, surface.UDegree(), surface.NbUKnots()
        knots, mult, degree, count = surface.VKnot, surface.VMultiplicity, surface.VDegree(), surface.NbVKnots()
        last_pole, size = surface.NbUPoles(), surface.NbVPoles()
    else:
        fixed_knots, fixed_mult, fixed_degree, fixed_count = surface.VKnot, surface.VMultiplicity, surface.VDegree(), surface.NbVKnots()
        knots, mult, degree, count = surface.UKnot, surface.UMultiplicity, surface.UDegree(), surface.NbUKnots()
        last_pole, size = surface.NbVPoles(), surface.NbUPoles()
    if value == fixed_knots(1) and fixed_mult(1) == fixed_degree + 1:
        fixed_pole = 1
    elif value == fixed_knots(fixed_count) and fixed_mult(fixed_count) == fixed_degree + 1:
        fixed_pole = last_pole
    else:
        return None
    first, span = rational(knots(1)), rational(knots(count)) - rational(knots(1))
    if span <= 0:
        return None
    parameters = tuple(((rational(knots(i)) - first) / span, mult(i)) for i in range(1, count + 1))
    grid = [(fixed_pole, i) if axis == 0 else (i, fixed_pole) for i in range(1, size + 1)]
    controls = tuple((tuple(map(rational, surface.Pole(i, j).Coord())), rational(surface.Weight(i, j))) for i, j in grid)
    if any(weight <= 0 for _, weight in controls):
        return None
    return degree, parameters, controls


def _normalized(controls):
    reference = controls[0][1]
    return tuple((point, weight / reference) for point, weight in controls)


def matching_spline_rail(first, second, edge):
    """Certify equal full rails, allowing affine parameter normalization and reversal."""
    try:
        if BRep_Tool.Degenerated_s(edge):
            return None
        a, b = _rail(first, edge), _rail(second, edge)
    except (ValueError, RuntimeError, Standard_Failure):
        return None
    if a is None or b is None or a[0] != b[0]:
        return None
    if a[1] == b[1] and _normalized(a[2]) == _normalized(b[2]):
        return "same"
    if (a[1] == tuple((1 - knot, multiplicity) for knot, multiplicity in reversed(b[1]))
            and _normalized(a[2]) == _normalized(tuple(reversed(b[2])))):
        return "reversed"
    return None
