"""Embed one existing 3D boundary exactly into two adjacent spline supports."""
from dataclasses import dataclass

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepTools import BRepTools
from OCP.Geom import Geom_BSplineCurve, Geom_BSplineSurface
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FORWARD, TopAbs_WIRE
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double, Array1_gp_Pnt2d, Array1_int
from OCP.gp import gp_Pnt2d

from assembly_step import subshapes
from cad_validity import analyzer
from reconstruction_curves import BoundaryError, Trim, deviation, edge_range, interval_samples


@dataclass(frozen=True)
class BoundarySide:
    axis: int
    end: int
    reverse: bool
    domain: tuple


def side_coordinates(axis, stationary, varying):
    return (stationary, varying) if axis == 0 else (varying, stationary)


def rectangular_side(face, edge, adaptor, first, last, fit):
    domain = BRepTools.UVBounds_s(face)
    support = BRep_Tool.Surface_s(face)
    if (not isinstance(support, Geom_BSplineSurface) or support.IsUPeriodic() or support.IsVPeriodic()
            or support.IsURational() or support.IsVRational()):
        raise BoundaryError("Exact boundary synchronization requires finite non-rational spline supports.")
    boundary = subshapes(face, TopAbs_EDGE)
    if len(boundary) != 4 or len(subshapes(face, TopAbs_WIRE)) != 1 or any(
            BRep_Tool.Degenerated_s(TopoDS.Edge(item)) or BRep_Tool.IsClosed_s(TopoDS.Edge(item), face)
            for item in boundary):
        raise BoundaryError("Exact synchronization requires one four-sided, nondegenerate trim loop.")
    domain = tuple(max(a, b) if i % 2 == 0 else min(a, b)
                   for i, (a, b) in enumerate(zip(domain, support.Bounds())))
    trim = Trim.from_face(0, edge, face)
    points = [trim.pcurve.Value(t).Coord() for t in interval_samples(first, last, 33)]
    sides = []
    for axis in (0, 1):
        low, high = domain[2 * axis:2 * axis + 2]
        varying = 1 - axis
        first_v, last_v = domain[2 * varying:2 * varying + 2]
        if min(high - low, last_v - first_v) <= 1e-12:
            raise BoundaryError("The spline support has no usable rectangular trim domain.")
        reverse = abs(points[0][varying] - last_v) < abs(points[0][varying] - first_v)
        limits = (last_v, first_v) if reverse else (first_v, last_v)
        for end, fixed in enumerate((low, high)):
            if max(abs(point[axis] - fixed) for point in points) > .01 * (high - low):
                continue
            endpoints = [support.Value(*side_coordinates(axis, fixed, value)) for value in limits]
            if max(point.Distance(adaptor.Value(t)) for point, t in zip(endpoints, (first, last))) < fit:
                sides.append(BoundarySide(axis, end, reverse, domain))
    if len(sides) != 1:
        raise BoundaryError("The target trim has no unique isoparametric side with the original endpoint anchors.")
    return support, sides[0]


def spline_knots(curve):
    return [(curve.Knot(i), curve.Multiplicity(i)) for i in range(1, curve.NbKnots() + 1)]


def surface_knots(surface, axis):
    if axis == 0:
        count, knot, multiplicity = surface.NbUKnots(), surface.UKnot, surface.UMultiplicity
    else:
        count, knot, multiplicity = surface.NbVKnots(), surface.VKnot, surface.VMultiplicity
    return [(knot(i), multiplicity(i)) for i in range(1, count + 1)]


def compatible_boundary(surface, guide, side, first, last):
    vary = 1 - side.axis
    surface.Segment(*side.domain, 1e-12, 1e-12)
    curve = guide.Copy()
    curve.Segment(first, last, 1e-12)
    if side.reverse:
        curve.Reverse()
    degree = max(curve.Degree(), surface.UDegree() if vary == 0 else surface.VDegree())
    curve.IncreaseDegree(degree)
    surface.IncreaseDegree(degree if vary == 0 else surface.UDegree(),
                           degree if vary == 1 else surface.VDegree())
    domain = surface.Bounds()
    left, right = domain[2 * vary:2 * vary + 2]
    entries = spline_knots(curve)
    keys = Array1_double(1, len(entries))
    base, end = curve.FirstParameter(), curve.LastParameter()
    for i, (value, _) in enumerate(entries, 1):
        keys.SetValue(i, left + (value - base) * (right - left) / (end - base))
    keys.SetValue(1, left)
    keys.SetValue(len(entries), right)
    curve.SetKnots(keys)
    spacing = 2e-12 * max(abs(left), abs(right), right - left)
    insert = surface.InsertUKnot if vary == 0 else surface.InsertVKnot
    for knot, multiplicity in spline_knots(curve)[1:-1]:
        insert(knot, multiplicity, spacing, False)
    for knot, multiplicity in surface_knots(surface, vary)[1:-1]:
        curve.InsertKnot(knot, multiplicity, spacing, False)
    current, aligned = surface_knots(surface, vary), spline_knots(curve)
    if len(current) != len(aligned) or any(abs(a - b) > spacing or m != n
                                           for (a, m), (b, n) in zip(current, aligned)):
        raise BoundaryError("The shared guide and support could not be represented in the same knot basis.")
    return curve, left, right


