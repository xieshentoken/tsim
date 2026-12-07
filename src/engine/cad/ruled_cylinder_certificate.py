"""Whole-span error bounds for a pcurve on a ruled B-spline and a cylinder."""

import math

from contact_bernstein import Q, component, derivative, multiply, outward, rational


def _lift_degree(polynomial, degree):
    if len(polynomial[0]) == degree + 1:
        return polynomial
    return multiply(polynomial, [[Q(1)] * (degree - len(polynomial[0]) + 2)])


def _plus(first, second):
    degree = max(len(first[0]), len(second[0])) - 1
    a, b = _lift_degree(first, degree), _lift_degree(second, degree)
    return [[x + y for x, y in zip(a[0], b[0])]]


def _scale(polynomial, factor):
    return [[value * factor for value in polynomial[0]]]


def _maximum_absolute(polynomial):
    return max(map(abs, polynomial[0]))


def _norm_upper(coordinates):
    squared = sum(value * value for value in coordinates)
    result = math.hypot(*(outward(abs(value), True) for value in coordinates))
    while rational(result) ** 2 < squared:
        result = math.nextafter(result, math.inf)
    return rational(result)


def _trig_series(angle, error_target):
    """Polynomial sine and cosine with a common absolute Taylor remainder."""
    extent = _maximum_absolute(angle)
    sine, cosine, power = [[Q(0)]], [[Q(1)]], [[Q(1)]]
    term_bound, order, factorial = extent, 0, 1
    while term_bound > error_target:
        order += 1
        factorial *= order
        power = multiply(power, angle)
        sign = -1 if (order // 2) % 2 else 1
        term = _scale(power, Q(sign, factorial))
        if order % 2:
            sine = _plus(sine, term)
        else:
            cosine = _plus(cosine, term)
        term_bound *= extent / (order + 1)
    return sine, cosine, term_bound


def certify_cylinder_pcurve(angle_controls, axial_controls, curve_controls, origin,
                            x_direction, y_direction, axis_direction, radius):
    """Bound the 3D curve's distance from a polynomial pcurve lifted to a cylinder.

    Angles are in radians. All control arrays share the same normalized parameter.
    Deviation is enforced over the entire segment via Bernstein bounds and a
    uniform Taylor remainder for sine and cosine.
    """
    if (not angle_controls or not axial_controls or not curve_controls
            or any(len(point) != 3 for point in curve_controls)):
        raise ValueError("Complete angle, axial and XYZ Bezier controls are required")
    frame = [tuple(map(rational, values)) for values in
             (origin, x_direction, y_direction, axis_direction)]
    radius = rational(radius)
    if radius <= 0 or any(len(values) != 3 for values in frame):
        raise ValueError("A positive radius and a 3D cylinder frame are required")

    angles = list(map(rational, angle_controls))
    center = (min(angles) + max(angles)) / 2
    offset = [[value - center for value in angles]]
    if abs(center) > 16 or _maximum_absolute(offset) > 1:
        raise ValueError("Use a local cylinder span with unwrapped angle controls")
    target = Q(1, 10**18)
    sin_center, cos_center, center_remainder = _trig_series([[center]], target)
    sin_offset, cos_offset, offset_remainder = _trig_series(offset, target)
    s, c = sin_center[0][0], cos_center[0][0]
    sine = _plus(_scale(cos_offset, s), _scale(sin_offset, c))
    cosine = _plus(_scale(cos_offset, c), _scale(sin_offset, -s))
    trig_remainder = 2 * center_remainder + (abs(s) + abs(c)) * offset_remainder

    axial = [list(map(rational, axial_controls))]
    residual_axes = []
    for i, (zero, x, y, direction) in enumerate(zip(*frame)):
        exact_linear = _plus([[zero]], _scale(axial, direction))
        radial = _scale(_plus(_scale(cosine, x), _scale(sine, y)), radius)
        curve = [[-rational(point[i]) for point in curve_controls]]
        residual = _maximum_absolute(_plus(_plus(exact_linear, radial), curve))
        residual_axes.append(residual + radius * (abs(x) + abs(y)) * trig_remainder)
    return outward(_norm_upper(residual_axes), True)


def certify_segment(surface, v_limits, u_controls, cylinder_origin, cylinder_axis,
                    cylinder_radius, curve_controls=None, *, v_controls=None):
    """Certify a single Bezier segment on a knot span of a non-rational ruled surface.

    Controls of all supplied curves use the same normalized segment parameter.
    The second pcurve coordinate defaults to an exact linear V parameter. If the
    stored V controls are supplied, include their deviation in the distance bounds.
    The resulting bounds apply to the supplied geometry, including binary64 rounding.
    """
    if surface.degree[0] != 1 or surface.count[0] != 2:
        raise ValueError("A single affine U span is required")
    v0, v1 = map(rational, v_limits)
    if v0 >= v1 or not u_controls:
        raise ValueError("A nonempty pcurve on an increasing V span is required")
    u0, u1 = surface.knots[0][1], surface.knots[0][2]
    patches = list(surface.bezier((u0, u1, v0, v1)))
    if len(patches) != 1:
        raise ValueError("The segment must lie within one source V knot span")
    _, controls = patches[0]
    if any(pole[3] != 1 for row in controls for pole in row):
        raise ValueError("The source support must be non-rational")
    u_parameters = [rational(value) for value in u_controls]
    if not all(u0 <= value <= u1 for value in u_parameters):
        raise ValueError("The pcurve control hull leaves the ruled support")
    normalized_u = [[(value - u0) / (u1 - u0) for value in u_parameters]]

    lifted = []
    for axis in range(3):
        low, high = component(controls, axis)
        displacement = [[b - a for a, b in zip(low, high)]]
        lifted.append(_plus([low], multiply(normalized_u, displacement)))

    v_drift = Q(0)
    if v_controls is not None:
        v_parameters = [rational(value) for value in v_controls]
        degree = len(u_parameters) - 1
        if (degree < 1 or len(v_parameters) != degree + 1
                or not all(v0 <= value <= v1 for value in v_parameters)):
            raise ValueError("The stored V controls must share the pcurve degree and stay inside the span")
        difference = max(abs(value - (v0 + (v1 - v0) * Q(i, degree)))
                         for i, value in enumerate(v_parameters))
        speed = _norm_upper([max((abs(value) for row in derivative(component(controls, axis), 1)
                                  for value in row), default=Q(0)) / (v1 - v0) for axis in range(3)])
        v_drift = difference * speed

    origin = tuple(map(rational, cylinder_origin))
    direction = tuple(map(rational, cylinder_axis))
    radius = rational(cylinder_radius)
    axis_norm_squared = sum(value * value for value in direction)
    if radius <= 0 or axis_norm_squared <= 0 or len(origin) != 3 or len(direction) != 3:
        raise ValueError("A cylinder requires a finite 3D origin, direction and positive radius")
    relative = [_plus(value, [[-offset]]) for value, offset in zip(lifted, origin)]
    radial_squared, axial = [[Q(0)]], [[Q(0)]]
    for value, coefficient in zip(relative, direction):
        radial_squared = _plus(radial_squared, multiply(value, value))
        axial = _plus(axial, _scale(value, coefficient))
    radial_squared = _plus(radial_squared, _scale(multiply(axial, axial), -1 / axis_norm_squared))
    residual = _maximum_absolute(_plus(radial_squared, [[-radius * radius]]))
    radius_sum_lower = max(radius, 2 * radius - residual / radius)
    bound = {
        "linearVSquaredRadialResidualUpperMm2": outward(residual, True),
        "storedVLiftDriftUpperMm": outward(v_drift, True),
        "distanceToCylinderUpperMm": outward(residual / radius_sum_lower + v_drift, True),
    }
    if curve_controls is not None:
        if not curve_controls or any(len(point) != 3 for point in curve_controls):
            raise ValueError("The 3D curve requires nonempty XYZ control points")
        residual_axes = []
        for axis, lifted_axis in enumerate(lifted):
            curve_axis = [[rational(point[axis]) for point in curve_controls]]
            residual_axes.append(_maximum_absolute(_plus(curve_axis, _scale(lifted_axis, -1))))
        bound["curveToStoredPcurveUpperMm"] = outward(_norm_upper(residual_axes) + v_drift, True)
    return bound
