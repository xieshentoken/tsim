"""Rebuild one explicitly bound curve-on-surface without changing its native 3D edge."""

from hashlib import sha256
from io import BytesIO
import json
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve2d, BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.ElSLib import ElSLib
from OCP.Geom2d import Geom2d_BSplineCurve
from OCP.Geom2dAdaptor import Geom2dAdaptor_Curve
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Line, GeomAbs_Sphere
from OCP.GeomAPI import GeomAPI_ProjectPointOnCurve
from OCP.GeomTools import GeomTools
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_OUT, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS
from OCP.collections import Array1_double, Array1_gp_Pnt2d, Array1_int, HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt2d

from assembly_repair import valid
from assembly_step import subshapes
from cad_reconstruction import adaptive_signed_volume, available
from cad_validity import indexed
from pcurve_repair import same_support, verify_untouched_geometry
from reconstruction_curves import (
    BoundaryError, NATIVE_ERRORS, Trim, align_periodic, curve_samples, deviation, deviation_witness, edge_range,
    endpoint_deviation, fit_trim, interpolate, interval_samples,
)
from reconstruction_identity import TOLERANCE_ROUNDOFF_MM, VERTEX_ROUNDOFF_MM
from reconstruction_pcurve_fit import fit_with_witnesses, target_for, validate_fit_plan
from reconstruction_stock_inspection import edge_correspondence, face_correspondence, inspect_stock, vertex_correspondence
from worker_progress import progress


_ANALYTIC = {GeomAbs_Cylinder: "Cylinder", GeomAbs_Sphere: "Sphere"}
_STATIONS = (9, 17, 33, 65, 129, 257, 513, 1025)


def _forward(edge):
    return TopoDS.Edge(edge.Oriented(TopAbs_FORWARD))


def _geometry_digest(geometry, bounds=()):
    if geometry is None:
        return None
    stream = BytesIO()
    GeomTools.Write_s(geometry, stream)
    return sha256(json.dumps(bounds, allow_nan=False).encode() + b"\n" + stream.getvalue()).hexdigest()


def _trim_curve(edge, face):
    pc = BRepAdaptor_Curve2d(edge, face)
    limits = pc.FirstParameter(), pc.LastParameter()
    return BRep_Tool.CurveOnSurface_s(edge, face, *limits), limits


def _incident_faces(faces, edge):
    return [i for i, face in enumerate(faces, 1) if any(edge.IsSame(e) for e in subshapes(face, TopAbs_EDGE))]


def _binding(faces, edges, edge_index, target_face_index):
    if (type(edge_index) is not int or not 1 <= edge_index <= len(edges) or
            type(target_face_index) is not int or not 1 <= target_face_index <= len(faces)):
        raise BoundaryError("The approved trim requires exact original native edge and face indices.")
    edge = _forward(edges[edge_index - 1])
    incidence = _incident_faces(faces, edge)
    if len(incidence) != 2 or target_face_index not in incidence:
        raise BoundaryError("The approved trim does not uniquely identify one side of a manifold original edge.")
    adjacent = [TopoDS.Face(faces[i - 1]) for i in incidence]
    if same_support(*adjacent):
        raise BoundaryError("The incident faces share one stored trim, so their side cannot be edited independently.")
    adaptor, first, last = edge_range(edge)
    if BRep_Tool.Degenerated_s(edge) or not all(
            available(edge, Trim.from_face(i, edge, face)) for i, face in zip(incidence, adjacent, strict=True)):
        raise BoundaryError("The approved trim requires two independently stored finite native coedges.")
    anchors = [BRep_Tool.Pnt_s(v).Coord() for v in (TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge))]
    endpoint_deviation(edge, adaptor, first, last)
    return {
        "edgeIndex": edge_index,
        "targetFaceIndex": target_face_index,
        "incidentFaceIndices": incidence,
        "endpointAnchorsMm": [list(point) for point in anchors],
        "sourceCurveSha256": _geometry_digest(BRep_Tool.Curve_s(edge, first, last), (first, last)),
        "sourceTrimsSha256": [_geometry_digest(*_trim_curve(edge, face)) for face in adjacent],
        "sourceSupportsSha256": [_geometry_digest(BRep_Tool.Surface_s(face)) for face in adjacent],
    }


def exterior_trim_binding(source, edge_index, target_face_index):
    """Hash the complete placed geometry and finite interval of the approved original coedge."""
    return _binding(subshapes(source, TopAbs_FACE), subshapes(source, TopAbs_EDGE), edge_index, target_face_index)


