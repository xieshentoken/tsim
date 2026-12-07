"""Continuous graph metric and bounded normal pairing for certified gas coupons.

These calculations require a separately certified complete graph, trim and
source-occupancy tube. They do not turn point samples into a face certificate.
"""
from fractions import Fraction as Q
import math
from contact_bernstein import derivative, multiply, outward, rational_derivative, subtract


def sqrt_bound(value, upper=False):
    """Directed binary64 square root, with the final inequality checked exactly."""
    if value < 0:
        raise ValueError('A graph metric cannot have a negative square.')
    result = math.sqrt(float(value))
    direction = math.inf if upper else -math.inf
    while (Q(result)**2 < value) if upper else (Q(result)**2 > value):
        result = math.nextafter(result, direction)
    return result


def _ratio_bounds(numerator, denominator):
    if len(numerator) != len(denominator) or any(len(a) != len(b) for a, b in zip(numerator, denominator)):
        raise ValueError('A graph-ratio certificate requires matching complete Bernstein degrees.')
    pairs = [(a, b) for nr, dr in zip(numerator, denominator) for a, b in zip(nr, dr)]
    if all(b < 0 for _, b in pairs):
        pairs = [(-a, -b) for a, b in pairs]
    if any(b <= 0 for _, b in pairs):
        raise ValueError('The complete graph Jacobian lacks a same-sign Bernstein denominator.')
    values = [a/b for a, b in pairs]
    return min(values), max(values)


def graph_metric(surface, rectangle):
    """Exact slope enclosures over every native span in a source UV rectangle."""
    bounds = [[], []]
    for _, controls in surface.bezier(rectangle):
        xu, xv = (rational_derivative(controls, 0, direction) for direction in (0, 1))
        yu, yv = (rational_derivative(controls, 1, direction) for direction in (0, 1))
        zu, zv = (rational_derivative(controls, 2, direction) for direction in (0, 1))
        determinant = subtract(multiply(yu, zv), multiply(yv, zu))
        bounds[0].append(_ratio_bounds(subtract(multiply(xu, zv), multiply(xv, zu)), determinant))
        bounds[1].append(_ratio_bounds(subtract(multiply(yu, xv), multiply(yv, xu)), determinant))
    if not all(bounds):
        raise ValueError('The requested source graph has no complete native knot span.')
    gradients = [(min(v[0] for v in axis), max(v[1] for v in axis)) for axis in bounds]
    squares = [(Q(0) if lo <= 0 <= hi else min(lo*lo, hi*hi), max(lo*lo, hi*hi)) for lo, hi in gradients]
    return {'gradientFractionBounds': gradients, 'squaredMetricFractionBounds': [1+sum(q[j] for q in squares) for j in (0, 1)]}


def metric_evidence(metric, projected_area_mm2):
    area = Q(projected_area_mm2)
    if area <= 0:
        raise ValueError('A finite source patch needs positive projected area.')
    squared = metric['squaredMetricFractionBounds']
    return {'graphGradientBounds': [[outward(lo), outward(hi, True)] for lo, hi in metric['gradientFractionBounds']],
            'surfaceMetricBounds': [sqrt_bound(squared[0]), sqrt_bound(squared[1], True)],
            'actualFullPatchAreaBoundsMm2': [sqrt_bound(area*area*squared[0]), sqrt_bound(area*area*squared[1], True)],
            'method': 'exact rational Bernstein graph-derivative coefficient ratios; exact directed-square-root inequality'}


def _product(a, b):
    values = [x*y for x in a for y in b]
    return min(values), max(values)


