"""Build and check a C0 support from matching first U spans of two source faces."""

from OCP.BRep import BRep_Tool
from OCP.Geom import Geom_BSplineSurface
from OCP.collections import Array1_double, Array1_int, Array2_double, Array2_gp_Pnt
from OCP.gp import gp_Pnt

from contact_bernstein import RationalSurface, component, multiply, outward, subtract
from contact_curved_patch import sqrt_bounds
from source_spline_rail import constant_trim_coordinate


def join_complete_supports(first, second, edge, direction):
    """Join complete clamped U wings by an exact control-net permutation.

    Unlike ``join_first_spans``, no source U span is discarded. Only exact
    stored weights and knot transformations are accepted; a close rail or a
    trim within edge tolerance is insufficient. Trim containment, material
    ownership and whole-pair coverage remain separate obligations.
    """
    if direction not in ("same", "reversed"):
        return None
    surfaces = [BRep_Tool.Surface_s(face) for face in (first, second)]
    if any(not isinstance(s, Geom_BSplineSurface) or s.IsUPeriodic() or s.IsVPeriodic()
           for s in surfaces):
        return None
    a, b = surfaces
    degree = a.UDegree(), a.VDegree()
    if any((s.UDegree(), s.VDegree()) != degree or
           s.UKnot(1) != 0 or s.VKnot(1) != 0 or s.VKnot(s.NbVKnots()) != 1 or
           s.UMultiplicity(1) != degree[0] + 1 or
           s.UMultiplicity(s.NbUKnots()) != degree[0] + 1 or
           s.VMultiplicity(1) != degree[1] + 1 or
           s.VMultiplicity(s.NbVKnots()) != degree[1] + 1 or
           constant_trim_coordinate(face, edge) != (0, 0)
           for face, s in zip((first, second), surfaces, strict=True)):
        return None
    left_v = [(a.VKnot(i), a.VMultiplicity(i)) for i in range(1, a.NbVKnots() + 1)]
    if direction == "reversed":
        from contact_bernstein import rational
        reflected = [(1 - rational(k), m) for k, m in reversed(left_v)]
        left_v = [(float(k), m) for k, m in reflected]
        if any(rational(k) != exact for (k, _), (exact, _) in zip(left_v, reflected, strict=True)):
            return None
    right_v = [(b.VKnot(i), b.VMultiplicity(i)) for i in range(1, b.NbVKnots() + 1)]
    if left_v != right_v:
        return None
    rows = lambda s: [[(s.Pole(i, j).Coord(), s.Weight(i, j))
                       for j in range(1, s.NbVPoles() + 1)]
                      for i in range(1, s.NbUPoles() + 1)]
    left, right = list(reversed(rows(a))), rows(b)
    if direction == "reversed":
        left = [list(reversed(row)) for row in left]
    if left[-1] != right[0] or any(w <= 0 for row in left + right for _, w in row):
        return None
    net = left + right[1:]
    points = Array2_gp_Pnt(1, len(net), 1, len(net[0]))
    weights = Array2_double(1, len(net), 1, len(net[0]))
    for i, row in enumerate(net, 1):
        for j, (point, weight) in enumerate(row, 1):
            points.SetValue(i, j, gp_Pnt(*point))
            weights.SetValue(i, j, weight)
    uknots = [(-a.UKnot(i), a.UMultiplicity(i)) for i in range(a.NbUKnots(), 0, -1)]
    uknots[-1] = (0., degree[0])
    uknots.extend((b.UKnot(i), b.UMultiplicity(i)) for i in range(2, b.NbUKnots() + 1))

    def arrays(values):
        knots, counts = Array1_double(1, len(values)), Array1_int(1, len(values))
        for i, (knot, count) in enumerate(values, 1):
            knots.SetValue(i, knot)
            counts.SetValue(i, count)
        return knots, counts

    uk, um = arrays(uknots)
    vk, vm = arrays(right_v)
    joined = Geom_BSplineSurface(points, weights, uk, vk, um, vm, *degree)
    # Construction uses only sign changes, exact V reflection and copying.
    # Returning zero is a complete-support identity, not a sampled estimate.
    return joined, [0., 0.]


def join_first_spans(first, second, edge, direction):
    """Return a joined surface and whole-span rounding bounds for the native input.

    The caller has matched the full rails. This only builds the two supporting
    spans. Original trim inclusion and the signed gap need their own proofs.
    """
    if direction not in ("same", "reversed"):
        return None
    surfaces = [BRep_Tool.Surface_s(face) for face in (first, second)]
    if any(not isinstance(surface, Geom_BSplineSurface) or surface.NbVKnots() != 2
           for surface in surfaces):
        return None
    degree = surfaces[0].UDegree(), surfaces[0].VDegree()
    if (any((s.UDegree(), s.VDegree()) != degree for s in surfaces) or
            any(s.IsUPeriodic() or s.IsVPeriodic() for s in surfaces)):
        return None
    nets = []
    for face, surface in zip((first, second), surfaces, strict=True):
        start, stop = surface.UKnot(1), surface.UKnot(2)
        if constant_trim_coordinate(face, edge) != (0, start):
            return None
        patch, = RationalSurface(surface).bezier((start, stop, surface.VKnot(1), surface.VKnot(2)))
        nets.append(patch[1])

    left = list(reversed(nets[0]))
    if direction == "reversed":
        left = [list(reversed(row)) for row in left]
    factor = left[-1][0][3] / nets[1][0][0][3]
    right = [[tuple(v * factor for v in point) for point in row] for row in nets[1]]
    if left[-1] != right[0]:
        return None
    surface = _surface(left + right[1:], degree)
    stored = RationalSurface(surface)
    errors = []
    for original, window in zip((left, right), ((-1, 0, 0, 1), (0, 1, 0, 1)), strict=True):
        patch, = stored.bezier(window)
        errors.append(_span_deviation(original, patch[1]))
    return surface, errors


def _surface(net, degree):
    length, width = len(net), len(net[0])
    points, weights = Array2_gp_Pnt(1, length, 1, width), Array2_double(1, length, 1, width)
    for i, row in enumerate(net, 1):
        for j, (x, y, z, weight) in enumerate(row, 1):
            points.SetValue(i, j, gp_Pnt(float(x / weight), float(y / weight), float(z / weight)))
            weights.SetValue(i, j, float(weight))
    du, dv = degree
    uk, vk = Array1_double(1, 3), Array1_double(1, 2)
    um, vm = Array1_int(1, 3), Array1_int(1, 2)
    for i, (knot, count) in enumerate(((-1., du + 1), (0., du), (1., du + 1)), 1):
        uk.SetValue(i, knot)
        um.SetValue(i, count)
    for i, knot in enumerate((0., 1.), 1):
        vk.SetValue(i, knot)
        vm.SetValue(i, dv + 1)
    return Geom_BSplineSurface(points, weights, uk, vk, um, vm, du, dv)


def _span_deviation(original, rounded):
    w1, w2 = component(original, 3), component(rounded, 3)
    denominator = min(v for row in w1 for v in row) * min(v for row in w2 for v in row)
    if denominator <= 0:
        raise ValueError("Joined spline supports require strictly positive weights.")
    errors = []
    for axis in range(3):
        residual = subtract(multiply(component(original, axis), w2), multiply(component(rounded, axis), w1))
        errors.append(max(abs(v) for row in residual for v in row) / denominator)
    _, upper = sqrt_bounds(sum(error * error for error in errors))
    return outward(upper, True)
