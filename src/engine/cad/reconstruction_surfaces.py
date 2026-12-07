"""Refit a native support against every edge of its original trim loop."""
from bisect import bisect_right
from collections import defaultdict
from dataclasses import replace
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepTools import BRepTools
from OCP.Geom import (
    Geom_BSplineSurface, Geom_ConicalSurface, Geom_CylindricalSurface, Geom_Plane,
    Geom_RectangularTrimmedSurface, Geom_SphericalSurface, Geom_ToroidalSurface,
)
from OCP.GeomAdaptor import GeomAdaptor_Surface
from OCP.GeomConvert import GeomConvert
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt2d, gp_Vec
from OCP.math import math_Gauss, math_Matrix, math_Vector

from reconstruction_curves import (
    BoundaryError, NATIVE_ERRORS, closest_uv, deviation, edge_range, fit_trim, interval_samples,
    refined_projection_parameters,
)


def knots(count, knot, multiplicity):
    return [knot(index) for index in range(1, count + 1) for _ in range(multiplicity(index))]


def basis(sequence, degree, value):
    """Nonzero clamped B-spline basis functions, indexed by native pole number."""
    limit = len(sequence) - degree - 2
    if value < sequence[degree] - 1e-10 or value > sequence[limit + 1] + 1e-10:
        raise BoundaryError("A boundary projection leaves the original support domain.")
    value = min(max(value, sequence[degree]), sequence[limit + 1])
    span = min(bisect_right(sequence, value) - 1, limit)
    coefficients = [1.] + [0.] * degree
    for order in range(1, degree + 1):
        carry = 0.
        for j in range(order):
            left = value - sequence[span - order + j + 1]
            right = sequence[span + j + 1] - value
            term = coefficients[j] / (left + right)
            coefficients[j] = carry + right * term
            carry = left * term
        coefficients[order] = carry
    return [(i, coefficient) for i, coefficient in enumerate(coefficients, span - degree + 1)
            if coefficient > 1e-14]


def coefficients(surface, u_basis, v_basis, u, v):
    entries = [(i, j, weight_u * weight_v * surface.Weight(i, j))
               for i, weight_u in basis(u_basis, surface.UDegree(), u)
               for j, weight_v in basis(v_basis, surface.VDegree(), v)]
    denominator = math.fsum(weight for _, _, weight in entries)
    return [((i, j), weight / denominator) for i, j, weight in entries]


def corrections(observations, damping):
    """Least-squares pole translations with minimum-norm regularization."""
    poles = sorted({pole for row, _, _ in observations for pole, _ in row})
    if not poles or len(poles) > 512:
        raise BoundaryError("The native correction exceeds the supported local control-net size.")
    coordinate = {pole: index for index, pole in enumerate(poles, 1)}
    normal, axes = defaultdict(float), [defaultdict(float) for _ in range(3)]
    for entries, target, weight in observations:
        row = [(coordinate[pole], coefficient * weight) for pole, coefficient in entries]
        for i, a in row:
            for j, b in row:
                normal[i, j] += a * b
            for axis, component in zip(axes, target):
                axis[i] += a * component * weight

    size = len(poles)
    matrix = math_Matrix(1, size, 1, size, 0.)
    regularization = max(normal[i, i] for i in range(1, size + 1)) * damping
    for i in range(1, size + 1):
        normal[i, i] += regularization
    for (i, j), value in normal.items():
        matrix.Set(i, i, j, j, math_Matrix(1, 1, 1, 1, value))
    system = math_Gauss(matrix)
    if not system.IsDone():
        raise BoundaryError("The original support control net does not determine a stable correction.")
    solution = []
    for axis in axes:
        rhs, answer = math_Vector(1, size, 0.), math_Vector(1, size, 0.)
        for i, value in axis.items():
            rhs.Set(i, i, math_Vector(1, 1, value))
        system.Solve(rhs, answer)
        solution.append([answer.Value(i) for i in range(1, size + 1)])
    return dict(zip(poles, (gp_Vec(*vector) for vector in zip(*solution))))


