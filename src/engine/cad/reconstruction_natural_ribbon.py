"""Assemble a measured natural ribbon from native signed support guides."""

from collections import defaultdict
from dataclasses import dataclass
import math

from OCP.BRep import BRep_Builder, BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeVertex
from OCP.BRepClass import BRepClass_FaceClassifier
from OCP.BRepGProp import BRepGProp
from OCP.Geom2dAPI import Geom2dAPI_Interpolate
from OCP.GProp import GProp_GProps
from OCP.Precision import Precision
from OCP.ShapeAnalysis import ShapeAnalysis_Surface
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_IN, TopAbs_ON, TopAbs_VERTEX
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS, TopoDS_Shell, TopoDS_Solid
from OCP.collections import HArray1_gp_Pnt2d
from OCP.gp import gp_Pnt, gp_Pnt2d

from assembly_repair import valid
from assembly_step import bounds, subshapes
from cad_validity import indexed
from reconstruction_curves import interpolate, interval_samples
from reconstruction_natural_atlas import AtlasStation, trace_continuation, trace_equality
from reconstruction_natural_cylinder import trace_cylindrical_rim
from reconstruction_natural_contact import ribbon_patch_area
from reconstruction_natural_topology import attach_exact_trim, footprint_components, make_trimmed_face, partition_shell, replace_partition
from reconstruction_rays import AXES
from reconstruction_natural_progress import directional_progress
from reconstruction_natural_rays import verify_duplicate_rays
from reconstruction_protection import ContactPatch, TOLERANCE_ROUNDOFF_MM
from worker_progress import progress


@dataclass(frozen=True)
class Ribbon:
    trimmed: object
    duplicate: object
    patches: tuple
    removed_mm3: float
    selected_contour_domains: tuple
    balanced_face_index: int
    physical_duplicate_rays: dict
    anchor_receipt: dict


def _point(vertex):
    return BRep_Tool.Pnt_s(vertex)


def _ends(edge):
    return TopExp.FirstVertex_s(edge, True), TopExp.LastVertex_s(edge, True)


def _reverse(edge):
    return TopoDS.Edge(edge.Reversed())


def _orient(edge, first):
    a, b = _ends(edge)
    if a.IsSame(first):
        return edge
    if b.IsSame(first):
        return _reverse(edge)
    raise ValueError("The measured guide does not connect to the certified native anchor.")


def _chain(edges, first):
    final, point = [], first
    for edge in edges:
        candidate = _orient(edge, point)
        final.append(candidate)
        point = _ends(candidate)[1]
    return final


def _trim_on(edge, face):
    adaptor = BRepAdaptor_Curve(edge)
    limits = adaptor.FirstParameter(), adaptor.LastParameter()
    return BRep_Tool.CurveOnSurface_s(edge, face, *limits), limits


def _same_curve(edge, a, b):
    fwd = TopoDS.Edge(edge.Oriented(TopAbs_FORWARD))
    curve = BRepAdaptor_Curve(fwd)
    lo, hi = curve.FirstParameter(), curve.LastParameter()
    result = BRepBuilderAPI_MakeEdge(BRep_Tool.Curve_s(fwd, lo, hi), a, b, lo, hi).Edge()
    BRep_Builder().UpdateEdge(result, BRep_Tool.Tolerance_s(fwd))
    if BRep_Tool.Tolerance_s(result) != BRep_Tool.Tolerance_s(fwd):
        raise ValueError("A natural rim copy would enlarge an inherited native edge tolerance.")
    return result


def _physical_edge(faces, start, end, limit):
    first, *remaining = faces
    matches = []
    for item in subshapes(first, TopAbs_EDGE):
        edge = TopoDS.Edge(item.Oriented(TopAbs_FORWARD))
        a, b = map(_point, _ends(edge))
        if not all(any(edge.IsSame(e) for e in subshapes(face, TopAbs_EDGE)) for face in remaining):
            continue
        if max(a.Distance(start), b.Distance(end)) <= limit:
            matches.append(edge)
        elif max(a.Distance(end), b.Distance(start)) <= limit:
            matches.append(_reverse(edge))
    if len(matches) != 1:
        raise ValueError("The approved two physical anchors do not identify one native carrier edge.")
    return matches[0]


def _surface_guide(guide, templates, first, last, builder, limit):
    lo, hi = guide.limits
    edge = BRepBuilderAPI_MakeEdge(guide.curve, first, last, lo, hi).Edge()
    for t, face in zip(guide.trims, templates, strict=True):
        attach_exact_trim(builder, edge, face, t, guide.limits, limit)
    return edge


