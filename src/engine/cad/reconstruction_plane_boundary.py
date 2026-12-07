"""Fit a native terminal NURBS boundary on a planar incident support.

Plane membership is bounded by the whole positive rational control hull. The
anchored guide and both complete coedges must then satisfy their saved budget.
No source support, vertex, or tolerance is modified by this preparatory fit.
"""
import math

from OCP.BRep import BRep_Tool
from OCP.ElSLib import ElSLib
from OCP.Geom import Geom_BSplineSurface
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.GeomAbs import GeomAbs_Plane
from OCP.GeomAdaptor import GeomAdaptor_Curve
from OCP.collections import Array1_double, Array1_gp_Pnt2d, Array1_int
from OCP.gp import gp_Pnt2d, gp_Vec

from reconstruction_curves import (
    BoundaryError, CommonBoundary, NATIVE_ERRORS, TrimResult, deviation,
    edge_range, fit_trim, trace_displacement,
)
from reconstruction_terminal_isocurve import terminal_isocurve_guide


def fit_plane_terminal_boundary(edge, trims, fit_mm):
    """Return (CommonBoundary, evidence), or None for another support family."""
    if len(trims) != 2 or any(trim.protected for trim in trims):
        return None
    pairs = [(a, b) for a, b in (trims, trims[::-1])
             if isinstance(a.surface, Geom_BSplineSurface)
             and b.adaptor.GetType() == GeomAbs_Plane]
    if len(pairs) != 1:
        return None
    spline, planar = pairs[0]
    native_tolerance = BRep_Tool.Tolerance_s(edge)
    target = min(float(fit_mm), .99 * native_tolerance)
    if not math.isfinite(target) or target <= 0:
        raise BoundaryError("A native plane-boundary fit needs a positive saved target.")
    adaptor, first, last = edge_range(edge)
    plane = planar.adaptor.Plane()
    normal = gp_Vec(plane.Axis().Direction())
    attempted, candidates = [], []
    for axis in (0, 1):
        for side in (0, 1):
            value = spline.surface.Bounds()[2 * axis + side]
            iso = (spline.surface.UIso if axis == 0 else spline.surface.VIso)(value)
            if any(iso.Weight(i) <= 0 for i in range(1, iso.NbPoles() + 1)):
                continue
            plane_bound = max(abs(gp_Vec(plane.Location(), iso.Pole(i)).Dot(normal))
                              for i in range(1, iso.NbPoles() + 1))
            if plane_bound >= target / 4:
                continue
            try:
                prepared = terminal_isocurve_guide(edge, spline, axis, side)
                candidates.append((max(prepared.endpoint_corrections_mm), prepared, plane_bound))
            except NATIVE_ERRORS as error:
                attempted.append({"axis": axis, "side": side, "reason": str(error)})
    for _, prepared, plane_bound in sorted(candidates, key=lambda item: item[0]):
        guide = prepared.curve
        poles = Array1_gp_Pnt2d(1, guide.NbPoles())
        weights = Array1_double(1, guide.NbPoles())
        knots, multiplicities = Array1_double(1, guide.NbKnots()), Array1_int(1, guide.NbKnots())
        for i in range(1, guide.NbPoles() + 1):
            poles.SetValue(i, gp_Pnt2d(*ElSLib.Parameters_s(plane, guide.Pole(i))))
            weights.SetValue(i, guide.Weight(i))
        for i in range(1, guide.NbKnots() + 1):
            knots.SetValue(i, guide.Knot(i))
            multiplicities.SetValue(i, guide.Multiplicity(i))
        planar_pc = Geom2d_BSplineCurve(poles, weights, knots, multiplicities, guide.Degree(), False)
        curve_adaptor = GeomAdaptor_Curve(guide, first, last)
        planar_residual = deviation(curve_adaptor,
            Geom2dAdaptor_Curve(planar_pc, first, last), planar.adaptor)
        if not math.isfinite(planar_residual) or planar_residual >= target:
            attempted.append({"axis": prepared.axis, "side": prepared.side,
                              "reason": "The anchored guide exceeds its saved plane-coedge target."})
            continue
        fitted = fit_trim(guide, curve_adaptor, spline, first, last, target)
        if fitted is None:
            attempted.append({"axis": prepared.axis, "side": prepared.side,
                              "reason": "The complete source spline coedge does not meet its saved target."})
            continue
        matched = {spline.face_index: fitted,
                   planar.face_index: TrimResult(planar_pc, planar_residual, "positive-control-hull-plane")}
        original = BRep_Tool.Curve_s(edge, first, last)
        boundary = CommonBoundary(guide, tuple(matched[t.face_index] for t in trims),
            max(adaptor.Value(t).Distance(guide.Value(t)) for t in (first, last)),
            trace_displacement(original, guide, first, last), "native-terminal-plane-boundary")
        evidence = {**prepared.evidence(), "sourceFaceIndex": spline.face_index,
                    "planeFaceIndex": planar.face_index, "sourceWholeIsocurvePlaneBoundMm": plane_bound,
                    "planeBoundBasis": "complete positive rational control hull",
                    "fitTargetMm": target, "sourceNativeToleranceMm": native_tolerance,
                    "continuousResidualsMm": [matched[t.face_index].distance for t in trims],
                    "splineTrimMethod": fitted.method, "supportsUnchanged": True,
                    "sourceTrimDomain": spline.surface.Bounds(),
                    "traceScope": "sampled nearest-trace diagnostic; not whole-material proof"}
        return boundary, evidence
    raise BoundaryError("No original terminal plane boundary met both native coedge budgets: " + repr(attempted))
