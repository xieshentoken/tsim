"""Fixed-endpoint sections of a non-rational ruled spline and a cylinder.

Keep every source spline knot as a section boundary. A global C2 interpolation
can otherwise smooth an original knot join and miss the native fitting budget.
This module prepares geometry only; the caller owns the private topology edit.
"""
from dataclasses import dataclass
import math

from OCP.Bnd import Bnd_Box2d
from OCP.BndLib import BndLib_Add2dCurve
from OCP.BRep import BRep_Tool
from OCP.ElSLib import ElSLib
from OCP.Geom import Geom_BSplineCurve, Geom_BSplineSurface
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_Line
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAPI import GeomAPI_Interpolate
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GeomAdaptor import GeomAdaptor_Curve, GeomAdaptor_Surface
from OCP.collections import (
    Array1_double, Array1_gp_Pnt, Array1_gp_Pnt2d, Array1_int,
    HArray1_gp_Pnt, HArray1_gp_Pnt2d,
)
from OCP.gp import gp_Pnt2d, gp_Vec

from reconstruction_curves import (
    BoundaryError, CommonBoundary, TrimResult, align_periodic, deviation,
    edge_range, endpoint_deviation, interpolate, trace_displacement,
)


@dataclass(frozen=True)
class RuledCylinderSection:
    boundary: CommonBoundary
    face_index: int
    continued_domain: tuple
    evidence: dict


def _piecewise(parameters, points, cuts, planar=False):
    """Concatenate in the given parameter without smoothing source joins."""
    array, interpolate_type = ((HArray1_gp_Pnt2d, Geom2dAPI_Interpolate) if planar
                               else (HArray1_gp_Pnt, GeomAPI_Interpolate))
    parts = [interpolate(parameters[a:b + 1], points[a:b + 1], array, interpolate_type)
             for a, b in zip(cuts, cuts[1:])]
    if any(part is None for part in parts):
        raise BoundaryError("A source-span cylinder section could not be interpolated.")
    degree = parts[0].Degree()
    if any(part.Degree() != degree or part.IsRational() for part in parts):
        raise BoundaryError("Source-span sections have incompatible interpolation bases.")
    poles, knots, multiplicities = [], [], []
    for part in parts:
        if poles:
            if poles[-1].Coord() != part.Pole(1).Coord():
                raise BoundaryError("Two source-span sections do not share exactly one endpoint.")
            multiplicities[-1] = degree
        start_pole, start_knot = (2 if poles else 1), (2 if knots else 1)
        poles.extend(part.Pole(i) for i in range(start_pole, part.NbPoles() + 1))
        knots.extend(part.Knot(i) for i in range(start_knot, part.NbKnots() + 1))
        multiplicities.extend(part.Multiplicity(i) for i in range(start_knot, part.NbKnots() + 1))
    native_poles = (Array1_gp_Pnt2d if planar else Array1_gp_Pnt)(1, len(poles))
    native_knots, native_mults = Array1_double(1, len(knots)), Array1_int(1, len(knots))
    for i, point in enumerate(poles, 1):
        native_poles.SetValue(i, point)
    for i, (knot, multiple) in enumerate(zip(knots, multiplicities), 1):
        native_knots.SetValue(i, knot)
        native_mults.SetValue(i, multiple)
    constructor = Geom2d_BSplineCurve if planar else Geom_BSplineCurve
    return constructor(native_poles, native_knots, native_mults, degree, False)


def _retained_ruled_span(old, new):
    offset = int(new.UKnot(1) < old.UKnot(1))
    return (old.NbUKnots() == 2 and old.UDegree() == new.UDegree() == 1
            and new.UKnot(offset + 1) == old.UKnot(1)
            and new.UKnot(offset + 2) == old.UKnot(2)
            and new.NbVPoles() == old.NbVPoles() and new.NbVKnots() == old.NbVKnots()
            and all(new.Pole(i + offset, j).Coord() == old.Pole(i, j).Coord()
                    and new.Weight(i + offset, j) == old.Weight(i, j)
                    for i in (1, 2) for j in range(1, old.NbVPoles() + 1))
            and all(new.VKnot(j) == old.VKnot(j)
                    and new.VMultiplicity(j) == old.VMultiplicity(j)
                    for j in range(1, old.NbVKnots() + 1)))


