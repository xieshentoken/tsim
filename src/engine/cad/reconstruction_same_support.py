"""Remove one internal seam between mathematically identical native supports."""

import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve2d
from OCP.BRepGProp import BRepGProp
from OCP.BRepTools import BRepTools, BRepTools_ReShape, BRepTools_WireExplorer
from OCP.Geom import Geom_BSplineSurface, Geom_CylindricalSurface
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_Line
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_REVERSED, TopAbs_SOLID, TopAbs_VERTEX, TopAbs_WIRE
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Face, TopoDS_Wire
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec, gp_Vec2d

from assembly_repair import valid
from assembly_step import AREA_MM2, bounds, subshapes
from cad_reconstruction import topology_copy
from cad_validity import indexed
from reconstruction_curves import BoundaryError


def _axis_signature(surface, axis):
    knots = getattr(surface, f"Nb{axis}Knots")()
    return (getattr(surface, f"{axis}Degree")(), getattr(surface, f"Is{axis}Periodic")(),
            tuple((getattr(surface, f"{axis}Knot")(i), getattr(surface, f"{axis}Multiplicity")(i))
                  for i in range(1, knots + 1)))


def _support_signature(surface):
    return (_axis_signature(surface, "U"), _axis_signature(surface, "V"),
            tuple(tuple((surface.Pole(i, j).Coord(), surface.Weight(i, j))
                        for j in range(1, surface.NbVPoles() + 1))
                  for i in range(1, surface.NbUPoles() + 1)))


def _trim(edge, face):
    adaptor = BRepAdaptor_Curve2d(edge, face)
    first, last = adaptor.FirstParameter(), adaptor.LastParameter()
    return BRep_Tool.CurveOnSurface_s(edge, face, first, last), first, last


def _trim_signature(curve):
    if isinstance(curve, Geom2d_BSplineCurve):
        return (curve.Degree(), curve.IsPeriodic(),
                tuple((curve.Knot(i), curve.Multiplicity(i)) for i in range(1, curve.NbKnots() + 1)),
                tuple((curve.Pole(i).Coord(), curve.Weight(i)) for i in range(1, curve.NbPoles() + 1)))
    if isinstance(curve, Geom2d_Line):
        return curve.Location().Coord(), curve.Direction().Coord()
    raise BoundaryError("The internal seam does not have a supported identical analytical trim.")


def _wire_path(face, seam):
    wire = BRepTools.OuterWire_s(face)
    if wire.IsNull() or len(subshapes(face, TopAbs_WIRE)) != 1:
        raise BoundaryError("Same-support merge requires two original single perimeter rings.")
    walk = BRepTools_WireExplorer(wire, face)
    edges = []
    while walk.More():
        edges.append(walk.Current())
        walk.Next()
    seams = [i for i, edge in enumerate(edges) if edge.IsSame(seam)]
    if len(seams) != 1 or len(edges) != len(subshapes(wire, TopAbs_EDGE)):
        raise BoundaryError("The internal seam must occur once in each native perimeter ring.")
    offset = seams[0]
    return edges[offset], edges[offset + 1:] + edges[:offset]


def _area(face):
    properties = GProp_GProps()
    error = BRepGProp.SurfaceProperties_s(face, properties, 1e-11, False)
    value = properties.Mass()
    if not (math.isfinite(value) and value > 0 and math.isfinite(error) and error >= 0):
        raise BoundaryError("The merged domains have no independently resolved positive area.")
    return value


_GAUSS = ((0.1834346424956498, 0.3626837833783620), (0.5255324099163290, 0.3137066458778873),
          (0.7966664774136267, 0.2223810344533745), (0.9602898564975363, 0.1012285362903763))


def _quadrature(function, intervals):
    total = []
    for start, end in zip(intervals, intervals[1:]):
        center, radius = (start + end) / 2, (end - start) / 2
        total.append(radius * math.fsum(weight * (function(center - radius * offset) +
                                                  function(center + radius * offset)) for offset, weight in _GAUSS))
    return math.fsum(total)


