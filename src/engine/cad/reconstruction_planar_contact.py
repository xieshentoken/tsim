"""Reconcile a changed numerical area estimate against an immutable planar contact."""

import math
from dataclasses import dataclass

from OCP.BOPAlgo import BOPAlgo_COMMON
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepGProp import BRepGProp
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer
from OCP.Geom2d import Geom2d_BSplineCurve, Geom2d_TrimmedCurve
from OCP.Geom2dAPI import Geom2dAPI_ProjectPointOnCurve
from OCP.GeomAbs import GeomAbs_Plane
from OCP.GProp import GProp_GProps
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_OUT, TopAbs_WIRE
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Pnt2d, gp_Vec2d

from assembly_step import AREA_MM2, subshapes
from reconstruction_curves import NATIVE_ERRORS, interval_samples
from reconstruction_natural_contact import signed_trim_integrals
from reconstruction_protection import CONTACT_ROUNDOFF_MM, contact_patches, equivalent_patches
from reconstruction_rays import AXES, RAY_ROUNDOFF_MM


@dataclass
class Coedge:
    curve: object
    support: object
    interval: tuple
    direction: int

    def ends(self):
        values = [self.lift(t) for t in self.interval]
        return values if self.direction > 0 else values[::-1]

    def lift(self, t):
        return self.support.Value(*self.curve.Value(t).Coord())

    def stations(self):
        low, high = self.interval
        values = set(interval_samples(low, high, 33))
        curve = self.curve.BasisCurve() if isinstance(self.curve, Geom2d_TrimmedCurve) else self.curve
        if isinstance(curve, Geom2d_BSplineCurve):
            knots = sorted({low, high, *(curve.Knot(i) for i in range(1, curve.NbKnots() + 1)
                                          if low < curve.Knot(i) < high)})
            values.update(knots)
            values.update((a + b) / 2 for a, b in zip(knots, knots[1:]))
        return sorted(values)


def _plane(face, axis, position):
    adaptor = BRepAdaptor_Surface(face)
    if adaptor.GetType() != GeomAbs_Plane:
        raise ValueError("Planar contact reconciliation requires the approved world plane.")
    plane = adaptor.Plane()
    direction = plane.Axis().Direction().Coord()
    if (any(abs(direction[i]) > 1e-13 for i in range(3) if i != axis) or
            abs(plane.Location().Coord()[axis] - position) > max(1e-12, 32 * math.ulp(position))):
        raise ValueError("The approved contact plane moved or a real separation replaced the contact.")


def _closed_wires(face):
    support = BRep_Tool.Surface_s(face)
    wires = []
    for wire in subshapes(face, TopAbs_WIRE):
        cursor = BRepTools_WireExplorer(TopoDS.Wire(wire), face)
        coedges = []
        while cursor.More():
            edge = cursor.Current()
            interval = BRep_Tool.Range_s(edge, face)
            curve = BRep_Tool.CurveOnSurface_s(edge, face, *interval)
            if (curve is None or BRep_Tool.Degenerated_s(edge) or interval[0] >= interval[1] or
                    not all(math.isfinite(n) for n in interval)):
                raise ValueError("The approved contact does not expose a complete physical coedge.")
            coedges.append(Coedge(curve, support, interval, 1 if edge.Orientation() == TopAbs_FORWARD else -1))
            cursor.Next()
        if not coedges or len(coedges) != len(subshapes(wire, TopAbs_EDGE)):
            raise ValueError("The approved contact trim does not expose a complete directed wire.")
        ends = [coedge.ends() for coedge in coedges]
        if any(end.Distance(ends[(i + 1) % len(ends)][0]) > RAY_ROUNDOFF_MM for i, (_, end) in enumerate(ends)):
            raise ValueError("The approved contact has an open lifted trim boundary.")
        wires.append((wire.IsSame(BRepTools.OuterWire_s(face)), coedges))
    if sum(outer for outer, _ in wires) != 1:
        raise ValueError("The approved contact does not have one unambiguous outer wire.")
    return wires


