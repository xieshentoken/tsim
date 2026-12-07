"""Independently identify transported faces of a source-bound native ribbon."""

import math

from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_IN, TopAbs_REVERSED
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt2d, gp_Vec2d

from assembly_step import AREA_MM2, bounds, subshapes, surface_area
from reconstruction_curves import interval_samples
from reconstruction_protection import CONTACT_ROUNDOFF_MM, RAY_ROUNDOFF_MM, ContactPatch


def _traces(face):
    result = []
    for raw in subshapes(face, TopAbs_EDGE):
        edge = TopoDS.Edge(raw)
        if BRep_Tool.Degenerated_s(edge):
            return ()
        adaptor = BRepAdaptor_Curve(edge)
        limits = adaptor.FirstParameter(), adaptor.LastParameter()
        endpoints = [BRep_Tool.Pnt_s(v) for v in (TopExp.FirstVertex_s(edge, True), TopExp.LastVertex_s(edge, True))]
        result.append((edge, adaptor, limits, endpoints))
    return result


def _trace_drift(first, second):
    _, curve, interval, _ = first
    edge, other, target_interval, _ = second
    ts, us = (interval_samples(*part, 17) for part in (interval, target_interval))
    points = [curve.Value(t) for t in ts]
    projected = [other.Value(u) for u in us]
    direct = min(max(a.Distance(b) for a, b in zip(points, candidates, strict=True))
                 for candidates in (projected, reversed(projected)))
    if direct <= RAY_ROUNDOFF_MM:
        return direct
    target = BRep_Tool.Curve_s(edge, *target_interval)
    distances = []
    for point in points:
        fit = GeomAPI_ProjectPointOnCurve(point, target, *target_interval)
        distances.append(min(point.Distance(projected[0]), point.Distance(projected[-1]),
                             fit.LowerDistance() if fit.NbPoints() else math.inf))
    return max(distances)


def _same_perimeter(before, after):
    lhs, rhs = _traces(before), _traces(after)
    if not lhs or len(lhs) != len(rhs):
        return False
    used = set()
    for source in lhs:
        candidates = [i for i, target in enumerate(rhs) if i not in used and
                      all(a.Distance(b) <= RAY_ROUNDOFF_MM for a, b in zip(source[3], target[3], strict=True))]
        matches = [i for i in candidates if max(_trace_drift(source, rhs[i]), _trace_drift(rhs[i], source)) <= RAY_ROUNDOFF_MM]
        if len(matches) != 1:
            return False
        used.add(matches[0])
    return True


def _interior_witnesses(face, origin):
    support = BRep_Tool.Surface_s(face)
    uv = gp_Pnt2d(*origin)
    if BRepClass_FaceClassifier(face, uv, 1e-11).State() != TopAbs_IN:
        return ()
    samples = [uv]
    for edge, _, interval, _ in _traces(face):
        trim = BRep_Tool.CurveOnSurface_s(edge, face, *interval)
        if trim is None:
            return ()
        u, v = trim.Value(math.fsum(interval) / 2).Coord()
        inner = gp_Pnt2d((u + origin[0]) / 2, (v + origin[1]) / 2)
        if BRepClass_FaceClassifier(face, inner, 1e-11).State() == TopAbs_IN:
            samples.append(inner)
    return [support.Value(*point.Coord()) for point in samples]


def _same_trimmed_support(before, after, seed):
    first, second = (BRepAdaptor_Surface(face, False) for face in (before, after))
    if first.GetType() != second.GetType() or before.Orientation() != after.Orientation():
        return False
    points = _interior_witnesses(before, seed)
    opposite = BRep_Tool.Surface_s(after)
    projector = ShapeAnalysis_Surface(opposite)
    if len(points) < 3:
        return False
    for point in points:
        uv = projector.ValueOfUV(point, 1e-12)
        if (opposite.Value(*uv.Coord()).Distance(point) > RAY_ROUNDOFF_MM or
                BRepClass_FaceClassifier(after, uv, 1e-11).State() != TopAbs_IN):
            return False
    return _same_perimeter(before, after)