def _boundary_area(support, face, edges, u_offset=0.):
    """Evaluate the surface area as a boundary integral in the same UV chart."""
    analytical_cylinder = isinstance(support, Geom_CylindricalSurface)
    u_knots = [] if analytical_cylinder else [support.UKnot(i) for i in range(1, support.NbUKnots() + 1)]
    uv, velocity = gp_Pnt2d(), gp_Vec2d()
    world, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    contributions = []
    for edge in edges:
        trim, lower, upper = _trim(edge, face)
        cuts = [lower, upper]
        if isinstance(trim, Geom2d_BSplineCurve):
            cuts.extend(t for i in range(1, trim.NbKnots() + 1) if lower < (t := trim.Knot(i)) < upper)

        def flux(parameter):
            trim.D1(parameter, uv, velocity)
            u, v = uv.Coord()
            if analytical_cylinder:
                return support.Radius() * (u + u_offset) * velocity.Y()

            def density(s):
                support.D1(s, v, world, du, dv)
                return du.Crossed(dv).Magnitude()

            limits = [u_knots[0], *(k for k in u_knots[1:] if k < u), u]
            return velocity.Y() * _quadrature(density, limits)

        orientation = -1 if edge.Orientation() == TopAbs_REVERSED else 1
        contributions.append(orientation * _quadrature(flux, sorted(cuts)))
    return abs(math.fsum(contributions))


