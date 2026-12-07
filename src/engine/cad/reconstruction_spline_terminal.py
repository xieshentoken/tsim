"""Fit an existing NURBS boundary shared with a second spline support."""
import math

from OCP.BRep import BRep_Tool
from OCP.Geom import Geom_BSplineSurface
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_Line
from OCP.GeomAdaptor import GeomAdaptor_Curve

from reconstruction_curves import CommonBoundary, deviation, edge_range, fit_trim, interval_samples, trace_displacement
from reconstruction_terminal_isocurve import terminal_isocurve_guide


def fit_spline_terminal_boundary(edge, trims, fit_mm):
    if len(trims) != 2 or any(trim.protected or not isinstance(trim.surface, Geom_BSplineSurface)
                              for trim in trims):
        return None
    adaptor, first, last = edge_range(edge)
    candidates = []
    for trim in trims:
        pc = BRep_Tool.CurveOnSurface_s(edge, trim.face, first, last)
        if isinstance(pc, Geom2d_Line):
            uv = [pc.Value(t).Coord() for t in (first,last)]
        elif isinstance(pc, Geom2d_BSplineCurve) and all(pc.Weight(i)>0 for i in range(1,pc.NbPoles()+1)):
            uv = [pc.Pole(i).Coord() for i in range(1, pc.NbPoles()+1)]
        else:
            continue
        # A damaged pcurve may bow away from its terminal coordinate. Both
        # endpoints must still identify that side, and the entire positive
        # control hull must stay in its half of the source chart.
        bounds = trim.surface.Bounds()
        for axis in (0,1):
            for side in (0,1):
                fixed = bounds[2*axis+side]
                middle = (bounds[2*axis] + bounds[2*axis+1])/2
                sign = 1 if side else -1
                if (all(pc.Value(t).Coord()[axis] == fixed for t in (first,last)) and
                        all(sign*(p[axis]-middle) > 0 for p in uv)):
                    candidates.append((trim,axis,side))
    if len(candidates)!=1:
        return None
    trim,axis,side = candidates[0]
    verified = terminal_isocurve_guide(edge,trim,axis,side)
    if max(verified.endpoint_corrections_mm) >= fit_mm:
        return None
    guide = verified.curve
    native = GeomAdaptor_Curve(guide,first,last)
    fits = [fit_trim(guide,native,item,first,last,fit_mm) for item in trims]
    if not all(fits):
        return None
    original = BRep_Tool.Curve_s(edge,first,last)
    displacement = max(adaptor.Value(t).Distance(guide.Value(t)) for t in interval_samples(first,last,65))
    nearest = trace_displacement(original,guide,first,last)
    # The original coedge can already miss its 3-D curve by more than its
    # nominal tolerance. Limit this terminal substitution to the measured
    # original inconsistency while both new coedges must meet the native fit.
    original_discrepancy = deviation(adaptor,trim.pcurve,trim.adaptor)
    if not all(math.isfinite(v) for v in (original_discrepancy, displacement, nearest)):
        return None
    if min(displacement, nearest) > max(fit_mm, original_discrepancy):
        return None
    return CommonBoundary(guide,tuple(fits),displacement,nearest,
                          'original-spline-terminal-trace')
