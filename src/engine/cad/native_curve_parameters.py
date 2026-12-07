"""Recover and verify curve parameters for fixed native mesh constraints."""
import math


def closest_curve_parameter(gmsh, curve, point, *, maximum_projection_residual):
    """Invert projected XYZ, since some Gmsh builds return an invalid parameter.

    Returns the verified curve point, parameter, and distance from the input.
    ``maximum_projection_residual`` checks inversion, not how far a fixed input
    is allowed to move; the caller must separately bound that distance.
    """
    if (type(curve) is not int or curve <= 0 or len(point) != 3 or
            not all(math.isfinite(v) for v in point) or
            not math.isfinite(maximum_projection_residual) or maximum_projection_residual <= 0):
        raise ValueError('A native curve, finite XYZ and positive inversion bound are required.')
    projected, _ = gmsh.model.getClosestPoint(1, curve, list(point))
    if len(projected) != 3 or not all(math.isfinite(v) for v in projected):
        raise ValueError(f'Curve {curve} closest-point query returned invalid XYZ.')
    parameters = gmsh.model.getParametrization(1, curve, list(projected))
    lower, upper = gmsh.model.getParametrizationBounds(1, curve)
    if (len(parameters) != 1 or len(lower) != 1 or len(upper) != 1 or
            not all(math.isfinite(v) for v in (*parameters, *lower, *upper)) or lower[0] > upper[0]):
        raise ValueError(f'Curve {curve} inverse returned invalid parameter bounds.')
    parameter = max(float(lower[0]), min(float(upper[0]), float(parameters[0])))
    evaluated = list(map(float, gmsh.model.getValue(1, curve, [parameter])))
    if (len(evaluated) != 3 or not all(math.isfinite(v) for v in evaluated) or
            math.dist(projected, evaluated) > maximum_projection_residual):
        raise ValueError(f'Curve {curve} parameter-to-point backsubstitution failed.')
    return evaluated, parameter, math.dist(point, evaluated)