def _verify_lineage(candidate, clone_maps, base, original_faces, new, pair, seam, changed_edges):
    face_map, edge_map, vertex_map = [indexed(candidate, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    new_id = face_map.FindIndex(new)
    if (new_id == 0 or face_map.Size() != len(original_faces) - 1 or edge_map.FindIndex(seam) != 0 or
            edge_map.Size() != len(clone_maps[1][0]) - 1 or vertex_map.Size() != len(clone_maps[2][0])):
        raise BoundaryError("The merge altered topology outside its two faces and shared seam.")
    edge_index = indexed(base, TopAbs_EDGE)
    changed_ids = {edge_index.FindIndex(edge) for edge in changed_edges}
    original_edges, copied_edges = clone_maps[1]
    original_vertices, copied_vertices = clone_maps[2]
    for old, copy in zip(original_edges, copied_edges):
        if not copy.IsSame(seam) and (not edge_map.FindIndex(copy) or BRep_Tool.Tolerance_s(old) != BRep_Tool.Tolerance_s(copy)):
            raise BoundaryError("A confirmed exterior edge or its native tolerance changed during the merge.")
    for old, copy in zip(original_vertices, copied_vertices):
        if (not vertex_map.FindIndex(copy) or BRep_Tool.Pnt_s(old).Coord() != BRep_Tool.Pnt_s(copy).Coord() or
                BRep_Tool.Tolerance_s(old) != BRep_Tool.Tolerance_s(copy)):
            raise BoundaryError("An original vertex or its tolerance changed during the merge.")
    lineage = {}
    for i, (original, copied) in enumerate(zip(clone_maps[0][0], original_faces), 1):
        if i in pair:
            lineage[i] = new_id
            continue
        lineage[i] = face_map.FindIndex(copied)
        if not lineage[i] or BRep_Tool.Tolerance_s(original) != BRep_Tool.Tolerance_s(copied):
            raise BoundaryError("An outside face or its native tolerance changed during the merge.")
        for raw in subshapes(copied, TopAbs_EDGE):
            edge = edge_index.FindIndex(raw)
            if edge in changed_ids and _trim(original_edges[edge - 1], original) != _trim(copied_edges[edge - 1], copied):
                raise BoundaryError("A new trim registration altered an outside face.")
    return lineage


def _same_finite_splines(first, second):
    return (all(isinstance(surface, Geom_BSplineSurface) and not surface.IsUPeriodic() and not surface.IsVPeriodic()
                for surface in (first, second)) and _support_signature(first) == _support_signature(second))


def same_finite_spline_support(first, second):
    """Identify the exact same finite nonperiodic world chart on two native faces."""
    left, right = TopLoc_Location(), TopLoc_Location()
    a, b = BRep_Tool.Surface_s(first, left), BRep_Tool.Surface_s(second, right)
    return left.IsEqual(right) and _same_finite_splines(a, b)


def same_cylinder_support(first, second):
    if not all(isinstance(surface, Geom_CylindricalSurface) for surface in (first, second)):
        return False
    left, right = first.Position(), second.Position()
    return first.Radius() == second.Radius() and all(
        getattr(left, field)().Coord() == getattr(right, field)().Coord()
        for field in ("Location", "Direction", "XDirection", "YDirection"))


def _cylindrical_shift(left, right, lower, upper, support):
    middle = (lower + upper) / 2
    period = support.UPeriod()
    shift = round((left.Value(middle).X() - right.Value(middle).X()) / period) * period
    for i in range(33):
        t = lower + (upper - lower) * i / 32
        a, b = left.Value(t), right.Value(t)
        if math.hypot(a.X() - b.X() - shift, a.Y() - b.Y()) > 1e-10:
            raise BoundaryError("The cylindrical seam differs in its common periodic chart.")
    return shift


def merge_coincident_support_faces(shape, face_indices):
    """Join two exact coincident domains with a single mathematically identical trim."""
    base, clone_maps = topology_copy(shape)
    faces = clone_maps[0][1]
    first, second = face_indices
    if first == second or not all(1 <= n <= len(faces) for n in (first, second)):
        raise BoundaryError("Same-support merge requires two distinct native faces.")
    left, right = (faces[i - 1] for i in (first, second))
    outward = left.Orientation()
    tolerance = BRep_Tool.Tolerance_s(left)
    if outward != right.Orientation() or tolerance != BRep_Tool.Tolerance_s(right):
        raise BoundaryError("The two source domains disagree on orientation or nominal native face tolerance.")
    left, right = [TopoDS.Face(face.Oriented(TopAbs_FORWARD)) for face in (left, right)]
    left_loc, right_loc = TopLoc_Location(), TopLoc_Location()
    support, other = BRep_Tool.Surface_s(left, left_loc), BRep_Tool.Surface_s(right, right_loc)
    same_spline = _same_finite_splines(support, other)
    same_cylinder = same_cylinder_support(support, other)
    if not left_loc.IsEqual(right_loc) or not (same_spline or same_cylinder):
        raise BoundaryError("The selected supports do not have exactly equal analytical geometry and placement.")
    edge_ids = indexed(base, TopAbs_EDGE)
    left_edges, right_edges = [{edge_ids.FindIndex(e) for e in subshapes(f, TopAbs_EDGE)} for f in (left, right)]
    shared = left_edges.intersection(right_edges)
    if len(shared) != 1:
        raise BoundaryError("Expected one shared seam in the selected same-support domains.")
    seam_id, = shared
    seam = TopoDS.Edge(edge_ids.FindKey(seam_id).Oriented(TopAbs_FORWARD))
    incident = [i for i, f in enumerate(faces, 1) if any(edge.IsSame(seam) for edge in subshapes(f, TopAbs_EDGE))]
    if set(incident) != {first, second}:
        raise BoundaryError("The proposed internal seam is used by an outside face.")
    a, *a_range = _trim(seam, left)
    b, *b_range = _trim(seam, right)
    if a is None or b is None or a_range != b_range:
        raise BoundaryError("The source seam has different parameter ranges on the two domains.")
    shift = _cylindrical_shift(a, b, *a_range, support) if same_cylinder else 0.
    if same_spline and a is not b and _trim_signature(a) != _trim_signature(b):
        raise BoundaryError("The source seam has different trim traces on the two domains.")
    seam_left, path_left = _wire_path(left, seam)
    seam_right, path_right = _wire_path(right, seam)
    ring = path_left + path_right
    if (seam_left.Orientation() == seam_right.Orientation() or len(ring) < 3 or any(
            not TopExp.LastVertex_s(a, True).IsSame(TopExp.FirstVertex_s(b, True))
            for a, b in zip(ring, ring[1:] + ring[:1]))):
        raise BoundaryError("The original exposed boundary edges do not form one oriented closed ring.")
    builder = BRep_Builder()
    merged, wire = TopoDS_Face(), TopoDS_Wire()
    builder.MakeFace(merged, support, left_loc, tolerance)
    builder.MakeWire(wire)
    for edge in ring:
        builder.Add(wire, edge)
    for edge in path_right:
        curve, lower, upper = _trim(edge, right)
        if curve is None:
            raise BoundaryError("The original exposed perimeter needs a stored trim.")
        if shift:
            curve = curve.Copy()
            curve.Translate(gp_Vec2d(shift, 0.))
        builder.UpdateEdge(edge, curve, merged, 0.)
        builder.Range(edge, merged, lower, upper)
    builder.Add(merged, wire)
    largest_drift = 0.
    for face, native_support, path in ((left, support, path_left), (right, other, path_right)):
        for edge in path:
            before, lower, upper = _trim(edge, face)
            after, new_lower, new_upper = _trim(edge, merged)
            if (lower, upper) != (new_lower, new_upper) or (same_spline and before is not after):
                raise BoundaryError("The new perimeter does not retain every original directed trim.")
            if same_cylinder:
                for i in range(33):
                    t = lower + (upper - lower) * i / 32
                    drift = native_support.Value(*before.Value(t).Coord()).Distance(support.Value(*after.Value(t).Coord()))
                    largest_drift = max(largest_drift, drift)
        if largest_drift > 1e-9:
            raise BoundaryError("The periodic same-cylinder merge moved a physical trimming curve.")
    before = [_area(f) for f in (left, right)]
    after = _area(merged)
    native_areas = {"source": before, "merged": after}
    if abs(math.fsum(before) - after) > AREA_MM2:
        before = [_boundary_area(support, left, [seam_left] + path_left),
                  _boundary_area(support, right, [seam_right] + path_right, shift)]
        after = _boundary_area(support, merged, ring)
        if not all(math.isfinite(area) and area > 0 for area in [*before, after]) or abs(math.fsum(before) - after) > AREA_MM2:
            raise BoundaryError("The joined trim does not preserve the area of both original domains.")
    reshape = BRepTools_ReShape()
    reshape.Replace(left, merged)
    reshape.Remove(right)
    candidate = reshape.Apply(base)
    if (len(subshapes(candidate, TopAbs_SOLID)) != 1 or not all(valid(candidate)) or
            any(abs(a - b) > 1e-7 for a, b in zip(bounds(shape), bounds(candidate)))):
        raise BoundaryError("The same-support merge cannot produce one exact, bounded native solid.")
    lineage = _verify_lineage(candidate, clone_maps, base, faces, merged, set(face_indices), seam, path_right)
    candidate_edges = indexed(candidate, TopAbs_EDGE)
    edge_map = {i: candidate_edges.FindIndex(item) for i, item in enumerate(clone_maps[1][1], 1) if i != seam_id}
    return candidate, {"faceIndexMap": lineage, "edgeIndexMap": edge_map, "affectedFaceIndicesBefore": list(face_indices),
                       "periodicShiftU": shift, "maxRetainedTrimDisplacementMm": largest_drift,
                       "removedInternalEdgeIndex": seam_id, "sourceAreaMm2": before, "mergedAreaMm2": after,
                       "nativeQuadratureAreaMm2": native_areas,
                       "originalVertexCount": len(clone_maps[2][0]), "nativeTolerancesPreserved": True}
