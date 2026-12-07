"""Prepare an original NURBS terminal boundary with the original 3-D endpoints.

No topology is mutated. Consumers independently fit both incident supports and
validate the entire private solid; this helper never qualifies a repair itself.
"""
from dataclasses import dataclass
import math

from OCP.BRep import BRep_Tool
from OCP.Geom import Geom_BSplineCurve, Geom_BSplineSurface
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.TopExp import TopExp
from OCP.collections import Array1_double

from reconstruction_curves import BoundaryError, edge_range, endpoint_deviation


@dataclass(frozen=True)
class TerminalIsocurveGuide:
    curve: object
    source_curve: object
    source_interval: tuple[float, float]
    fixed_parameter: float
    endpoint_corrections_mm: tuple[float, float]
    axis: int
    side: int

    def evidence(self):
        return {"method": "original-terminal-isocurve", "fixedAxis": self.axis,
                "side": self.side, "fixedParameter": self.fixed_parameter,
                "sourceInterval": self.source_interval,
                "sourceIsocurveEndpointCorrectionsMm": self.endpoint_corrections_mm,
                "original3DCurveEndpointsPreserved": True,
                "wholeGuideDistanceFromSourceIsocurveUpperBoundMm": max(self.endpoint_corrections_mm),
                "boundBasis": "unchanged positive rational weights and knots; convex hull of endpoint pole corrections"}


def terminal_isocurve_guide(edge, trim, axis: int, side: int) -> TerminalIsocurveGuide:
    """Extract, orient and reparameterize one finite source-iso subinterval.

    axis 0 fixes U and axis 1 fixes V; side 0/1 selects the lower/upper bound.
    Topological vertex tolerances only bound candidate correspondence. Actual
    3-D curve endpoints are restored exactly; neither vertices nor tolerances
    change. The returned convex-hull bound is for the anchored guide versus
    this same-parameter source isocurve, not versus the old 3-D guide.
    """
    if type(axis) is not int or axis not in (0, 1) or type(side) is not int or side not in (0, 1):
        raise BoundaryError("A terminal isocurve needs axis and side 0 or 1.")
    surface = trim.surface
    if trim.protected or not isinstance(surface, Geom_BSplineSurface):
        raise BoundaryError("A terminal guide needs an editable native B-spline support.")
    domain = surface.Bounds()
    fixed = domain[2 * axis + side]
    iso = (surface.UIso if axis == 0 else surface.VIso)(fixed)
    if not isinstance(iso, Geom_BSplineCurve) or any(iso.Weight(i) <= 0 for i in range(1, iso.NbPoles() + 1)):
        raise BoundaryError("The source terminal boundary has no positive native NURBS basis.")
    adaptor, first, last = edge_range(edge)
    anchors = [adaptor.Value(t) for t in (first, last)]
    low, high = iso.FirstParameter(), iso.LastParameter()
    if not all(math.isfinite(value) for value in (low, high)) or low >= high:
        raise BoundaryError("The source terminal boundary has no finite interval.")
    parameters = []
    for point in anchors:
        projected = GeomAPI_ProjectPointOnCurve(point, iso, low, high)
        choices = [(point.Distance(iso.Value(t)), t) for t in (low, high)]
        choices.extend((projected.Distance(i), projected.Parameter(i))
                       for i in range(1, projected.NbPoints() + 1))
        parameters.append(min(choices)[1])
    if parameters[0] == parameters[1]:
        raise BoundaryError("The original endpoints do not identify a finite source-iso subinterval.")
    curve = iso.Copy()
    curve.Segment(min(parameters), max(parameters), 1e-12)
    source_interval = (curve.FirstParameter(), curve.LastParameter())
    if parameters[0] > parameters[1]:
        curve.Reverse()
        source_interval = source_interval[::-1]
    base, end = curve.FirstParameter(), curve.LastParameter()
    knots = Array1_double(1, curve.NbKnots())
    for i in range(1, curve.NbKnots() + 1):
        knots.SetValue(i, first + (curve.Knot(i) - base) * (last - first) / (end - base))
    knots.SetValue(1, first)
    knots.SetValue(curve.NbKnots(), last)
    curve.SetKnots(knots)
    source_curve = curve.Copy()
    corrections = tuple(curve.Value(t).Distance(p) for t, p in zip((first, last), anchors))
    vertices = (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))
    if any(vertex.IsNull() or error > BRep_Tool.Tolerance_s(vertex)
           for vertex, error in zip(vertices, corrections)):
        raise BoundaryError("The original endpoints do not correspond within their saved vertex budgets.")
    curve.SetPole(1, anchors[0])
    curve.SetPole(curve.NbPoles(), anchors[1])
    if any(curve.Value(t).Coord() != p.Coord() for t, p in zip((first, last), anchors)):
        raise BoundaryError("The terminal guide changed an original 3-D endpoint.")
    endpoint_deviation(edge, curve, first, last)
    return TerminalIsocurveGuide(curve, source_curve, source_interval, fixed, corrections, axis, side)
