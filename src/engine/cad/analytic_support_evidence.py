"""Finite source-edge witnesses against unrestricted native analytic supports.

A witness yields a numerical lower bound on the maximum edge/support distance.
Failing to find one is never an upper bound or a source-validity certificate.
"""
import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.Geom import Geom_Plane, Geom_CylindricalSurface
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Cylinder
from OCP.gp import gp_Pnt

INTERVALS = 128


def measure_support_distance(edge, face, tolerance, *, legacy_parameter=None):
    """Called only for reported failed edge relations, never all source faces."""
    if BRep_Tool.Degenerated_s(edge):
        return None
    surface = BRepAdaptor_Surface(face, False)
    kind = surface.GetType()
    if kind not in (GeomAbs_Plane, GeomAbs_Cylinder):
        return None
    curve = BRepAdaptor_Curve(edge)
    if not curve.Is3DCurve():
        return None
    first, last = curve.FirstParameter(), curve.LastParameter()
    if not all(math.isfinite(v) for v in (first, last, tolerance)) or first > last or tolerance < 0:
        return None
    geometry = surface.Plane() if kind == GeomAbs_Plane else surface.Cylinder()
    axis = geometry.Axis()
    origin, direction = axis.Location().Coord(), axis.Direction().Coord()
    norm = math.hypot(*direction)
    parameters = {first + (last-first)*i/INTERVALS for i in range(INTERVALS+1)}
    if legacy_parameter is not None and math.isfinite(legacy_parameter) and first <= legacy_parameter <= last:
        parameters.add(legacy_parameter)

    def evaluate(parameter):
        point = curve.Value(parameter).Coord()
        vector = [a-b for a, b in zip(point, origin)]
        if kind == GeomAbs_Plane:
            signed = math.fsum(a*b for a, b in zip(vector, direction))/norm
            closest = [p-signed*d/norm for p, d in zip(point, direction)]
            distance = abs(signed)
        else:
            along = math.fsum(a*b for a, b in zip(vector, direction))/(norm*norm)
            radial = [v-along*d for v, d in zip(vector, direction)]
            length = math.hypot(*radial)
            if length == 0:
                return None
            closest = [a+along*d+geometry.Radius()*r/length for a, d, r in zip(origin, direction, radial)]
            distance = abs(length-geometry.Radius())
        if not all(math.isfinite(v) for v in (*point, *closest, distance)):
            return None
        return distance, parameter, point, closest

    measured = [row for parameter in sorted(parameters) if (row := evaluate(parameter)) is not None]
    if not measured:
        return None
    distance, parameter, point, closest = max(measured, key=lambda row: row[0])
    margin = max(1e-10, 128*max(math.ulp(v) for v in (*point, *origin, geometry.Radius() if kind == GeomAbs_Cylinder else 1.0)))
    if distance > tolerance+margin:
        # Independently evaluate the actual 3D guide, then project onto a new
        # untrimmed analytic surface. Neither operation uses the old pcurve.
        raw = BRep_Tool.Curve_s(edge, first, last)
        if raw is None:
            return None
        independent = raw.Value(parameter)
        coordinate_difference = independent.Distance(gp_Pnt(*point))
        analytic = Geom_Plane(geometry) if kind == GeomAbs_Plane else Geom_CylindricalSurface(geometry)
        projected = GeomAPI_ProjectPointOnSurf(independent, analytic)
        if projected.NbPoints() < 1 or not math.isfinite(projected.LowerDistance()):
            return None
        margin = max(margin, 4*coordinate_difference, 4*abs(distance-projected.LowerDistance()))
        distance = min(distance, projected.LowerDistance())
    lower = max(0.0, math.nextafter(distance-margin, -math.inf))
    return {"method": "sampled-original-3d-curve-analytic-support-v1",
            "supportKind": "Plane" if kind == GeomAbs_Plane else "Cylinder",
            "status": "exceeds_saved_tolerance" if lower > tolerance else "not_detected_in_samples",
            "coverage": "finite-samples-not-absence-proof", "sampleCount": len(measured),
            "parameterRange": [first, last], "parameter": parameter, "pointMm": point,
            "closestPointMm": closest, "distanceMm": distance, "lowerBoundMm": lower,
            "numericalMarginMm": margin, "toleranceMm": tolerance}