def graph_hessian(surface, rectangle):
    """Exact enclosing second physical Y/Z derivatives of the source X graph."""
    collected = [[], [], [], []]
    for _, controls in surface.bezier(rectangle):
        if len(controls) > 4 or len(controls[0]) > 4:
            raise ValueError('The bounded normal-injectivity experiment supports source degrees at most three.')
        xu, xv = (rational_derivative(controls, 0, d) for d in (0, 1))
        yu, yv = (rational_derivative(controls, 1, d) for d in (0, 1))
        zu, zv = (rational_derivative(controls, 2, d) for d in (0, 1))
        determinant = subtract(multiply(yu, zv), multiply(yv, zu))
        denominator = multiply(multiply(determinant, determinant), determinant)
        dvalues = [v for row in denominator for v in row]
        if min(dvalues) <= 0 <= max(dvalues):
            raise ValueError('The complete graph Hessian has an unresolved source Jacobian sign.')
        weights = [p[3] for row in controls for p in row]
        if min(weights) <= 0:
            raise ValueError('The source Hessian needs positive rational weights.')
        weight_squared = (min(weights)**2, max(weights)**2)
        numerators = [subtract(multiply(xu, zv), multiply(xv, zu)),
                      subtract(multiply(yu, xv), multiply(yv, xu))]
        for axis, numerator in enumerate(numerators):
            pu, pv = [subtract(multiply(derivative(numerator, d), determinant),
                               multiply(numerator, derivative(determinant, d))) for d in (0, 1)]
            second = [subtract(multiply(pu, zv), multiply(pv, zu)),
                      subtract(multiply(yu, pv), multiply(yv, pu))]
            for direction, values in enumerate(second):
                coefficients = [v for row in values for v in row]
                scaled = _product((min(coefficients), max(coefficients)), weight_squared)
                ratios = [a/b for a in scaled for b in (min(dvalues), max(dvalues))]
                collected[axis*2+direction].append((min(ratios), max(ratios)))
    if not all(collected):
        raise ValueError('The source Hessian has no complete native knot span.')
    intervals = [(min(v[0] for v in axis), max(v[1] for v in axis)) for axis in collected]
    norm_squared = sum(max(abs(lo), abs(hi))**2 for lo, hi in intervals)
    return {'hessianFractionBoundsPerMm': intervals, 'frobeniusSquaredFractionBoundPerMm2': norm_squared}


def normal_map_injectivity(hessian, maximum_x_separation_mm):
    """Strict convexity of distance-to-graph excludes crossing source normals.

    The half-Hessian of squared distance to a fixed target is
    I+p*p^T+(leftX-targetX)*H(leftX). Its least eigenvalue is positive if
    the complete X-separation times the complete graph-Hessian norm is <1.
    A separately proven transverse, unique cover crossing completes pairing.
    """
    span = Q(maximum_x_separation_mm)
    if span < 0:
        raise ValueError('The complete source X separation must be nonnegative.')
    squared = span*span*hessian['frobeniusSquaredFractionBoundPerMm2']
    return {'passed': squared < 1,
            'graphHessianBoundsPerMm': [[outward(lo), outward(hi, True)] for lo, hi in hessian['hessianFractionBoundsPerMm']],
            'maximumGraphHessianFrobeniusPerMm': sqrt_bound(hessian['frobeniusSquaredFractionBoundPerMm2'], True),
            'maximumXSeparationMm': outward(span, True),
            'squaredCurvatureTimesXSpanBound': outward(squared, True),
            'minimumHalfSquaredDistanceHessianEigenvalue': outward(1-Q(sqrt_bound(squared, True))),
            'method': 'complete exact-Bernstein graph Hessian; strict convexity of squared distance over a convex YZ graph footprint',
            'precondition': 'Complete graph/trim over a convex YZ footprint, complete X-range bound, and separately certified unique transverse normal intersection with the cover.'}