def support_basis(original, domain):
    u0, u1, v0, v1 = domain
    if isinstance(original, Geom_BSplineSurface) and not (original.IsUPeriodic() or original.IsVPeriodic()):
        return original.Copy(), False
    if isinstance(original, (Geom_Plane, Geom_ConicalSurface, Geom_CylindricalSurface,
                             Geom_SphericalSurface, Geom_ToroidalSurface)):
        if ((original.IsUPeriodic() and u1 - u0 >= original.UPeriod()) or
                (original.IsVPeriodic() and v1 - v0 >= original.VPeriod())):
            raise BoundaryError("A full periodic trim needs both native seam branches.")
        bounded = Geom_RectangularTrimmedSurface(original, u0, u1, v0, v1)
        surface = GeomConvert.SurfaceToBSplineSurface_s(bounded)
        return surface, not isinstance(original, Geom_Plane)
    raise BoundaryError("The unreconciled support has no supported local B-spline representation.")


def refine_basis(surface, domain, span_limit):
    if surface.NbUPoles() * surface.NbVPoles() <= 64:
        surface.IncreaseDegree(max(3, surface.UDegree()), max(3, surface.VDegree()))
    directions = ((surface.NbUKnots(), surface.UKnot, surface.InsertUKnot, domain[:2]),
                  (surface.NbVKnots(), surface.VKnot, surface.InsertVKnot, domain[2:]))
    for count, knot, insert, (minimum, maximum) in directions:
        values = [knot(i) for i in range(1, count + 1)]
        spans = [(max(a, minimum), min(b, maximum)) for a, b in zip(values, values[1:])
                 if min(b, maximum) > max(a, minimum)]
        spans.sort(key=lambda span: span[1] - span[0], reverse=True)
        for start, end in spans[:span_limit]:
            insert((start + end) / 2, 1, 1e-12)


def fit_support(original, domain, relations, *, refinement, preserve_boundaries=False, restrict_domain=False):
    surface, remap_uv = support_basis(original, domain)
    if restrict_domain and isinstance(original, Geom_BSplineSurface):
        # Exact segmentation removes controls outside the trimmed face; the
        # fit keeps the previous UV coordinate system within its active domain.
        limits = tuple(max(a, b) if i % 2 == 0 else min(a, b)
                       for i, (a, b) in enumerate(zip(domain, surface.Bounds())))
        if limits != surface.Bounds():
            surface.Segment(*limits, 1e-12, 1e-12)
    if refinement:
        # Degree elevation and knot insertion preserve the original support.
        # Use the active trim domain for the localized second refinement.
        refine_basis(surface, domain if refinement == 2 else surface.Bounds(), 2 + (refinement == 2))
    projector = ShapeAnalysis_Surface(surface) if remap_uv else None
    u_basis = knots(surface.NbUKnots(), surface.UKnot, surface.UMultiplicity)
    v_basis = knots(surface.NbVKnots(), surface.VKnot, surface.VMultiplicity)
    minimum = min(trim.fit_limit(edge) for edge, trim in relations)
    observations, residual, fixed_boundaries = [], 0., 0
    u0, u1, v0, v1 = surface.Bounds()
    old_u0, old_u1, old_v0, old_v1 = domain if remap_uv else (u0, u1, v0, v1)
    for edge, trim in relations:
        adaptor, first, last = edge_range(edge)
        tolerance = trim.fit_limit(edge)
        fixed = preserve_boundaries and deviation(adaptor, trim.pcurve, trim.adaptor) < tolerance
        fixed_boundaries += fixed
        if refinement == 2:
            curve = BRep_Tool.Curve_s(edge, first, last)
            parameters = refined_projection_parameters(curve, trim, first, last)
        else:
            parameters = interval_samples(first, last, 97 if refinement else 49)
        for t in parameters:
            point = adaptor.Value(t)
            u, v = (trim.pcurve.Value(t) if fixed else closest_uv(trim, point, t, tolerance)).Coord()
            # Near a clamped boundary the native projector can continue the
            # analytic spline beyond its knot domain. Fit the boundary on the
            # finite source support and verify the full new trim independently.
            u = min(max(u, old_u0), old_u1)
            v = min(max(v, old_v0), old_v1)
            if projector is not None:
                reference = original.Value(u, v)
                mapped = projector.NextValueOfUV(gp_Pnt2d(u, v), reference, 1e-10, 1e-8)
                u, v = mapped.Coord()
                u, v = min(max(u, u0), u1), min(max(v, v0), v1)
                if surface.Value(u, v).Distance(reference) > 1e-8:
                    raise BoundaryError("The rational support conversion left the source trim branch.")
            offset = gp_Vec(surface.Value(u, v), point)
            magnitude = offset.Magnitude()
            residual = max(residual, magnitude)
            if fixed:
                offset.Multiply(0.)
            elif refinement and magnitude:
                # Leave an error margin inside the immutable native limit.
                allowance = tolerance * (.7 if preserve_boundaries else (.1 if refinement == 2 else 1 / 6))
                offset.Multiply(max(0., 1 - allowance / magnitude))
            observations.append((coefficients(surface, u_basis, v_basis, u, v),
                                 offset.Coord(), minimum / tolerance))
    damping = (1e-11, 1e-7, 1e-6)[refinement]
    return surface, corrections(observations, damping), residual, minimum, fixed_boundaries


