"""Continue measured finite spline boundaries without modifying the retained surface."""

from bisect import bisect_right
from collections.abc import Sequence
from dataclasses import replace
from math import comb, isfinite
from typing import TypedDict

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepTools import BRepTools
from OCP.Geom import Geom_BSplineSurface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.collections import Array1_double, Array1_int, Array2_double, Array2_gp_Pnt
from OCP.gp import gp_Pnt, gp_Vec

from assembly_step import subshapes
from cad_reconstruction import available, topology_copy
from cad_validity import analyzer, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim, deviation, edge_range, interval_samples, refined_projection_parameters
from reconstruction_cylinder_sections import CylinderContinuationEvidence, fit_seeded_cylinder_continuation
from reconstruction_transverse import TransverseEvidence, transverse_boundary, transverse_stations

ROUND_OFF_MM = 1e-9
PARAMETER_ROUNDOFF = 3e-12


class ExtensionAudit(TypedDict):
    originalDomain: tuple[float, float, float, float]
    continuedDomain: tuple[float, float, float, float]
    interiorDriftMm: float
    continuedPolynomialDriftMm: float
    derivativeDriftAtJoinMm: float


class FaceExtension(ExtensionAudit):
    faceIndex: int
    migratedPcurves: int
    rational: bool


class DomainRepair(TypedDict):
    edgeIndex: int
    incidentFaceIndices: list[int]
    faces: list[FaceExtension]
    transverse: TransverseEvidence | CylinderContinuationEvidence


def _axis_data(surface, axis):
    count = surface.NbVKnots() if axis else surface.NbUKnots()
    knot = surface.VKnot if axis else surface.UKnot
    multiplicity = surface.VMultiplicity if axis else surface.UMultiplicity
    return [knot(i) for i in range(1, count + 1)], [multiplicity(i) for i in range(1, count + 1)]


def _native_array(values, kind):
    array = kind(1, len(values))
    for i, value in enumerate(values, 1):
        array.SetValue(i, value)
    return array


def _terminal_width(surface, axis, lower):
    knots, multiplicities = _axis_data(surface, axis)
    degree = surface.VDegree() if axis else surface.UDegree()
    periodic = surface.IsVPeriodic() if axis else surface.IsUPeriodic()
    if periodic or len(knots) < 2 or (multiplicities[0] if lower else multiplicities[-1]) != degree + 1:
        return 0.
    return (knots[1] - knots[0]) if lower else (knots[-1] - knots[-2])


def _continue_rows(surface, lower, width, degree, poles, weights):
    """Continue its terminal Bernstein polynomial in homogeneous coordinates."""
    nu = surface.NbUPoles()
    order = range(nu, 0, -1) if lower else range(1, nu + 1)
    for j in range(1, surface.NbVPoles() + 1):
        row = []
        for i in order:
            weight = surface.Weight(i, j)
            row.append(tuple(weight * value for value in surface.Pole(i, j).Coord()) + (weight,))
        terminal = row[-degree - 1:]
        differences = [
            tuple(sum((-1) ** k * comb(n, k) * terminal[degree - k][component] for k in range(n + 1))
                  for component in range(4)) for n in range(degree + 1)
        ]
        for n in range(1, degree + 1):
            row.append(tuple(sum(comb(n, k) * width ** k * differences[k][component] for k in range(n + 1))
                             for component in range(4)))
        if lower:
            row.reverse()
        for i, point in enumerate(row, 1):
            if point[3] <= 0 or any(not isfinite(value) for value in point):
                raise BoundaryError("The continued rational control net has an invalid weight or coordinate.")
            weights.SetValue(i, j, point[3])
            poles.SetValue(i, j, gp_Pnt(*(value / point[3] for value in point[:3])))


def _join_error(surface, join, extension, u_index):
    """Check both one-sided derivatives at the old support boundary."""
    def derivatives(value, span, other_span):
        point, *vectors = [gp_Pnt(), *(gp_Vec() for _ in range(5))]
        surface.LocalD2(join, value, span, span + 1, other_span, other_span + 1, point, *vectors)
        return (point, *vectors)

    v_knots, _ = _axis_data(surface, 1)
    v0, v1 = surface.Bounds()[2:]
    result = 0.
    for value in interval_samples(v0, v1, 11)[1:-1]:
        other = max(1, min(bisect_right(v_knots, value), len(v_knots) - 1))
        left, right = (derivatives(value, span, other) for span in (u_index - 1, u_index))
        result = max(result, left[0].Distance(right[0]),
                     left[1].Subtracted(right[1]).Magnitude() * extension,
                     left[3].Subtracted(right[3]).Magnitude() * extension ** 2)
    return result


