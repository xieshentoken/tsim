"""Independently confirm the side of a bounded, nonperiodic native face wire."""

import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.Geom2d import Geom2d_Line, Geom2d_TrimmedCurve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.Geom2dInt import Geom2dInt_GInter
from OCP.IntRes2d import IntRes2d_In, IntRes2d_Out
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax2d, gp_Dir2d

from assembly_step import subshapes


_CHART_ROUNDOFF = 1e-12
_DIRECTIONS = ((1., 0.), (0., 1.), (1., .389), (-1., .553), (-.173, -1.), (.817, -1.))


def _finite_curves(face):
    support = BRepAdaptor_Surface(face, False)
    if support.IsUPeriodic() or support.IsVPeriodic():
        return []
    curves = []
    for item in subshapes(face, TopAbs_EDGE):
        edge = TopoDS.Edge(item)
        if BRep_Tool.Degenerated_s(edge) or BRep_Tool.IsClosed_s(edge, face):
            return []
        trim = BRepAdaptor_Curve2d(edge, face)
        first, last = trim.FirstParameter(), trim.LastParameter()
        if not all(math.isfinite(t) for t in (first, last)) or first >= last:
            return []
        curve = BRep_Tool.CurveOnSurface_s(edge, face, first, last)
        native = Geom2d_TrimmedCurve(curve, first, last, True, False)
        curves.append((Geom2dAdaptor_Curve(native), first, last))
    return curves


def _crossing_parity(curves, point, direction):
    line = Geom2dAdaptor_Curve(Geom2d_Line(gp_Ax2d(point, gp_Dir2d(*direction))))
    stations = []
    for curve, lo, hi in curves:
        cut = Geom2dInt_GInter(line, curve, _CHART_ROUNDOFF, _CHART_ROUNDOFF)
        if not cut.IsDone() or cut.NbSegments():
            return None
        for i in range(1, cut.NbPoints() + 1):
            crossing = cut.Point(i)
            param = crossing.ParamOnFirst()
            if param < -10 * _CHART_ROUNDOFF:
                continue
            trim_param = crossing.ParamOnSecond()
            if (param < 10 * _CHART_ROUNDOFF or min(trim_param - lo, hi - trim_param) < 10 * _CHART_ROUNDOFF or
                    crossing.TransitionOfFirst().TransitionType() not in (IntRes2d_In, IntRes2d_Out)):
                return None
            stations.append(param)
    stations.sort()
    if any(b - a <= 10 * _CHART_ROUNDOFF for a, b in zip(stations, stations[1:])):
        return None
    return len(stations) % 2


def proven_outside_trim(face, chart_point):
    """Prove exterior in several directions, rejecting ambiguous/tangent crossings."""
    try:
        curves = _finite_curves(face)
        if not curves or not all(math.isfinite(value) for value in chart_point.Coord()):
            return False
        parities = [_crossing_parity(curves, chart_point, direction) for direction in _DIRECTIONS]
        return parities.count(0) >= 3 and 1 not in parities
    except (RuntimeError, TypeError, Standard_Failure):
        return False