def _area(face, wires):
    trims = [(edge.curve, edge.interval, edge.direction) for _, wire in wires for edge in wire]
    origin = BRepTools.UVBounds_s(face)[0]
    measurements = [abs(value) for value in signed_trim_integrals(trims, origin)]
    adaptive_errors = []
    for relative in (1e-10, 1e-12):
        props = GProp_GProps()
        estimate = BRepGProp.SurfaceProperties_s(face, props, relative, False)
        area = props.Mass()
        if not (math.isfinite(estimate) and 0 <= estimate and math.isfinite(area) and area > 0):
            raise ValueError("Independent adaptive integration failed for an approved planar contact.")
        if estimate * area > AREA_MM2 / 8:
            raise ValueError("The approved contact's adaptive area is numerically unresolved.")
        measurements.append(area)
        adaptive_errors.append(estimate * area)
    uncertainty = max(max(measurements) - min(measurements), *adaptive_errors)
    if any(not math.isfinite(area) or area <= 0 for area in measurements) or uncertainty > AREA_MM2 / 8:
        raise ValueError("Adaptive and signed-coedge integrals do not converge for the approved contact.")
    return measurements[-1], uncertainty


def _trim_distance(first, second):
    inverse = ShapeAnalysis_Surface(second.support)
    result = 0.
    low, high = second.interval
    reverse_ends = second.curve.Value(low), second.curve.Value(high)
    for t in first.stations():
        point = first.lift(t)
        uv = inverse.ValueOfUV(point, 1e-12)
        projection = Geom2dAPI_ProjectPointOnCurve(uv, second.curve, low, high)
        nearest = min(uv.Distance(reverse_ends[0]), uv.Distance(reverse_ends[1]),
                      projection.LowerDistance() if projection.NbPoints() else math.inf)
        result = max(result, math.hypot(nearest, second.support.Value(*uv.Coord()).Distance(point)))
        if result > RAY_ROUNDOFF_MM:
            break
    return result


def _wire_match(source, candidate):
    if len(source) != len(candidate):
        return None
    remaining = set(range(len(candidate)))
    maximum = 0.
    mapped = []
    for edge in source:
        options = []
        ends = edge.ends()
        for i in sorted(remaining):
            trial = candidate[i]
            other = trial.ends()
            if min(max(p.Distance(q) for p, q in zip(ends, values, strict=True))
                   for values in (other, other[::-1])) > RAY_ROUNDOFF_MM:
                continue
            drift = max(_trim_distance(edge, trial), _trim_distance(trial, edge))
            if drift <= RAY_ROUNDOFF_MM:
                options.append((i, drift))
        if len(options) != 1:
            return None
        i, drift = options[0]
        mapped.append(i)
        remaining.remove(i)
        maximum = max(maximum, drift)
    steps = {(j - i) % len(mapped) for i, j in zip(mapped, mapped[1:] + mapped[:1], strict=True)}
    return maximum if steps <= {1 % len(mapped)} or steps <= {(len(mapped) - 1) % len(mapped)} else None


def _sides(face, other, coedges):
    inverse = ShapeAnalysis_Surface(BRep_Tool.Surface_s(other))
    checks = 0
    for coedge in coedges:
        low, high = coedge.interval
        for fraction in (.17, .36, .61, .83):
            uv, tangent = gp_Pnt2d(), gp_Vec2d()
            coedge.curve.D1(low + (high - low) * fraction, uv, tangent)
            if tangent.Magnitude() <= 1e-14:
                raise ValueError("The approved contact's local trim side is unresolved.")
            normal = gp_Vec2d(-tangent.Y(), tangent.X()).Normalized()
            for offset in (1e-8, 1e-7, 1e-6, 1e-5):
                points = [uv.Translated(normal.Multiplied(sign * offset)) for sign in (-1, 1)]
                expected = [BRepClass_FaceClassifier(face, p, 1e-11).State() for p in points]
                if set(expected) != {TopAbs_IN, TopAbs_OUT}:
                    continue
                targets = [inverse.ValueOfUV(coedge.support.Value(*p.Coord()), 1e-12) for p in points]
                if [BRepClass_FaceClassifier(other, p, 1e-11).State() for p in targets] != expected:
                    raise ValueError("The transported approved contact changed occupied planar trim sides.")
                checks += len(points)
                break
            else:
                raise ValueError("Both sides of the approved contact trim could not be verified.")
    return checks