def _continue_terminal(original, axis, lower, bound):
    surface = original.Copy()
    if axis:
        surface.ExchangeUV()
    span = _terminal_width(surface, 0, lower)
    knots, multiples = _axis_data(surface, 0)
    endpoint = knots[0 if lower else -1]
    extension = endpoint - bound if lower else bound - endpoint
    if not isfinite(extension) or not 0 < extension <= span:
        raise BoundaryError("The measured continuation is beyond one clamped native terminal span.")
    degree = surface.UDegree()
    separator = 2 if lower else len(knots) - 1
    # Knot insertion is exact. Isolate only the terminal span into Bernstein form.
    if len(knots) > 2 and multiples[separator - 1] < degree:
        surface.IncreaseUMultiplicity(separator, degree)
        knots, multiples = _axis_data(surface, 0)
    other_knots, other_multiples = _axis_data(surface, 1)
    nu, nv = surface.NbUPoles() + degree, surface.NbVPoles()
    poles, weights = Array2_gp_Pnt(1, nu, 1, nv), Array2_double(1, nu, 1, nv)
    _continue_rows(surface, lower, extension / span, degree, poles, weights)
    if lower:
        knots.insert(0, bound)
        multiples[0] = degree
        multiples.insert(0, degree + 1)
    else:
        knots.append(bound)
        multiples[-1] = degree
        multiples.append(degree + 1)
    result = Geom_BSplineSurface(poles, weights,
        _native_array(knots, Array1_double), _native_array(other_knots, Array1_double),
        _native_array(multiples, Array1_int), _native_array(other_multiples, Array1_int),
        degree, surface.VDegree(), False, surface.IsVPeriodic())
    join = _join_error(result, endpoint, extension, 2 if lower else len(knots) - 1)
    if axis:
        result.ExchangeUV()
    return result, join