def _same_binding(before, after, *, remapped=False):
    change = {"edgeIndex", "targetFaceIndex", "incidentFaceIndices"} if remapped else set()
    return all(after.get(key) == value for key, value in before.items() if key not in change)


def _scope(source, staged, approved_rows, lineage, allow_paired=False):
    raw_faces, raw_edges = (subshapes(source, kind) for kind in (TopAbs_FACE, TopAbs_EDGE))
    faces, edges = ((raw_faces, raw_edges) if staged is source else
                    tuple(subshapes(staged, kind) for kind in (TopAbs_FACE, TopAbs_EDGE)))
    scoped, used = [], set()
    if not approved_rows:
        raise BoundaryError("Exterior trim reconstruction requires a bound original coedge.")
    for row in approved_rows:
        edge, target = row.get("edgeIndex"), row.get("targetFaceIndex")
        binding = _binding(raw_faces, raw_edges, edge, target)
        if not _same_binding(binding, row):
            raise BoundaryError("The exterior coedge binding does not match the frozen native source.")
        current_edge, current_target = edge, target
        if staged is not source:
            if lineage is None:
                raise BoundaryError("Exterior trims on a prior candidate require explicit original-to-staged lineage.")
            edge_map, face_map = lineage["edgeIndexMap"], lineage["faceIndexMap"]
            current_edge, current_target = edge_map.get(edge), face_map.get(target)
            mapped = _binding(faces, edges, current_edge, current_target)
            incidents = [face_map.get(i) for i in binding["incidentFaceIndices"]]
            if set(mapped["incidentFaceIndices"]) != set(incidents):
                raise BoundaryError("The prior candidate changed the approved exterior edge incidence.")
            for key in ("sourceTrimsSha256", "sourceSupportsSha256"):
                ordered = dict(zip(mapped["incidentFaceIndices"], mapped[key], strict=True))
                mapped[key] = [ordered[i] for i in incidents]
            if not _same_binding(binding, mapped, remapped=True):
                raise BoundaryError("The prior candidate changed a protected exterior guide or coedge.")
            old_edge, new_edge = _forward(raw_edges[edge - 1]), _forward(edges[current_edge - 1])
            original_bounds = _edge_budgets(old_edge, [raw_faces[i - 1] for i in binding["incidentFaceIndices"]])
            staged_bounds = _edge_budgets(new_edge, [faces[i - 1] for i in incidents])
            if staged_bounds != original_bounds:
                raise BoundaryError("The prior candidate changed a scoped exterior nominal tolerance.")
        identity = (current_edge, current_target) if allow_paired else current_edge
        if identity in used:
            raise BoundaryError("The approved exterior scope repeats a target side.")
        used.add(identity)
        scoped.append((binding, current_edge, current_target))
    return faces, edges, scoped


def _edge_budgets(edge, incident):
    entities = [edge, *(TopoDS.Face(face) for face in incident), TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)]
    return [BRep_Tool.Tolerance_s(item) for item in entities]


def _array(kind, values):
    array = kind(1, len(values))
    for i, value in enumerate(values, 1):
        array.SetValue(i, value)
    return array


def _join_spans(parts):
    if len(parts) == 1:
        return parts[0]
    knots, mults, poles = [], [], []
    for part in parts:
        skip = bool(knots)
        if part.Degree() != 3 or (skip and poles[-1].Distance(part.StartPoint()) > 1e-12):
            raise BoundaryError("The projected spans do not continuously join at the original guide knot.")
        if skip:
            mults[-1] = 3
        knots.extend(part.Knot(i) for i in range(1 + skip, part.NbKnots() + 1))
        mults.extend(part.Multiplicity(i) for i in range(1 + skip, part.NbKnots() + 1))
        poles.extend(part.Pole(i) for i in range(1 + skip, part.NbPoles() + 1))
    return Geom2d_BSplineCurve(_array(Array1_gp_Pnt2d, poles), _array(Array1_double, knots),
                              _array(Array1_int, mults), 3)