def trimming_line(first, last, coordinates):
    poles, knots, factors = Array1_gp_Pnt2d(1, 2), Array1_double(1, 2), Array1_int(1, 2)
    for i, (parameter, point) in enumerate(zip((first, last), coordinates), 1):
        poles.SetValue(i, gp_Pnt2d(*point))
        knots.SetValue(i, parameter)
        factors.SetValue(i, 2)
    return Geom2d_BSplineCurve(poles, knots, factors, 1)


def synchronize_support(face, edge, adaptor, guide, first, last, fit):
    original, side = rectangular_side(face, edge, adaptor, first, last, fit)
    support = original.Copy()
    curve, left, right = compatible_boundary(support, guide, side, first, last)
    fixed = 1 if not side.end else (support.NbUPoles() if side.axis == 0 else support.NbVPoles())
    displacement = 0.
    for i in range(1, curve.NbPoles() + 1):
        row = (fixed, i) if side.axis == 0 else (i, fixed)
        displacement = max(displacement, support.Pole(*row).Distance(curve.Pole(i)))
        support.SetPole(*row, curve.Pole(i))
    if displacement > 4 * BRep_Tool.Tolerance_s(edge):
        raise BoundaryError("The synchronized boundary would leave the original support neighbourhood.")
    # Segmentation, degree elevation and knot insertion preserve the source
    # surface. In the same non-rational basis the largest pole move bounds
    # displacement everywhere in the rectangular patch.
    stationary = support.Bounds()[2 * side.axis + side.end]
    order = (right, left) if side.reverse else (left, right)
    points = [side_coordinates(side.axis, stationary, value) for value in order]
    return support, trimming_line(first, last, points), displacement


def install_support(builder, old_face, new_face, edge, surface, new_trim, clone, fit):
    existing = []
    for item in subshapes(old_face, TopAbs_EDGE):
        old = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
        a, b = BRep_Tool.Range_s(old)
        original = Trim.from_face(0, old, old_face)
        original_distance = deviation(edge_range(old)[0], original.pcurve, original.adaptor)
        pcurve = new_trim if old.IsSame(edge) else BRep_Tool.CurveOnSurface_s(old, old_face, a, b)
        if pcurve is None:
            raise BoundaryError("A synchronized support lost an original adjacent trim.")
        existing.append((old, a, b, pcurve, original_distance))
    builder.UpdateFace(new_face, surface, TopLoc_Location(), 0.)
    achieved = None
    for old, first, last, pcurve, before in existing:
        replacement = TopoDS.Edge(clone.ModifiedShape(old).Oriented(TopAbs_FORWARD))
        builder.UpdateEdge(replacement, pcurve, new_face, 0.)
        builder.Range(replacement, new_face, first, last)
        trim = Trim.from_face(0, replacement, new_face)
        after = deviation(edge_range(replacement)[0], trim.pcurve, trim.adaptor)
        limit = BRep_Tool.Tolerance_s(old)
        if old.IsSame(edge):
            if after >= fit:
                raise BoundaryError("The synchronized support did not attain the independent exchange fit target.")
            achieved = after
        elif before < limit <= after:
            raise BoundaryError("The synchronized support invalidated an adjacent original trim.")
    if achieved is None or (analyzer(old_face, False).IsValid() and not analyzer(new_face, False).IsValid()):
        raise BoundaryError("The synchronized support failed the native trim-loop check.")
    return achieved


def synchronize_edge_supports(shape, edge, faces, fit):
    """Private atomic two-face change. The caller still verifies the whole solid and STEP."""
    if len(faces) != 2:
        raise BoundaryError("Exact synchronization requires precisely two incident faces.")
    adaptor, first, last = edge_range(edge)
    guide = BRep_Tool.Curve_s(edge, first, last)
    if not isinstance(guide, Geom_BSplineCurve) or guide.IsPeriodic() or guide.IsRational():
        raise BoundaryError("The unchanged common guide must be a finite non-rational 3D spline.")
    proposals = [synchronize_support(face, edge, adaptor, guide, first, last, fit) for face in faces]
    clone = BRepBuilderAPI_Copy(shape, False, False)
    builder = BRep_Builder()
    report = []
    for face, (surface, trim, bound) in zip(faces, proposals):
        new_face = TopoDS.Face(clone.ModifiedShape(face))
        maximum = install_support(builder, face, new_face, edge, surface, trim, clone, fit)
        report.append({"method": "synchronized-isoparametric-boundary",
                       "supportDisplacementBoundMm": bound, "maxIncidentDeviationMm": maximum})
    return clone.Shape(), report