def _patch_proof(before, after, axis, position, boolean):
    faces = [TopoDS.Face(patch.face.Oriented(TopAbs_FORWARD)) for patch in (before, after)]
    for face in faces:
        _plane(face, axis, position)
    left, right = [_closed_wires(face) for face in faces]
    if len(left) != len(right):
        raise ValueError("A hole or complete trim wire changed in the approved planar contact.")
    unmatched = set(range(len(right)))
    drift = 0.
    checks = 0
    for outer, coedges in left:
        options = [(i, _wire_match(coedges, right[i][1])) for i in sorted(unmatched) if right[i][0] == outer]
        candidates = [(i, distance) for i, distance in options if distance is not None]
        if len(candidates) != 1:
            raise ValueError("An approved planar contact trim has no unique matching world boundary.")
        i, distance = candidates[0]
        unmatched.remove(i)
        drift = max(drift, distance)
        checks += _sides(*faces, coedges) + _sides(*faces[::-1], right[i][1])
    measurements = [_area(face, wires) for face, wires in zip(faces, (left, right), strict=True)]
    covered = subshapes(boolean(BOPAlgo_COMMON, *faces, "Approved planar contact coverage"), TopAbs_FACE)
    if len(covered) != 1:
        raise ValueError("The approved planar contact no longer has one complete shared region.")
    common_face = TopoDS.Face(covered[0].Oriented(TopAbs_FORWARD))
    _plane(common_face, axis, position)
    measurements.append(_area(common_face, _closed_wires(common_face)))
    areas, errors = zip(*measurements, strict=True)
    maximum_error = max(errors)
    if max(areas) - min(areas) + 2 * maximum_error > AREA_MM2:
        raise ValueError("The approved planar contact does not cover the same physical area.")
    return dict(beforeAreaMm2=areas[0], afterAreaMm2=areas[1], commonAreaMm2=areas[2],
                integrationErrorMm2=maximum_error, wireCount=len(left), coedgeCount=sum(len(wire) for _, wire in left),
                occupancyChecks=checks, maxTrimDriftMm=drift)


def _explicit_plane(row):
    return all(name in row for name in ("axis", "positionMm", "expectedFaceCount", "expectedAreaMm2"))


def require_planar_contact_supports(shapes, row, contact_faces):
    """A true separation cannot count as material contact even if the Boolean returns a face."""
    if not _explicit_plane(row):
        return
    axis, position = AXES[row["axis"]], row["positionMm"]
    for index, indices in zip(row["bodyIndices"], contact_faces, strict=True):
        faces = subshapes(shapes[index], TopAbs_FACE)
        for i in indices:
            _plane(TopoDS.Face(faces[i - 1]), axis, position)


def _proofs(before, after, row, boolean):
    axis, position = AXES[row["axis"]], row["positionMm"]
    remaining = list(after)
    proofs = []
    for patch in before:
        options = [i for i, other in enumerate(remaining)
                   if all(abs(a - b) <= CONTACT_ROUNDOFF_MM for a, b in zip(patch.bounds, other.bounds, strict=True))]
        if len(options) != 1:
            raise ValueError("STEP readback cannot identify a unique original planar contact region.")
        proofs.append(_patch_proof(patch, remaining.pop(options[0]), axis, position, boolean))
    if abs(math.fsum(p["afterAreaMm2"] - p["beforeAreaMm2"] for p in proofs)) + 2 * math.fsum(
            p["integrationErrorMm2"] for p in proofs) > AREA_MM2:
        raise ValueError("The measured total area of the approved planar contact changed.")
    return proofs


class ApprovedContactError(ValueError):
    def __init__(self, message, diagnostics):
        super().__init__(message)
        self.geometry_details = {"approvedContactDiagnostics": diagnostics}


def verify_approved_contact(current, row, before, boolean):
    """Verify the fresh actual contact, retaining both native area measurements in the receipt."""
    after, contact_faces = contact_patches(*(current[i] for i in row["bodyIndices"]), row, boolean)
    before_area, after_area = [math.fsum(patch.area for patch in group) for group in (before, after)]
    difference = after_area - before_area
    result = dict(bodyIndices=row["bodyIndices"], beforeFaceCount=len(before), afterFaceCount=len(after),
                  beforeAreaMm2=before_area, afterAreaMm2=after_area)
    try:
        if not after or len(after) != len(before) or len(before) != row.get("expectedFaceCount", len(before)):
            raise ValueError("STEP readback changed the approved contact's original regions.")
        require_planar_contact_supports(current, row, contact_faces)
        expected = row.get("expectedAreaMm2", before_area)
        if abs(before_area - expected) > AREA_MM2:
            raise ValueError("The frozen contact does not match the source-approved area measurement.")
        if ("expectedAreaMm2" not in row or abs(after_area - expected) <= AREA_MM2) and equivalent_patches(before, after, boolean):
            return result
        if not _explicit_plane(row):
            raise ValueError("STEP readback did not preserve the approved contact patches.")

        result["planarVerification"] = dict(method="adaptive-and-signed-boundary",
                                            approximateAreaDifferenceMm2=difference,
                                            patches=_proofs(before, after, row, boolean))
        return result
    except NATIVE_ERRORS as error:
        raise ApprovedContactError(str(error) or type(error).__name__,
                                   {**result, "approximateAreaDifferenceMm2": difference}) from error
