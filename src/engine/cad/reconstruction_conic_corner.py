"""Measure a frozen conic guide's finite junction against an original support."""
from dataclasses import dataclass
from math import isfinite

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.gp import gp_Pnt, gp_Pnt2d, gp_Vec

from reconstruction_curves import BoundaryError, interval_samples


ROOT_RESIDUAL_MM = 2e-12
SOURCE_WITNESS_DRIFT_MM = 1e-9


@dataclass(frozen=True)
class CornerRoot:
    parameter: float
    position: gp_Pnt
    evidence: dict


def _signed_station(guide, surface, adaptor, parameter):
    position, tangent = gp_Pnt(), gp_Vec()
    guide.D1(parameter, position, tangent)
    project = GeomAPI_ProjectPointOnSurf(position, surface)
    if not project.IsDone() or not project.NbPoints():
        raise BoundaryError("The finite conic station has no projection on the original continuation support.")
    uv = project.LowerDistanceParameters()
    distance = project.LowerDistance()
    for i in range(1, project.NbPoints() + 1):
        if abs(distance - project.Distance(i)) > ROOT_RESIDUAL_MM:
            continue
        other_uv = project.Parameters(i)
        differences = [a-b for a, b in zip(uv, other_uv, strict=True)]
        for j, periodic in enumerate((adaptor.IsUPeriodic(), adaptor.IsVPeriodic())):
            if periodic:
                period = (adaptor.UPeriod, adaptor.VPeriod)[j]()
                differences[j] -= period * round(differences[j]/period)
        if (max(map(abs, differences)) > SOURCE_WITNESS_DRIFT_MM
                or project.Point(i).Distance(project.NearestPoint()) > SOURCE_WITNESS_DRIFT_MM):
            raise BoundaryError("The conic station has multiple nearest continuation support branches.")
    point, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    adaptor.D1(*uv, point, du, dv)
    normal = du.Crossed(dv)
    if normal.SquareMagnitude() <= 1e-25 or tangent.SquareMagnitude() <= 1e-25:
        raise BoundaryError("The finite conic junction has a singular support or guide derivative.")
    normal.Normalize()
    signed = normal.Dot(gp_Vec(point, position))
    return position, uv, distance, signed, normal.Dot(tangent)


def measure_retained_support_junction(guide, support_face, bracket, original_anchor, max_span_mm):
    """Solve one transverse root on original supports in the approved finite guide interval.

    The guide is independently constructed from the retained occurrence's
    original conic and spline charts. The returned point may be outside the
    original trim; only its mathematical support is used in this measurement.
    """
    first, last = bracket
    if (not all(isfinite(n) for n in (first, last, max_span_mm)) or not max_span_mm > 0.
            or not guide.bounds[0] <= first < last <= guide.bounds[1]):
        raise BoundaryError("The approved conic junction bracket leaves its certified guide.")
    surface = BRep_Tool.Surface_s(support_face)
    adaptor = BRepAdaptor_Surface(support_face, False)
    stations = [_signed_station(guide.curve, surface, adaptor, t) for t in interval_samples(first, last, 17)]
    left, right = stations[0][3], stations[-1][3]
    if (left * right >= 0. or any(row[4] * (right - left) <= 0. for row in stations)
            or any(row[0].Distance(original_anchor) > max_span_mm for row in stations)):
        raise BoundaryError("The conic junction has no isolated signed crossing inside the approved physical envelope.")
    low, high = first, last
    for _ in range(60):
        center = (low + high) / 2.
        point, uv, distance, signed, derivative = _signed_station(guide.curve, surface, adaptor, center)
        if distance <= ROOT_RESIDUAL_MM:
            break
        if (signed < 0.) == (left < 0.):
            low = center
        else:
            high = center
    else:
        raise BoundaryError("The signed continuation support root could not be resolved.")
    if derivative * (right - left) <= 0. or point.Distance(original_anchor) > max_span_mm:
        raise BoundaryError("The measured conic junction is outside the approved source branch.")
    support_bounds = surface.Bounds()
    if any(not support_bounds[2*i] <= value <= support_bounds[2*i+1] for i, value in enumerate(uv)):
        raise BoundaryError("The measured conic junction lies outside the original mathematical support domain.")
    state = BRepClass_FaceClassifier(support_face, gp_Pnt2d(*uv), 1e-11).State()
    return CornerRoot(center, point, {
        "sourceGuideParameterInterval": [first, last],
        "rootParameter": center,
        "signedBracketDistancesMm": [left, right],
        "rootSupportResidualMm": distance,
        "originalAnchorMm": original_anchor.Coord(),
        "junctionMm": point.Coord(),
        "endpointDisplacementMm": point.Distance(original_anchor),
        "originalSupportUv": uv,
        "originalSupportUvBounds": support_bounds,
        "originalTrimClassification": state.name,
    })