def _patch(face, perimeter, requested_uv):
    # The known physical inside witness chooses the oriented support domain.
    # The output shell then undergoes both ordinary and exact native analysis.
    uv = gp_Pnt2d(*requested_uv)
    for direction in (perimeter, [_reverse(edge) for edge in reversed(perimeter)]):
        patch = TopoDS.Face(make_trimmed_face(face, direction).Oriented(TopAbs_FORWARD))
        if BRepClass_FaceClassifier(patch, uv, 1e-11).State() == TopAbs_IN:
            return patch
    raise ValueError("A reconstructed support lacks its measured interior native patch witness.")

def _overlap_rays(request):
    return [(chart, ray) for chart in request["charts"] for ray in chart["rays"] if ray["sign"] == "overlap"]


def _component_targets(partition, components, request, template_ids, limit):
    rows = _overlap_rays(request)
    trial = [rows[i] for i in sorted({0, len(rows) // 3, 2 * len(rows) // 3, len(rows) - 1})]
    projected = {}
    possible = set(range(len(components)))
    for chart, sample in trial:
        target = list(sample["pointMm"])
        target[AXES[chart["axis"]]] = sample["sourceCrossingsMm"][chart["rayBodyIndices"].index(request["bodyIndices"][1])]
        point = gp_Pnt(*target)
        relevant = set()
        for i, component in enumerate(components):
            for k in component:
                source_id, _, face = partition.face_domains[k]
                if source_id not in template_ids:
                    continue
                if k not in projected:
                    projected[k] = ShapeAnalysis_Surface(BRep_Tool.Surface_s(face))
                guess = projected[k].ValueOfUV(point, 1e-12)
                if guess is not None and BRep_Tool.Surface_s(face).Value(*guess.Coord()).Distance(point) <= limit and (
                        BRepClass_FaceClassifier(face, guess, 1e-11).State() in (TopAbs_IN, TopAbs_ON)):
                    relevant.add(i)
        possible &= relevant
    if len(components) != 2 or len(possible) != 1:
        raise ValueError("The signed penetration rays do not identify one exact native shell footprint.")
    return components[possible.pop()]



def _measure_anchor_custody(frozen, before_trim, candidate, removed, limit):
    def anchors(solid):
        result = defaultdict(list)
        for raw in subshapes(solid, TopAbs_VERTEX):
            vertex = TopoDS.Vertex(raw)
            result[_point(vertex).Coord()].append(BRep_Tool.Tolerance_s(vertex))
        return result

    original, before, after, physical_duplicate = map(anchors, (frozen, before_trim, candidate, removed))
    inherited = 0
    retired = []
    for point, limits in before.items():
        received = after.get(point, ())
        if not received and point not in original and point in physical_duplicate:
            retired.append(point)
            continue
        if (len(received) != len(limits) or
                any(new > old + TOLERANCE_ROUNDOFF_MM
                    for old, new in zip(sorted(limits), sorted(received), strict=True))):
            raise ValueError("The natural ribbon changed a retained physical anchor or its native limit.")
        inherited += len(received)
    if any(point not in after or sorted(values) != sorted(after[point]) for point, values in original.items()):
        raise ValueError("The natural ribbon did not preserve every frozen original anchor and limit.")
    added = [value for point, limits in after.items() if point not in before for value in limits]
    if any(value > limit + TOLERANCE_ROUNDOFF_MM for value in added):
        raise ValueError("A new measured contour anchor exceeds its native construction limit.")
    return {"preservedFrozenAnchors": sum(map(len, original.values())), "retainedTrimInputAnchors": inherited,
            "retiredGeneratedAnchorsOnDuplicateMm": retired,
            "addedAnchors": len(added), "maxAddedVertexToleranceMm": max(added, default=0.)}


def _duplicate_shell(old_faces, new_faces):
    builder, shell, result = BRep_Builder(), TopoDS_Shell(), TopoDS_Solid()
    builder.MakeShell(shell)
    for face in (*old_faces, *(face.Reversed() for face in new_faces)):
        builder.Add(shell, face)
    shell.Closed(True)
    builder.MakeSolid(result)
    builder.Add(result, shell)
    if not all(valid(result)):
        raise ValueError("The reconstructed footprint did not independently close the measured duplicate volume.")
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(result, props, 1e-9, True, False)
    volume = props.Mass()
    if not math.isfinite(volume) or volume <= 0:
        raise ValueError("The reconstructed duplicate does not have a positive signed volume.")
    return result, volume


def certify_ribbon_footprint(original_faces, patch_faces, frozen, before_trim, result, request, limit):
    """Close the physical duplicate and verify its signed rays and anchor custody."""
    indices = request["bodyIndices"]
    phase = "reconstruction-natural-interface"
    progress(phase, method="duplicate-shell", bodyIndices=indices, status="running")
    deleted, volume = _duplicate_shell(original_faces, patch_faces)
    progress(phase, method="duplicate-shell", bodyIndices=indices, status="complete")
    rays = verify_duplicate_rays(deleted, request["charts"], report=directional_progress("verify-duplicate-rays", indices))
    progress(phase, method="anchor-custody", bodyIndices=indices, status="running")
    anchors = _measure_anchor_custody(frozen, before_trim, result, deleted, limit)
    progress(phase, method="anchor-custody", bodyIndices=indices, status="complete",
             preservedFrozenAnchors=anchors["preservedFrozenAnchors"])
    return deleted, volume, rays, anchors


def _solve_guide(first, second, recipe, axis, limit):
    if "stations" in recipe:
        stations = [AtlasStation(v[0], v[1:3], v[3:5]) for v in recipe["stations"]]
        return trace_equality(first, second, stations, fixed_axis=recipe["fixedUvAxis"],
                              world_axis=axis, limit_mm=limit, trace_limit_mm=limit / 2)
    a, b = recipe["endpoints"]
    return trace_continuation(first, second, a[0:2], b[0:2], (a[2:4], b[2:4]), recipe["scales"],
                              world_axis=axis, limit_mm=limit)


def assemble_natural_ribbon(retained, trimming, request, recipe, kept_faces, trim_faces, *, frozen_trimming):
    """Build one native, source-matched ribbon without using a whole-solid Boolean."""
    limit = Precision.Confusion_s()
    axis = AXES[recipe["axis"]]
    keep_map = indexed(retained, TopAbs_FACE)
    trimming = BRepBuilderAPI_Copy(trimming, False, False).Shape()
    trim_map = indexed(trimming, TopAbs_FACE)
    main, side, cylinder = [TopoDS.Face(keep_map.FindKey(kept_faces[key])) for key in ("carrier", "side", "cylinder")]
    guided = [TopoDS.Face(trim_map.FindKey(i)) for i in trim_faces["guides"]]
    outer = TopoDS.Face(trim_map.FindKey(trim_faces["side"]))
    factory = BRep_Builder()
    cap_lo, *cap_mid, cap_hi, outer_end = (gp_Pnt(*p) for p in recipe["anchors"])
    strip = _physical_edge((outer, guided[-1]), cap_hi, outer_end, limit)
    p, d = _ends(strip)
    c_source = _physical_edge((side,), outer_end, cap_lo, limit)
    c = BRepBuilderAPI_MakeVertex(_point(_ends(c_source)[1])).Vertex()
    c_forward = c_source.Orientation() == TopAbs_FORWARD
    copy = _same_curve(c_source, d if c_forward else c, c if c_forward else d)
    base_seam = _orient(copy, c)
    side_trim, seam_range = _trim_on(c_source, side)
    for face in (side, guided[-1]):
        attach_exact_trim(factory, copy, face, side_trim, seam_range, BRep_Tool.Tolerance_s(c_source))

    anchors = [(_point(v), v) for v in (p, d, c)]

    def identify(point):
        matched = [v for q, v in anchors if point.Distance(q) <= limit]
        if len(matched) > 1:
            raise ValueError("A natural contour endpoint matches multiple physical anchors.")
        if matched:
            return matched[0]
        anchor = BRepBuilderAPI_MakeVertex(point).Vertex()
        anchors.append((point, anchor))
        return anchor

    def build(guide, faces):
        lo, hi = guide.limits
        return _surface_guide(guide, faces, identify(guide.curve.Value(lo)), identify(guide.curve.Value(hi)), factory, limit)

    edges = []
    for position, (face, row) in enumerate(zip(guided, recipe["guides"], strict=True)):
        progress("reconstruction-natural-interface", method="signed-native-ribbon",
                 bodyIndices=request["bodyIndices"], guideIndex=position + 1, guideCount=len(guided))
        fs = (main, face) if position == 0 else (face, main)
        edges.append(build(_solve_guide(*fs, row, axis, limit), fs))
    rim = trace_cylindrical_rim(main, guided[0], cylinder, world_axis=axis, limit_mm=limit,
                               start=recipe["rim"]["start"], stop_bracket=recipe["rim"]["stopBracket"], seed_u=recipe["rim"]["seedU"])
    al_rim = build(rim.retained, (main, cylinder))
    pc_rim = build(rim.trimmed, (guided[0], cylinder))
    s, high = _ends(pc_rim)
    lead = _orient(edges[0], next(v for v in _ends(edges[0]) if not v.IsSame(high)))
    tail = _orient(edges[-1], next(v for v in _ends(edges[-1]) if not v.IsSame(c)))
    paths = {key: [edge] for key, edge in zip(trim_faces["guides"], edges, strict=True)}
    paths[trim_faces["guides"][0]] = [lead, _orient(pc_rim, high)]
    paths[trim_faces["guides"][-1]] = [tail, base_seam]
    progress("reconstruction-natural-interface", method="partition-signed-native-ribbon",
             bodyIndices=request["bodyIndices"])
    partition = partition_shell(trimming, paths, trim_faces["allowed"], limit)

    edge_map = indexed(trimming, TopAbs_EDGE)
    match = [e for e in subshapes(outer, TopAbs_EDGE) if any(e.IsSame(h) for h in subshapes(guided[0], TopAbs_EDGE))]
    if len(match) != 1 or edge_map.FindIndex(match[0]) not in partition.rim_segments:
        raise ValueError("The real cylindrical route did not partition the source rim shared by the first trim face.")
    span, = [edge for edge in partition.rim_segments[edge_map.FindIndex(match[0])] if
             all(any(v.IsSame(x) for x in _ends(edge)) for v in (p, s))]
    projector = ShapeAnalysis_Surface(BRep_Tool.Surface_s(main))
    native = BRepAdaptor_Curve(span)
    a, b = native.FirstParameter(), native.LastParameter()
    t = interval_samples(a, b, 129)
    uv = interpolate(t, [projector.ValueOfUV(native.Value(u), 1e-12) for u in t], HArray1_gp_Pnt2d, Geom2dAPI_Interpolate)
    attach_exact_trim(factory, span, main, uv, (a, b), limit)
    lower = []
    start = c
    for u, v in zip([cap_lo, *cap_mid], [*cap_mid, cap_hi], strict=True):
        source = _physical_edge((main, side), u, v, limit)
        final = p if v.Distance(cap_hi) <= limit else identify(_point(_ends(source)[1]))
        forward = source.Orientation() == TopAbs_FORWARD
        edge = _same_curve(source, start if forward else final, final if forward else start)
        for face in (main, side):
            trim, params = _trim_on(source, face)
            attach_exact_trim(factory, edge, face, trim, params, BRep_Tool.Tolerance_s(source))
        lower.append(_orient(edge, start))
        start = final
    orig_pcurve, limits = _trim_on(strip, guided[-1])
    attach_exact_trim(factory, strip, side, orig_pcurve, limits, BRep_Tool.Tolerance_s(strip))
    ordered = _chain([lead, al_rim, span, *reversed(lower), *reversed(edges[1:])], _ends(lead)[0])
    patch_data = [(main, ordered), (side, _chain([*lower, strip, copy], c)),
                  (cylinder, _chain([al_rim, pc_rim], s))]
    patches = [_patch(face, ring, actual_uv) for (face, ring), actual_uv in zip(patch_data, recipe["patchWitnessUv"], strict=True)]
    boundary = [edge for path in paths.values() for edge in path] + [span, strip]
    components, _ = footprint_components(trimming, partition, boundary)
    picked = _component_targets(partition, components, request, trim_faces["guides"], limit)
    removed = tuple((partition.face_domains[i][0], partition.face_domains[i][1]) for i in sorted(picked))
    result = replace_partition(trimming, partition, boundary, removed, patches)
    # The replacement utility has independently oriented the last added supports.
    result_faces = [TopoDS.Face(item) for item in subshapes(result, TopAbs_FACE)]
    patch_faces = result_faces[-len(patches):]
    original_faces = [partition.face_domains[i][2] for i in sorted(picked)]
    deleted, volume, physical_duplicate_rays, anchors_receipt = certify_ribbon_footprint(
        original_faces, patch_faces, frozen_trimming, trimming, result, request, limit)
    candidates = [i for i, face in enumerate(result_faces, 1) if any(face.IsSame(f) for j, _, f in partition.face_domains
                                                                    if j == trim_faces["guides"][-1])]
    if len(candidates) != 1:
        raise ValueError("The final authoritative support has no unique revised native face lineage.")
    return Ribbon(result, deleted, tuple(ContactPatch(bounds(f), ribbon_patch_area(f), f) for f in patch_faces),
                  volume, removed, candidates[0], physical_duplicate_rays, anchors_receipt)
