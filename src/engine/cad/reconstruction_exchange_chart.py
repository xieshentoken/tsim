"""Recondition a STEP-sensitive B-spline chart without moving its physical support."""

import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.Geom import Geom_BSplineSurface
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_Line, Geom2d_TrimmedCurve
from OCP.Geom2dConvert import Geom2dConvert
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double
from OCP.gp import gp_Pnt2d

from assembly_repair import valid
from assembly_step import subshapes
from reconstruction_curves import interval_samples
from reconstruction_natural_topology import attach_exact_trim


_PROBE_MM = 1e-6
_ROUNDOFF_MM = 1e-10


def _scale_for(adaptor):
    resolutions = [adaptor.UResolution(_PROBE_MM), adaptor.VResolution(_PROBE_MM)]
    if not all(math.isfinite(n) and n > 0 for n in resolutions):
        raise ValueError("The original B-spline chart has no finite two-axis resolution.")
    axis = min(range(2), key=resolutions.__getitem__)
    factor = resolutions[1 - axis] / resolutions[axis]
    if not 8 <= factor <= 4096:
        raise ValueError("The affected support has no bounded measurable chart imbalance.")
    return axis, 2 ** math.ceil(math.log2(factor))


def _mapped(coords, axis, scale):
    return tuple(value * scale if i == axis else value for i, value in enumerate(coords))


def _scaled_support(original, axis, scale):
    if not isinstance(original, Geom_BSplineSurface) or original.IsUPeriodic() or original.IsVPeriodic():
        raise ValueError("Chart balancing requires a nonperiodic native B-spline support.")
    result = original.Copy()
    count, lookup, set_knots = ((result.NbUKnots, result.UKnot, result.SetUKnots) if axis == 0 else
                                (result.NbVKnots, result.VKnot, result.SetVKnots))
    total = count()
    values = Array1_double(1, total)
    for i in range(1, total + 1):
        values.SetValue(i, lookup(i) * scale)
    set_knots(values)
    return result


def _scaled_trim(original, limits, axis, scale):
    if isinstance(original, Geom2d_BSplineCurve):
        result = original.Copy()
    elif isinstance(original, Geom2d_Line):
        result = Geom2dConvert.CurveToBSplineCurve_s(Geom2d_TrimmedCurve(original, *limits))
    else:
        raise ValueError("Chart balancing cannot preserve this native perimeter representation exactly.")
    for i in range(1, result.NbPoles() + 1):
        result.SetPole(i, gp_Pnt2d(*_mapped(result.Pole(i).Coord(), axis, scale)))
    return result


def _perimeter(face, original_support, new_support, axis, scale):
    records = []
    for item in subshapes(face, TopAbs_EDGE):
        edge = TopoDS.Edge(item)
        if BRep_Tool.Degenerated_s(edge) or BRep_Tool.IsClosed_s(edge, face):
            raise ValueError("Chart balancing requires a bounded non-seam perimeter.")
        adaptor = BRepAdaptor_Curve(edge)
        limits = adaptor.FirstParameter(), adaptor.LastParameter()
        prior = BRep_Tool.CurveOnSurface_s(edge, face, *limits)
        curve = _scaled_trim(prior, limits, axis, scale)
        displacement = max(original_support.Value(*prior.Value(t).Coord()).Distance(new_support.Value(*curve.Value(t).Coord()))
                           for t in interval_samples(*limits, 129))
        if displacement > _ROUNDOFF_MM:
            raise ValueError("An affine chart conversion changed the physical native trim.")
        records.append((edge, curve, limits, displacement))
    if not records:
        raise ValueError("The support has no verified finite native boundary.")
    return records


def _limits(solid):
    return tuple(tuple(BRep_Tool.Tolerance_s(cast(item)) for item in subshapes(solid, kind))
                 for kind, cast in ((TopAbs_FACE, TopoDS.Face), (TopAbs_EDGE, TopoDS.Edge), (TopAbs_VERTEX, TopoDS.Vertex)))


def balance_bspline_chart(solid, face_index):
    """Apply a dyadic native-axis change to a measured, exchange-sensitive support."""
    private = BRepBuilderAPI_Copy(solid, False, False).Shape()
    faces = subshapes(private, TopAbs_FACE)
    if type(face_index) is not int or not 1 <= face_index <= len(faces):
        raise ValueError("Chart balancing must identify one existing native support face.")
    face = TopoDS.Face(faces[face_index - 1])
    axis, scale = _scale_for(BRepAdaptor_Surface(face, False))
    location = TopLoc_Location()
    original = BRep_Tool.Surface_s(face, location)
    adjusted = _scaled_support(original, axis, scale)
    records = _perimeter(face, original, adjusted, axis, scale)
    low_u, high_u, low_v, high_v = original.Bounds()
    movement = max(original.Value(u, v).Distance(adjusted.Value(*_mapped((u, v), axis, scale)))
                   for u in interval_samples(low_u, high_u, 33) for v in interval_samples(low_v, high_v, 33))
    if movement > _ROUNDOFF_MM:
        raise ValueError("The affine parameters do not reproduce the original support.")
    builder = BRep_Builder()
    builder.UpdateFace(face, adjusted, location, BRep_Tool.Tolerance_s(face))
    residuals = [attach_exact_trim(builder, edge, face, curve, limits, BRep_Tool.Tolerance_s(edge))
                 for edge, curve, limits, _ in records]
    if _limits(solid) != _limits(private) or not all(valid(private)):
        raise ValueError("Chart balancing changed native entity limits or ordinary/exact validity.")
    return private, {"faceIndex": face_index, "axis": "uv"[axis], "dyadicScale": scale,
                     "maxPhysicalSurfaceDriftMm": movement, "maxPhysicalTrimDriftMm": max(r[-1] for r in records),
                     "maxRetainedNativeTrimResidualMm": max(residuals), "nativeEntityTolerancesPreserved": True}