def continue_finite_support(surface: Geom_BSplineSurface, requested_bounds: Sequence[float]):
    """Extend its existing terminal polynomial; no fitted interior control points."""
    if not isinstance(surface, Geom_BSplineSurface) or len(requested_bounds) != 4:
        raise BoundaryError("A finite spline domain and four measured bounds are required.")
    original = surface.Bounds()
    if all(a == b for a, b in zip(original, requested_bounds)):
        raise BoundaryError("The source support has no measured finite endpoint continuation.")
    result, joins = surface, []
    for i, bound in enumerate(requested_bounds):
        if bound != original[i]:
            result, join = _continue_terminal(result, i // 2, i % 2 == 0, bound)
            joins.append(join)

    def movement(domain):
        return max(surface.Value(u, v).Distance(result.Value(u, v))
                   for u in interval_samples(*domain[:2], 11) for v in interval_samples(*domain[2:], 11))

    interior, envelope, derivative = movement(original), movement(result.Bounds()), max(joins)
    if not all(isfinite(drift) and drift <= ROUND_OFF_MM for drift in (interior, envelope, derivative)):
        raise BoundaryError("The continuation changed the existing surface polynomial or its join derivatives.")
    return result, ExtensionAudit(originalDomain=original, continuedDomain=result.Bounds(), interiorDriftMm=interior,
        continuedPolynomialDriftMm=envelope, derivativeDriftAtJoinMm=derivative)


class _EndpointProbe:
    """Read-only view for measuring a nearby terminal polynomial station."""

    def __init__(self, adaptor, surface):
        self._adaptor = adaptor
        u0, u1, v0, v1 = surface.Bounds()
        self._limits = (u0 - _terminal_width(surface, 0, True), u1 + _terminal_width(surface, 0, False),
                        v0 - _terminal_width(surface, 1, True), v1 + _terminal_width(surface, 1, False))

    def FirstUParameter(self): return self._limits[0]
    def LastUParameter(self): return self._limits[1]
    def FirstVParameter(self): return self._limits[2]
    def LastVParameter(self): return self._limits[3]

    def __getattr__(self, name):
        return getattr(self._adaptor, name)


def has_finite_support_witness(edge, trims: Sequence[Trim]) -> bool:
    """Check the source UV rails without copying a solid or solving a continuation."""
    if len(trims) != 2 or any(trim.protected for trim in trims):
        return False
    try:
        _, first, last = edge_range(edge)
        curve = BRep_Tool.Curve_s(edge, first, last)
        for trim in trims:
            surface = trim.surface
            if not isinstance(surface, Geom_BSplineSurface):
                continue
            native = surface.Bounds()
            periodic = (surface.IsUPeriodic(), surface.IsVPeriodic())
            for t in refined_projection_parameters(curve, trim, first, last):
                if any(not periodic[i] and not native[2*i] - PARAMETER_ROUNDOFF <= uv <= native[2*i+1] + PARAMETER_ROUNDOFF
                       for i, uv in enumerate(trim.pcurve.Value(t).Coord())):
                    return True
    except NATIVE_ERRORS:
        return False
    return False


def _continuation_targets(edge, trims, *, allow_measured_branch=False):
    adaptor, first, last = edge_range(edge)
    curve = BRep_Tool.Curve_s(edge, first, last)
    times = sorted({t for trim in trims for t in refined_projection_parameters(curve, trim, first, last)})
    probing = [replace(trim, adaptor=_EndpointProbe(trim.adaptor, trim.surface))
               if isinstance(trim.surface, Geom_BSplineSurface) else trim for trim in trims]
    targets, outside = [], False
    limit = BRep_Tool.Tolerance_s(edge)
    rails = transverse_stations(adaptor, probing, times, limit if allow_measured_branch else 4 * limit)
    for i, trim in enumerate(trims):
        surface = trim.surface
        if not isinstance(surface, Geom_BSplineSurface):
            continue
        native = surface.Bounds()
        uv = [trim.pcurve.Value(t).Coord() for t in times]
        measured = [*uv, *(rail[0][2 * i:2 * i + 2] for rail in rails)]
        bounds = list(native)
        declared = BRepTools.UVBounds_s(trim.face)
        for axis, periodic in enumerate((surface.IsUPeriodic(), surface.IsVPeriodic())):
            if periodic:
                continue
            for lower in (True, False):
                j = axis * 2 + (0 if lower else 1)
                extreme = min if lower else max
                prior = extreme(p[axis] for p in uv)
                outward = -1 if lower else 1
                outside |= (prior - native[j]) * outward > PARAMETER_ROUNDOFF
                needed = extreme(declared[j], *(p[axis] for p in measured))
                if (needed - native[j]) * outward > PARAMETER_ROUNDOFF:
                    # Decimal STEP records need distinct terminal knots. The guard is
                    # representational and does not alter any face trim equation.
                    bounds[j] = needed + outward * 8e-12 * max(1., abs(needed))
        if bounds != list(native):
            targets.append((trim, bounds))
    if not targets or not (outside or allow_measured_branch):
        raise BoundaryError("No measured boundary branch leaves a finite spline support.")
    return targets


def migrate_trim_support(builder, trim, bounds):
    """Materialize a continued terminal polynomial and carry every native trim."""
    face = trim.face
    location = TopLoc_Location()
    local = BRep_Tool.Surface_s(face, location)
    updated, check = continue_finite_support(local, bounds)
    rails = []
    for part in subshapes(face, TopAbs_EDGE):
        edge = TopoDS.Edge(part.Oriented(TopAbs_FORWARD))
        first, last = BRep_Tool.Range_s(edge, face)
        pcurve = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        seam = BRep_Tool.IsClosed_s(edge, face)
        reverse = BRep_Tool.CurveOnSurface_s(TopoDS.Edge(edge.Reversed()), face, first, last) if seam else None
        if pcurve is None or (seam and reverse is None):
            raise BoundaryError("The changed support needs every original trim representation.")
        rails.append((edge, pcurve, reverse, first, last))
    builder.UpdateFace(face, updated, location, 0.)
    for edge, pcurve, reverse, first, last in rails:
        if reverse is None:
            builder.UpdateEdge(edge, pcurve, face, 0.)
        else:
            builder.UpdateEdge(edge, pcurve, reverse, face, 0.)
        builder.Range(edge, face, first, last)
    return FaceExtension(**check, faceIndex=trim.face_index, migratedPcurves=len(rails),
                         rational=updated.IsURational() or updated.IsVRational())


def continue_support_boundary(shape: TopoDS_Shape, edge_index: int,
                              protected_face_indices: Sequence[int] = (), fit_mm: float = 5e-8,
                              *, allow_measured_branch: bool = False
                              ) -> tuple[TopoDS_Shape, DomainRepair]:
    """Measure, continue and refit a boundary in a private shape copy."""
    try:
        return _continue_support_boundary(shape, edge_index, protected_face_indices, fit_mm, allow_measured_branch, False)
    except BoundaryError as transverse_error:
        try:
            return _continue_support_boundary(shape, edge_index, protected_face_indices, fit_mm, allow_measured_branch, True)
        except BoundaryError as radial_error:
            raise BoundaryError(f"{transverse_error} Radial continuation. {radial_error}") from radial_error


def _continue_support_boundary(shape, edge_index, protected_face_indices, fit_mm, allow_measured_branch, radial):
    if shape.ShapeType() != TopAbs_SOLID:
        raise BoundaryError("Support continuation requires a selected native solid.")
    staged, _ = topology_copy(shape)
    edges, faces = indexed(staged, TopAbs_EDGE), indexed(staged, TopAbs_FACE)
    if type(edge_index) is not int or not 1 <= edge_index <= edges.Size():
        raise BoundaryError("The measured finite-support edge is no longer present.")
    edge = TopoDS.Edge(edges.FindKey(edge_index).Oriented(TopAbs_FORWARD))
    incident = [i for i in range(1, faces.Size() + 1)
                if any(item.IsSame(edge) for item in subshapes(faces.FindKey(i), TopAbs_EDGE))]
    if len(incident) != 2 or set(incident).intersection(protected_face_indices):
        raise BoundaryError("A protected face or unresolved adjacency excludes finite support continuation.")
    trims = [Trim.from_face(i, edge, TopoDS.Face(faces.FindKey(i))) for i in incident]
    if not all(available(edge, trim) for trim in trims):
        raise BoundaryError("The selected edge has a seam or inconsistent trim parameter range.")
    adaptor, first, last = edge_range(edge)
    target = min(fit_mm, .7 * BRep_Tool.Tolerance_s(edge))
    if all(deviation(adaptor, trim.pcurve, trim.adaptor) <= target for trim in trims):
        raise BoundaryError("The edge has no measured residual beyond the strict design fit target.")
    vertices = [TopoDS.Vertex(item) for item in subshapes(staged, TopAbs_VERTEX)]
    positions = [BRep_Tool.Pnt_s(vertex).Coord() for vertex in vertices]
    entities = [*vertices, *(cast(item) for kind, cast in ((TopAbs_EDGE, TopoDS.Edge), (TopAbs_FACE, TopoDS.Face))
                for item in subshapes(staged, kind))]
    kept = [BRep_Tool.Tolerance_s(item) for item in entities]
    builder = BRep_Builder()
    local_radius = BRep_Tool.Tolerance_s(edge) if allow_measured_branch else None
    if radial:
        if not has_finite_support_witness(edge, trims):
            raise BoundaryError("There is no source trim extending a finite support.")
        allowed = {trim.face_index: _EndpointProbe(trim.adaptor, trim.surface)._limits
                   for trim in trims if isinstance(trim.surface, Geom_BSplineSurface)}
        boundary, measured, proof = fit_seeded_cylinder_continuation(
            edge, trims, target, allowed, continue_finite_support, local_radius or 4 * BRep_Tool.Tolerance_s(edge))
        continuation = [migrate_trim_support(builder, *measured)]
    else:
        continuation = [migrate_trim_support(builder, trim, bounds) for trim, bounds in
                        _continuation_targets(edge, trims, allow_measured_branch=allow_measured_branch)]
    trims = [Trim.from_face(i, edge, TopoDS.Face(faces.FindKey(i))) for i in incident]
    if not radial:
        boundary, proof = transverse_boundary(edge, trims, fit_mm=target, search_radius_mm=local_radius)
    builder.UpdateEdge(edge, boundary.curve, TopLoc_Location(), 0.)
    builder.Range(edge, first, last, True)
    for trim, fitted in zip(trims, boundary.trims):
        builder.UpdateEdge(edge, fitted.curve, trim.face, 0.)
        builder.Range(edge, trim.face, first, last)
    if ([BRep_Tool.Tolerance_s(item) for item in entities] != kept or
            [BRep_Tool.Pnt_s(vertex).Coord() for vertex in vertices] != positions or
            any(not analyzer(trim.face, False).IsValid() for trim in trims)):
        raise BoundaryError("Support continuation changed a vertex anchor, entity tolerance or incident wire.")
    return staged, DomainRepair(edgeIndex=edge_index, incidentFaceIndices=incident, faces=continuation, transverse=proof)