def _inverse_trim(guide, curve, trim, first, last, target):
    support = getattr(trim.adaptor, _ANALYTIC[trim.adaptor.GetType()])()
    stations = curve_samples((curve,), first, last, 2)
    for count in _STATIONS:
        if count * (len(stations) - 1) > 4096:
            break
        parts = []
        for start, end in zip(stations, stations[1:]):
            ts = interval_samples(start, end, count)
            points = [
                align_periodic(trim.pcurve.Value(t), gp_Pnt2d(*ElSLib.Parameters_s(support, guide.Value(t))), trim.adaptor)
                for t in ts
            ]
            if any(trim.adaptor.Value(*uv.Coord()).Distance(guide.Value(t)) >= target
                   for uv, t in zip(points, ts, strict=True)):
                return None, math.inf
            piece = interpolate(ts, points, HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
            if piece is None:
                return None, math.inf
            parts.append(piece)
        projected = _join_spans(parts)
        measured = deviation(guide, Geom2dAdaptor_Curve(projected, first, last), trim.adaptor)
        if measured < target:
            return projected, measured
    return None, math.inf


def _sheet_preserved(trim, projected, first, last, tolerance):
    old_ends = [trim.pcurve.Value(t) for t in (first, last)]
    new_ends = [projected.Value(t) for t in (first, last)]
    for old, new in zip(old_ends, new_ends, strict=True):
        if trim.adaptor.Value(*old.Coord()).Distance(trim.adaptor.Value(*new.Coord())) > tolerance:
            raise BoundaryError("The replacement trim does not attach to the original endpoint on its stored support.")
    for t in interval_samples(first, last, 129):
        old, new = trim.pcurve.Value(t), projected.Value(t)
        if align_periodic(old, new, trim.adaptor).Distance(new) > 1e-12:
            raise BoundaryError("The replacement trim leaves the original periodic chart branch.")
    old_span = tuple(b - a for a, b in zip(old_ends[0].Coord(), old_ends[1].Coord(), strict=True))
    new_span = tuple(b - a for a, b in zip(new_ends[0].Coord(), new_ends[1].Coord(), strict=True))
    for i, periodic, period in ((0, trim.adaptor.IsUPeriodic(), trim.adaptor.UPeriod),
                                (1, trim.adaptor.IsVPeriodic(), trim.adaptor.VPeriod)):
        if periodic and abs(new_span[i] - old_span[i]) >= period() / 2:
            raise BoundaryError("The replacement trim changes the original winding around its support.")


def _same_local_sides(old, new, first, last, offset_mm):
    """Compare both material sides of the face outside the measured defective rail."""
    witness_offsets = []
    for t in interval_samples(first, last, 19)[1:-1]:
        center = new.pcurve.Value(t)
        du, dv = new.pcurve.DN(t, 1).Coord()
        tangent = math.hypot(du, dv)
        if tangent <= 1e-14:
            continue
        u, v = -dv / tangent, du / tangent
        lift = new.adaptor.Value(*center.Coord())
        step = 1e-5
        nearby = new.adaptor.Value(center.X() + u * step, center.Y() + v * step)
        metric = lift.Distance(nearby) / step
        if metric <= 1e-10:
            continue
        for multiple in (1.25, 2.5, 5.0, 10.0):
            delta = multiple * offset_mm / metric
            points = [gp_Pnt2d(center.X() + side * u * delta, center.Y() + side * v * delta) for side in (1, -1)]
            physical = min(lift.Distance(new.adaptor.Value(*point.Coord())) for point in points)
            if physical < offset_mm:
                continue
            before = [BRepClass_FaceClassifier(old.face, p, 1e-12).State() for p in points]
            if set(before) != {TopAbs_IN, TopAbs_OUT}:
                continue
            after = [BRepClass_FaceClassifier(new.face, p, 1e-12).State() for p in points]
            if before != after:
                raise BoundaryError("Rebuilding the bounded exterior trim changed the original ring side.")
            witness_offsets.append(physical)
            break
    if len(witness_offsets) < 13:
        raise BoundaryError("The exterior trim has no sufficient independent original material-side witnesses.")
    return {"acceptedSamples": len(witness_offsets), "minimumPhysicalOffsetMm": min(witness_offsets)}


def _old_lift_to_guide(curve, trim, first, last):
    maximum = 0.
    for t in interval_samples(first, last, 129):
        lift = trim.adaptor.Value(*trim.pcurve.Value(t).Coord())
        roots = GeomAPI_ProjectPointOnCurve(lift, curve, first, last)
        distance = min(lift.Distance(curve.Value(first)), lift.Distance(curve.Value(last)))
        if roots.NbPoints():
            distance = min(distance, roots.LowerDistance())
        maximum = max(maximum, distance)
    return maximum


def _prove_untouched_coedges(shape, faces, copy, replaced):
    index = indexed(shape, TopAbs_EDGE)
    count = 0
    for face_index, raw_face in enumerate(faces, 1):
        face = TopoDS.Face(raw_face)
        new_face = TopoDS.Face(copy.ModifiedShape(face))
        for local in subshapes(face, TopAbs_EDGE):
            edge = _forward(local)
            edge_index = index.FindIndex(edge)
            if not edge_index:
                raise BoundaryError("Cannot verify the original coedge identity.")
            if (edge_index, face_index) in replaced:
                continue
            new_edge = _forward(copy.ModifiedShape(edge))
            sides = (False, True) if BRep_Tool.IsClosed_s(edge, face) else (False,)
            for reverse in sides:
                old, new = (TopoDS.Edge(edge.Reversed()), TopoDS.Edge(new_edge.Reversed())) if reverse else (edge, new_edge)
                if _geometry_digest(*_trim_curve(old, face)) != _geometry_digest(*_trim_curve(new, new_face)):
                    raise BoundaryError("Reconstruction altered an unapproved or opposite curve on surface.")
                count += 1
    return count


def _fit_exterior_trim(faces, edge, edge_index, face_index, approved, copy, builder, allow_paired, side, fit_policy, fit_side):
    face = TopoDS.Face(faces[face_index - 1])
    guide, first, last = edge_range(edge)
    curve = BRep_Tool.Curve_s(edge, first, last)
    trim = Trim.from_face(face_index, edge, face)
    budget = BRep_Tool.Tolerance_s(edge)
    before = deviation(guide, trim.pcurve, trim.adaptor)
    goal = target_for({"mode": "default"}, budget)
    if not math.isfinite(before) or not budget < before:
        raise BoundaryError("The targeted original coedge has no exact measured defect above its nominal tolerance.")
    other, = set(_incident_faces(faces, edge)) - {face_index}
    opposite = Trim.from_face(other, edge, TopoDS.Face(faces[other - 1]))
    opposite_error = deviation(guide, opposite.pcurve, opposite.adaptor)
    if not opposite_error <= budget and (edge_index, other) not in approved:
        raise BoundaryError("The opposite original coedge does not already fit the immutable guide at the source tolerance.")
    if side is not None:
        side.update(fit="failed", fitTargetMm=goal)
        progress("cad-protection-measure-trim", edgeIndex=edge_index, faceIndex=face_index)
    if fit_policy is not None:
        progress("cad-protection-measure-trim", edgeIndex=edge_index, faceIndex=face_index)
        projected, goal, method = fit_with_witnesses(
            curve, guide, trim, first, last, budget, fit_policy,
            lambda candidate: _sheet_preserved(trim, candidate, first, last, budget), fit_side)
        fit = fit_side["best"]["maxDeviationMm"]
        if side is not None:
            side["fitTargetMm"] = goal
    elif trim.adaptor.GetType() in _ANALYTIC:
        projected, fit = _inverse_trim(guide, curve, trim, first, last, goal)
        method = "analytic-uv-with-original-guide-knots"
    else:
        fit_result = fit_trim(curve, guide, trim, first, last, goal)
        projected, fit = (fit_result.curve, fit_result.distance) if fit_result else (None, math.inf)
        method = fit_result.method if fit_result else None
    if projected is None or not fit < goal:
        raise BoundaryError("The original finite guide has no proved trim within the native fit target.")
    if (allow_paired or fit_policy is not None) and Geom2dAdaptor_Curve(projected, first, last).GetType() == GeomAbs_Line:
        # Store an exact finite polynomial for STEP transfer, with no extra geometric dependencies.
        projected = Geom2d_BSplineCurve(_array(Array1_gp_Pnt2d, [projected.Value(first), projected.Value(last)]),
                                      _array(Array1_double, [first, last]), _array(Array1_int, [2, 2]), 1)
    _sheet_preserved(trim, projected, first, last, budget)
    clone_edge, clone_face = _forward(copy.ModifiedShape(edge)), TopoDS.Face(copy.ModifiedShape(face))
    builder.UpdateEdge(clone_edge, projected, clone_face, 0.)
    builder.Range(clone_edge, clone_face, first, last)
    new = Trim.from_face(face_index, clone_edge, clone_face)
    measured = deviation(guide, new.pcurve, new.adaptor)
    if not measured < goal:
        raise BoundaryError("The stored replacement trim exceeds the measured guide budget.")
    return {"stagedEdgeIndex": edge_index, "stagedTargetFaceIndex": face_index,
            "sourceToleranceMm": budget, "sourceResidualMm": before, "nativeResidualMm": measured,
            "oppositeResidualMm": opposite_error, "materialSides": _same_local_sides(trim, new, first, last, 4 * before),
            "maxSampledOriginalLiftToGuideMm": _old_lift_to_guide(curve, trim, first, last), "method": method}


def reconstruct_exterior_guide_trims(source_shape, approved_rows, *, staged_shape=None, lineage=None, allow_paired=False,
                                     trial_sides=None, fit_query=None, fit_sides=None, fit_plan=None):
    """Return a private trim reconstruction with whole validity reported separately."""
    staged = source_shape if staged_shape is None else staged_shape
    validate_fit_plan(fit_plan, approved_rows)
    fit_targets = {row["faceIndex"]: row["targetMm"] for row in fit_plan["targets"]} if fit_plan else {}
    faces, edges, scoped = _scope(source_shape, staged, approved_rows, lineage, allow_paired)
    approved = {(i, f) for _, i, f in scoped}
    copy = BRepBuilderAPI_Copy(staged, False, False)
    builder = BRep_Builder()
    rows, replaced, failures = [], set(), []
    for binding, edge_index, face_index in scoped:
        edge = _forward(edges[edge_index - 1])
        source_face = binding["targetFaceIndex"]
        side = trial_sides[source_face] if trial_sides is not None else None
        fit_side = fit_sides[source_face] if fit_sides is not None else {} if fit_plan is not None else None
        policy = {"mode": "explicit", "targetMm": fit_targets[source_face]} if fit_plan else fit_query
        try:
            fit = _fit_exterior_trim(faces, edge, edge_index, face_index, approved, copy, builder, allow_paired, side, policy, fit_side)
        except NATIVE_ERRORS as error:
            if side is None and fit_sides is None:
                raise
            problem = (str(error) or type(error).__name__)[:600]
            if side is not None:
                side["problem"] = problem
                if fit_side and "targetMm" in fit_side:
                    side["fitTargetMm"] = fit_side["targetMm"]
            if fit_sides is not None:
                fit_side.update(problem=problem, reason=fit_side.get("reason", "trim_verification"))
            failures.append(f"F{source_face}: {problem}")
            continue
        if side is not None:
            side.update(fit="fitted", fittedMm=fit["nativeResidualMm"])
        if fit_sides is not None:
            fit_side.update(fit="fitted", fittedMm=fit["nativeResidualMm"])
        rows.append({**binding, **fit})
        replaced.add((edge_index, face_index))
    if failures:
        raise BoundaryError(" ".join(failures))
    verify_untouched_geometry(staged, copy)
    untouched = _prove_untouched_coedges(staged, faces, copy, replaced)
    candidate = copy.Shape()
    ordinary, exact = valid(candidate)
    if valid(staged)[0] and not ordinary:
        raise BoundaryError("The replacement trim introduced an ordinary native topology failure.")
    return candidate, {
        "rows": rows, "nativeStandard": ordinary, "nativeExact": exact,
        "unchangedGuides": len(edges), "unchangedCoedges": untouched,
        "unchangedFaces": len(faces), "unchangedVertices": len(subshapes(staged, TopAbs_VERTEX)),
        "sourceVolumeIntegration": adaptive_signed_volume(staged),
        "nativeVolumeIntegration": adaptive_signed_volume(candidate),
    }


def _readback_mapping(private_shape, fresh_shape):
    before = [subshapes(private_shape, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    after = [subshapes(fresh_shape, kind) for kind in (TopAbs_FACE, TopAbs_EDGE, TopAbs_VERTEX)]
    vertices = vertex_correspondence(before[2], after[2])
    edges, _ = edge_correspondence(before[1], after[1], indexed(private_shape, TopAbs_VERTEX),
                                   indexed(fresh_shape, TopAbs_VERTEX), vertices, before[0], after[0])
    faces = face_correspondence(before[0], after[0], indexed(private_shape, TopAbs_EDGE),
                                indexed(fresh_shape, TopAbs_EDGE), edges)
    return before, after, faces, edges


def _unchanged_lifts(private_shape, before, after, face_map, edge_map, changed):
    inverse = {old: new for new, old in edge_map.items()}
    old_index = indexed(private_shape, TopAbs_EDGE)
    checks, changed_lifts = 0, []
    for received_face, old_face in face_map.items():
        first, second = TopoDS.Face(before[0][old_face - 1]), TopoDS.Face(after[0][received_face - 1])
        surface_a, surface_b = BRepAdaptor_Surface(first, False), BRepAdaptor_Surface(second, False)
        if surface_a.GetType() != surface_b.GetType():
            changed_lifts.append({"faceIndex": old_face, "reason": "support-kind-changed"})
            continue
        for item in subshapes(first, TopAbs_EDGE):
            edge = _forward(item)
            index = old_index.FindIndex(edge)
            if index not in inverse or (index, old_face) in changed:
                continue
            received = _forward(after[1][inverse[index] - 1])
            guide, low, high = edge_range(edge)
            guide_new, new_low, new_high = edge_range(received)
            u, v = interval_samples(low, high, 5), interval_samples(new_low, new_high, 5)
            same = max(guide.Value(t).Distance(guide_new.Value(p)) for t, p in zip(u, v, strict=True))
            backwards = max(guide.Value(t).Distance(guide_new.Value(p)) for t, p in zip(u, reversed(v), strict=True))
            reverse = backwards < same
            open_chart = (edge, received)
            if reverse:
                open_chart = edge, TopoDS.Edge(received.Reversed())
            directions = [open_chart]
            if BRep_Tool.IsClosed_s(edge, first):
                if not BRep_Tool.IsClosed_s(received, second):
                    changed_lifts.append({"faceIndex": old_face, "edgeIndex": index, "reason": "seam-incidence-changed"})
                    continue
                directions.append(tuple(TopoDS.Edge(side.Reversed()) for side in open_chart))
            for a, b in directions:
                ca, cb = BRepAdaptor_Curve2d(a, first), BRepAdaptor_Curve2d(b, second)
                stations = zip(interval_samples(ca.FirstParameter(), ca.LastParameter(), 65),
                               interval_samples(cb.LastParameter() if reverse else cb.FirstParameter(),
                                                cb.FirstParameter() if reverse else cb.LastParameter(), 65), strict=True)
                drift = max(surface_a.Value(*ca.Value(t).Coord()).Distance(surface_b.Value(*cb.Value(u).Coord()))
                            for t, u in stations)
                checks += 1
                if drift > VERTEX_ROUNDOFF_MM:
                    changed_lifts.append({"faceIndex": old_face, "edgeIndex": index, "normalizedTrimDriftMm": drift})
    return checks, changed_lifts


def verify_exterior_guide_readback(original_shape, private_shape, fresh_shape, approved_rows, *, lineage=None, allow_paired=False):
    """Measure ordinary STEP receiver trims and report complete transport failures without suppressing them."""
    # A staged corner can change native edge numbering before the exterior-only copy.
    scope = _scope(original_shape, original_shape, approved_rows, None, allow_paired)[2]
    if lineage is not None:
        scope = [(raw, lineage["edgeIndexMap"][edge], lineage["faceIndexMap"][face]) for raw, edge, face in scope]
    before, after, faces, edges = _readback_mapping(private_shape, fresh_shape)
    edge_new, face_new = ({old: new for new, old in mapping.items()} for mapping in (edges, faces))
    stock = inspect_stock(private_shape, fresh_shape, set(), classify_supports=False)
    rows = []
    for binding, index, face_index in scope:
        edge_index, received_face = edge_new[index], face_new[face_index]
        edge, face = _forward(after[1][edge_index - 1]), TopoDS.Face(after[0][received_face - 1])
        original_edge = _forward(before[1][index - 1])
        budget, original = BRep_Tool.Tolerance_s(edge), BRep_Tool.Tolerance_s(original_edge)
        guide, _, _ = edge_range(edge)
        trim = Trim.from_face(received_face, edge, face)
        measured, witness = deviation_witness(guide, trim.pcurve, trim.adaptor)
        rows.append({
            **binding, "receiverEdgeIndex": edge_index, "receiverFaceIndex": received_face,
            "sourceToleranceMm": original, "readbackToleranceMm": budget,
            "readbackResidualMm": measured if math.isfinite(measured) else None,
            **({"readbackWitness": {"parameter": witness, "pointMm": list(guide.Value(witness).Coord())}}
               if witness is not None else {}),
            "readbackTrimPassed": measured <= min(budget, original) and budget <= original + TOLERANCE_ROUNDOFF_MM,
        })
    measured, outside = _unchanged_lifts(private_shape, before, after, faces, edges, {(i, f) for _, i, f in scope})
    return {
        "rows": rows, "stock": stock.report, "untouchedCoedgesMeasured": measured, "outsideTrimDrift": outside,
        "readbackVolumeIntegration": adaptive_signed_volume(fresh_shape),
        "transportPassed": stock.clear and not outside and all(row["readbackTrimPassed"] for row in rows),
    }