# The cylinder has constant physical area density R. Integrate its actual
# signed native pcurves by Green's formula rather than subtracting coarse face
# quadratures across two close, independently parameterized boundaries.
_GAUSS = (
    ((-0.7745966692414834, 5 / 9), (0.0, 8 / 9), (0.7745966692414834, 5 / 9)),
    ((-0.906179845938664, 0.236926885056189), (-0.5384693101056831, 0.4786286704993665),
     (0.0, 0.5688888888888889), (0.5384693101056831, 0.4786286704993665),
     (0.906179845938664, 0.236926885056189)),
)


def _signed_trim_area(curve, interval, u0, order):
    low, high = interval
    stations = list(interval_samples(low, high, 33))
    if isinstance(curve, Geom2d_BSplineCurve):
        stations.extend(curve.Knot(i) for i in range(1, curve.NbKnots() + 1) if low < curve.Knot(i) < high)
    stations = sorted(set(stations))
    terms = []
    for a, b in zip(stations, stations[1:]):
        mid, half = (a + b) / 2, (b - a) / 2
        for x, weight in order:
            value, tangent = gp_Pnt2d(), gp_Vec2d()
            curve.D1(mid + x * half, value, tangent)
            terms.append((value.X() - u0) * tangent.Y() * weight * half)
    return math.fsum(terms)


def signed_trim_integrals(trims, origin):
    """Integrate oriented coedges in area-preserving chart coordinates."""
    return tuple(math.fsum(direction * _signed_trim_area(curve, interval, origin, rule)
                           for curve, interval, direction in trims) for rule in _GAUSS)


def ribbon_patch_area(face):
    """Measure the actual trimmed physical patch with independent integration orders."""
    adaptor = BRepAdaptor_Surface(face)
    if adaptor.GetType() != GeomAbs_Cylinder:
        return surface_area(face)
    traces = _traces(face)
    if not traces:
        raise ValueError("The cylindrical trim lacks an oriented physical perimeter.")
    radius = adaptor.Cylinder().Radius()
    angular_origin = adaptor.FirstUParameter()
    trims = []
    for edge, _, interval, _ in traces:
        curve = BRep_Tool.CurveOnSurface_s(edge, face, *interval)
        if curve is None:
            raise ValueError("The cylindrical trim lacks its native parametric boundary.")
        trims.append((curve, interval, -1 if edge.Orientation() == TopAbs_REVERSED else 1))
    terms = [abs(value * radius) for value in signed_trim_integrals(trims, angular_origin)]
    if not all(math.isfinite(n) and n > 0 for n in terms) or abs(terms[0] - terms[1]) > AREA_MM2:
        raise ValueError("Independent native cylinder integrals disagree on the measured interface area.")
    return terms[-1]


def readback_ribbon_patches(shape, expected, witnesses):
    """Match support interior and every oriented physical coedge, after an area prefilter."""
    result = []
    faces = [(TopoDS.Face(raw), bounds(raw)) for raw in subshapes(shape, TopAbs_FACE)]
    for receipt, seed in zip(expected, witnesses, strict=True):
        candidates = []
        for face, extents in faces:
            if any(abs(a - b) > CONTACT_ROUNDOFF_MM for a, b in zip(extents, receipt.bounds, strict=True)):
                continue
            if not _same_trimmed_support(receipt.face, face, seed):
                continue
            area = ribbon_patch_area(face)
            if math.isfinite(area) and abs(area - receipt.area) <= AREA_MM2:
                candidates.append(ContactPatch(extents, area, face))
        if len(candidates) != 1 or any(candidates[0].face.IsSame(previous.face) for previous in result):
            raise ValueError("Independent STEP readback cannot recover one certified natural atlas support and trim.")
        result.append(candidates[0])
    return result