def fit_ruled_cylinder_boundary(edge, trims, fit_mm):
    """Return None outside this finite family; reject unproved fits within it.

    Source U must be one non-rational linear span; V is a cubic spline. The
    source rail must identify one side throughout its active V interval.
    Actual acceptance uses continuous OCCT checks on both full native coedges,
    exact original 3-D endpoints, and an unchanged retained source control net.
    """
    if len(trims) != 2 or any(trim.protected for trim in trims):
        return None
    pairs = [(a, b) for a, b in (trims, trims[::-1])
             if isinstance(a.surface, Geom_BSplineSurface)
             and b.adaptor.GetType() == GeomAbs_Cylinder]
    if len(pairs) != 1:
        return None
    spline, machined = pairs[0]
    surface = spline.surface
    if (surface.UDegree() != 1 or surface.NbUPoles() != 2 or surface.NbUKnots() != 2
            or surface.VDegree() != 3 or surface.IsURational() or surface.IsVRational()
            or surface.IsUPeriodic() or surface.IsVPeriodic()):
        return None
    adaptor, first, last = edge_range(edge)
    domain = surface.Bounds()
    endpoints = [spline.pcurve.Value(t).Coord() for t in (first, last)]
    side = min(domain[:2], key=lambda u: abs(u - endpoints[0][0]))
    at_terminal = all(abs(uv[0] - side) <= 1e-11 * max(1., domain[1] - domain[0])
                      for uv in endpoints)
    rail = BRep_Tool.CurveOnSurface_s(edge, spline.face, first, last)
    middle = (domain[0] + domain[1]) / 2

    def associated(u):
        return u < middle if side == domain[0] else u > middle

    if isinstance(rail, Geom2d_BSplineCurve):
        terminal = all(rail.Weight(i) > 0 and associated(rail.Pole(i).X())
                       for i in range(1, rail.NbPoles() + 1))
    elif isinstance(rail, Geom2d_Line):
        terminal = all(associated(uv[0]) for uv in endpoints)
    else:
        terminal = False
    if not terminal:
        return None
    v0, v1 = endpoints[0][1], endpoints[1][1]
    if v0 == v1:
        return None
    complete_terminal = at_terminal and sorted((v0, v1)) == [domain[2], domain[3]]
    if not complete_terminal:
        # A cut edge can occupy part of the source V range or an interior rail.
        # Check the full positive-weight control net for a single traversal.
        direction = 1 if v1 > v0 else -1
        coordinates = ([rail.Pole(i).Y() for i in range(1, rail.NbPoles()+1)]
                       if isinstance(rail, Geom2d_BSplineCurve) else [v0,v1])
        if any(direction*(b-a) < 0 for a,b in zip(coordinates, coordinates[1:])):
            return None
        bounded_v = []
        for (u,v), parameter in zip(endpoints, (first,last)):
            nearest = min(domain[2:], key=lambda bound: abs(v-bound))
            # Snap at numerical endpoint resolution only when the original
            # native edge still accepts the 3-D anchor on that domain limit.
            if (abs(v-nearest) <= 1e-6*(domain[3]-domain[2]) and
                    surface.Value(u,nearest).Distance(adaptor.Value(parameter)) < fit_mm):
                bounded_v.append(nearest)
            elif domain[2] <= v <= domain[3]:
                bounded_v.append(v)
            else:
                return None
        v0, v1 = bounded_v
        if v0 == v1:
            return None
    knots = sorted({v0, v1, *(surface.VKnot(i) for i in range(1, surface.NbVKnots() + 1)
                               if min(v0, v1) < surface.VKnot(i) < max(v0, v1))})
    if len(knots) > 257:
        raise BoundaryError("The ruled cylinder section exceeds its bounded source-span workload.")
    # Imported lazily: support-domain reconstruction itself uses topology_copy.
    from reconstruction_support_domain import continue_finite_support

    cylinder = machined.adaptor.Cylinder()
    axis = gp_Vec(cylinder.Axis().Direction())
    radius = cylinder.Radius()
    anchors = [adaptor.Value(t) for t in (first, last)]
    target = min(float(fit_mm), 5e-8) if complete_terminal else .95 * float(fit_mm)
    if not math.isfinite(target) or target <= 0:
        raise BoundaryError("A positive native cylinder-section fit target is required.")
    attempts = []
    for divisions in (4, 8, 16, 32):
        values = sorted({*knots, *(a + (b - a) * i / divisions
                                  for a, b in zip(knots, knots[1:])
                                  for i in range(1, divisions))}, reverse=v0 > v1)
        parameters = [first + (v - v0) * (last - first) / (v1 - v0) for v in values]
        parameters[0], parameters[-1] = first, last
        cuts = [i for i, v in enumerate(values) if v in set(knots)]
        points, uv = [], []
        branch = None
        for v, parameter in zip(values, parameters):
            origin, finish = surface.Value(domain[0], v), surface.Value(domain[1], v)
            step = gp_Vec(origin, finish).Multiplied(1. / (domain[1] - domain[0]))
            base = gp_Vec(cylinder.Location(), origin).Subtracted(step.Multiplied(domain[0]))
            base.Subtract(axis.Multiplied(base.Dot(axis)))
            step.Subtract(axis.Multiplied(step.Dot(axis)))
            a, b, c = step.SquareMagnitude(), 2 * base.Dot(step), base.SquareMagnitude() - radius ** 2
            discriminant = b * b - 4 * a * c
            if a <= 1e-24 or discriminant <= 0 or not math.isfinite(discriminant):
                raise BoundaryError("The ruled support has no unique nearby transverse cylinder section.")
            roots = ((-b - math.sqrt(discriminant)) / (2 * a),
                     (-b + math.sqrt(discriminant)) / (2 * a))
            reference_u = side if complete_terminal else spline.pcurve.Value(parameter).X()
            nearest = 0 if abs(roots[0]-reference_u) < abs(roots[1]-reference_u) else 1
            if (abs(abs(roots[0]-reference_u) - abs(roots[1]-reference_u)) < 1e-12
                    or branch is not None and branch != nearest):
                raise BoundaryError("The original ruled trim does not identify one cylinder branch.")
            branch = nearest
            u = roots[branch]
            uv.append(gp_Pnt2d(u, v))
            points.append(surface.Value(u, v))
        points[0], points[-1] = anchors
        guide = _piecewise(parameters, points, cuts)
        guide.SetPole(1, anchors[0])
        guide.SetPole(guide.NbPoles(), anchors[1])
        if any(guide.Value(t).Coord() != p.Coord() for t, p in zip((first, last), anchors)):
            raise BoundaryError("The cylinder section changed an original 3-D endpoint.")
        endpoint_deviation(edge, guide, first, last)
        spline_pc = _piecewise(parameters, uv, cuts, True)
        if any(not domain[2] <= spline_pc.Pole(i).Y() <= domain[3]
               for i in range(1, spline_pc.NbPoles() + 1)):
            raise BoundaryError("The cylinder section leaves the original transverse source domain.")
        analytic_uv, reference = [], machined.pcurve.Value(first)
        for point in points:
            reference = align_periodic(reference,
                gp_Pnt2d(*ElSLib.Parameters_s(cylinder, point)), machined.adaptor)
            analytic_uv.append(reference)
        analytic_pc = _piecewise(parameters, analytic_uv, cuts, True)
        box = Bnd_Box2d()
        BndLib_Add2dCurve.AddOptimal_s(spline_pc, first, last, 0., box)
        bounds = (min(domain[0], box.GetXMin()), max(domain[1], box.GetXMax()), domain[2], domain[3])
        if tuple(bounds) != domain:
            updated, continuation = continue_finite_support(surface, bounds)
            if not _retained_ruled_span(surface, updated):
                raise BoundaryError("The cylinder continuation changed the retained source control net.")
        else:
            updated, continuation = surface, None
        residuals = [deviation(GeomAdaptor_Curve(guide, first, last),
                               Geom2dAdaptor_Curve(pc, first, last), support)
                     for pc, support in ((spline_pc, GeomAdaptor_Surface(updated)),
                                         (analytic_pc, machined.adaptor))]
        attempts.append({"divisionsPerSourceSpan": divisions, "stations": len(parameters),
                         "continuousResidualsMm": residuals})
        if not all(math.isfinite(value) and value < target for value in residuals):
            continue
        fits = {spline.face_index: TrimResult(spline_pc, residuals[0], "source-span-cylinder-section"),
                machined.face_index: TrimResult(analytic_pc, residuals[1], "source-span-cylinder-section")}
        boundary = CommonBoundary(guide, tuple(fits[t.face_index] for t in trims),
                                  max(adaptor.Value(t).Distance(guide.Value(t)) for t in parameters),
                                  None, "source-span-cylinder-section")
        evidence = {"sourceSpanCount": len(knots) - 1, "attempts": attempts,
                    "fitTargetMm": target, "retainedControlNetExactlyPreserved": True,
                    "activeSourceVInterval": [v0, v1], "completeTerminalRail": complete_terminal,
                    "sourceDomain": domain, "continuedDomain": bounds,
                    "sourceFaceIndex": spline.face_index, "continuation": continuation,
                    "sampledNearestGuideTraceDistanceMm": trace_displacement(
                        BRep_Tool.Curve_s(edge, first, last), guide, first, last),
                    "traceScope": "sampled diagnostic; not a whole-curve Hausdorff certificate"}
        return RuledCylinderSection(boundary, spline.face_index, tuple(bounds), evidence)
    raise BoundaryError("Source-span cylinder section failed both continuous native coedge checks: "
                        + repr(attempts))