def validate_support_face(face, surface, relations, trims):
    clone = BRepBuilderAPI_Copy(face, False, False)
    trial = TopoDS.Face(clone.Shape())
    builder = BRep_Builder()
    builder.UpdateFace(trial, surface, TopLoc_Location(), 0.)
    for (edge, _), trim in zip(relations, trims):
        first, last = BRep_Tool.Range_s(edge)
        pcurve = trim.curve
        if pcurve is None:
            pcurve = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        if pcurve is None:
            raise BoundaryError("A trial support lost an original trimming curve.")
        replacement = TopoDS.Edge(clone.ModifiedShape(edge))
        builder.UpdateEdge(replacement, pcurve, trial, 0.)
        builder.Range(replacement, trial, first, last)
    if not all(BRepCheck_Analyzer(trial, True, False, exact).IsValid() for exact in (False, True)):
        raise BoundaryError("The rebuilt support does not preserve a valid native trim loop.")


def checked_support_fit(face, relations, *, refinement, preserve_boundaries, restrict_domain):
    """Rebuild an editable support with the complete 3D trim held fixed."""
    if len(relations) < 3 or any(trim.protected for _, trim in relations):
        raise BoundaryError("Support reconstruction requires an editable, bounded face with a complete wire.")
    original = BRep_Tool.Surface_s(face)
    domain = BRepTools.UVBounds_s(face)
    u0, u1, v0, v1 = domain
    if not all(math.isfinite(x) for x in domain) or not u0 < u1 or not v0 < v1:
        raise BoundaryError("The source face has no finite parameter domain.")
    surface, offsets, residual, minimum, fixed_boundaries = fit_support(
        original, domain, relations, refinement=refinement, preserve_boundaries=preserve_boundaries,
        restrict_domain=restrict_domain)
    displacement = max(offset.Magnitude() for offset in offsets.values())
    if not math.isfinite(displacement) or displacement > 4 * max(residual, minimum):
        raise BoundaryError("The fitted support departs from the source control net beyond its boundary neighbourhood.")
    # The basis and all rational weights remain fixed, so the largest pole
    # translation bounds the displacement throughout the original domain.
    for (i, j), offset in offsets.items():
        surface.SetPole(i, j, surface.Pole(i, j).Translated(offset))
    adaptor = GeomAdaptor_Surface(surface)
    projector = ShapeAnalysis_Surface(surface)
    fitted = []
    for edge, old in relations:
        c_adaptor, first, last = edge_range(edge)
        curve = BRep_Tool.Curve_s(edge, first, last)
        trim = replace(old, adaptor=adaptor, surface=surface, projector=projector)
        matched = fit_trim(curve, c_adaptor, trim, first, last, trim.fit_limit(edge))
        if matched is None:
            raise BoundaryError("The fitted support does not meet an original common edge tolerance.")
        fitted.append(matched)
    validate_support_face(face, surface, relations, fitted)
    return surface, tuple(fitted), {"method": "boundary-constrained-b-spline-support",
                                    "basisRefinement": refinement, "anchoredBoundaryCount": fixed_boundaries,
                                    "activeTrimDomain": restrict_domain,
                                    "supportDisplacementBoundMm": displacement,
                                    "sampledSourceBoundaryResidualMm": residual}

def reconstruct_support(face, relations):
    failure = None
    attempts = ((0, False, False), (1, False, False), (2, False, False), (2, True, False),
                (0, True, False), (2, True, True), (0, False, True))
    for refinement, preserve_boundaries, restrict_domain in attempts:
        try:
            return checked_support_fit(face, relations, refinement=refinement, preserve_boundaries=preserve_boundaries,
                                       restrict_domain=restrict_domain)
        except NATIVE_ERRORS as exc:
            failure = exc
    raise BoundaryError(str(failure) or type(failure).__name__) from failure