def isothermal_variational_bounds(metrics, column_conductance_bounds):
    """Bounds on full 3D continuum conductance, not just independent columns.

    Cauchy-Schwarz along X gives the lower bound. The admissible trial
    T=(rightX-x)/gap gives the upper bound by the Dirichlet principle.
    """
    lo, hi = map(Q, column_conductance_bounds)
    if not metrics or not 0 < lo <= hi:
        raise ValueError('A positive certified column interval and complete source metrics are required.')
    squared_slope = sum(max(abs(v) for metric in metrics for v in metric['gradientFractionBounds'][axis])**2 for axis in (0, 1))
    return {'conductanceBoundsWPerK': [outward(lo), outward(hi*(1+squared_slope), True)],
            'maximum3DConductanceOverExactColumnModel': outward(1+squared_slope, True),
            'boundaryConditions': 'Both complete source surfaces isothermal, unit temperature difference; vertical finite-coupon sidewalls insulated; isotropic constant gas conductivity.',
            'method': 'Continuous Cauchy-Schwarz column lower bound and Dirichlet energy upper bound using the complete graph-slope enclosure.',
            'limitation': 'This scalar conductance enclosure does not bound a contact operator under arbitrary nonuniform temperature traces.'}


def _normal_pairing_projection(left, right):
    a, b = left['gradientFractionBounds'], right['gradientFractionBounds']
    products = [_product(x, y) for x, y in zip(a, b)]
    denominator = [1+sum(q[j] for q in products) for j in (0, 1)]
    self_products = [_product(x, y) for x, y in zip(a, a)]
    if denominator[0] <= 0 or 1+sum(q[0] for q in self_products) <= 0:
        raise ValueError('A normal ray may reverse its crossing of a source graph.')
    return denominator, left['squaredMetricFractionBounds'], a


def normal_gap_factors(left, right):
    """Bound the thickness and YZ displacement per unit axial gap, including at zero."""
    denominator, squared, gradient = _normal_pairing_projection(left, right)
    return {
        'normalThicknessPerAxialGap': [sqrt_bound(squared[0]/denominator[1]**2),
                                      sqrt_bound(squared[1]/denominator[0]**2, True)],
        'maximumYzRayShiftPerAxialGap': [outward(max(abs(v) for v in axis)/denominator[0], True)
                                        for axis in gradient],
    }


def normal_pairing(left, right, gap_bounds_mm, square_side_mm):
    """Bound shell-normal rays inside an inset of an already certified YZ tube.

    For graph slopes pA and the mean pB along a ray,
    t=g*sqrt(1+|pA|²)/(1+pA.pB). The inset prevents a normal ray from leaving
    the finite source-certified vertical tube through a side edge.
    """
    denominator, squared, a = _normal_pairing_projection(left, right)
    lo, hi = map(Q, gap_bounds_mm)
    side = Q(square_side_mm)
    if not 0 < lo <= hi or side <= 0:
        raise ValueError('Normal pairing needs a continuously positive gap and finite positive square.')
    thickness = [sqrt_bound(lo*lo*squared[0]/denominator[1]**2), sqrt_bound(hi*hi*squared[1]/denominator[0]**2, True)]
    shifts = [hi*max(abs(v) for v in q)/denominator[0] for q in a]
    if any(2*v >= side for v in shifts):
        raise ValueError('No nonempty normal-pairing core remains inside the certified source tube.')
    core_area = math.prod(side-2*v for v in shifts)
    return {'definition': 'source-shell positive-X unit-normal distance to the cover graph; mean-value graph-derivative enclosure',
            'normalThicknessBoundsMm': thickness,
            'meanValueDenominatorBounds': [outward(denominator[0]), outward(denominator[1], True)],
            'maximumAbsoluteYzNormalRayShiftMm': [outward(v, True) for v in shifts],
            'requiredInsetPerSideMm': [outward(v, True) for v in shifts],
            'certifiedCoreProjectedAreaMm2': outward(core_area),
            'uncoveredEdgeProjectedAreaMm2': outward(side*side-core_area, True),
            'normalPairingFullOriginalSquareCertified': all(v == 0 for v in shifts),
            'precondition': 'Complete source graph/trim/ownership and other-body exclusion for the original convex vertical gas tube.',
            'reason': 'The inset keeps the complete normal ray inside the finite certified gas tube. Edge strips remain explicitly uncovered.'}
