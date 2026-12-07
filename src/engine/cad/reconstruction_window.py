"""Prove a local ownership cut from an independently identified retained face."""

from collections import defaultdict

from OCP.BOPAlgo import BOPAlgo_COMMON, BOPAlgo_CUT
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakePrism
from OCP.gp import gp_Pnt, gp_Vec
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID

from assembly_repair import require_same_contacts, solid_mass, tolerance_limit, valid
from assembly_step import bounds, overlaps_bounds, subshapes
from cad_validity import indexed
from reconstruction_protection import (
    AXES, RAY_ROUNDOFF_MM, TOLERANCE_ROUNDOFF_MM, check_removed_overlap, enforce_cut_tolerances,
    measure_rays, window,
)


_BOUNDARY_ROUNDOFF_MM = 2e-7


def _bounded(shape, clip):
    actual, frame = bounds(shape), bounds(clip)
    return all(actual[i] >= frame[i] - _BOUNDARY_ROUNDOFF_MM and
               actual[i + 3] <= frame[i + 3] + _BOUNDARY_ROUNDOFF_MM for i in range(3))


def _face_tool(shape, face_index, axis, direction, limits, clip, boolean):
    faces = subshapes(shape, TopAbs_FACE)
    support = faces[face_index - 1]
    op = boolean(BOPAlgo_COMMON, support, clip, "Retained face inside the approved window", with_history=True)
    patches = subshapes(op.Shape(), TopAbs_FACE)
    if len(patches) != 1:
        raise ValueError("The approved overlap window does not isolate one retained native face patch.")
    patch, checked, restored = enforce_cut_tolerances(op, (support, clip), patches[0])
    extent = bounds(clip)
    for i, face in enumerate(faces, 1):
        if i == face_index or not overlaps_bounds(bounds(face), extent):
            continue
        # A second exterior face inside this window makes one inward sweep
        # insufficient to establish the retained material.
        other = boolean(BOPAlgo_COMMON, face, clip, "Check other retained faces in the overlap window")
        if subshapes(other, TopAbs_FACE):
            raise ValueError("A second retained face crosses the native ownership window.")
    lower, upper = limits
    displacement = direction * (upper[axis] - lower[axis])
    sweep = BRepPrimAPI_MakePrism(patch, gp_Vec(*(displacement if i == axis else 0 for i in range(3))), False, True)
    solid, count, resets = enforce_cut_tolerances(sweep, (patch,), sweep.Shape(),
                                                   transformed_caps=(sweep.FirstShape, sweep.LastShape))
    if not all(valid(solid)):
        raise ValueError("The swept native ownership tool is not exact-valid.")
    clipped = boolean(BOPAlgo_COMMON, solid, clip, "Bound the retained-side tool", with_history=True)
    result, final_checks, final_resets = enforce_cut_tolerances(clipped, (solid, clip), clipped.Shape())
    if len(subshapes(result, TopAbs_SOLID)) != 1 or not _bounded(result, clip) or not all(valid(result)):
        raise ValueError("The native ownership sweep does not form one exact-valid solid inside the window.")
    return result, checked + count + final_checks, restored + resets + final_resets


def _outside_faces(faces, clip, boolean):
    return [piece for face in faces for piece in subshapes(
        boolean(BOPAlgo_CUT, face, clip, "Outside-window face coverage"), TopAbs_FACE)]


def _outside_shape_proof(original, candidate, operation, clip, boolean):
    """Trace every original face and verify cropped coverage on modified faces."""
    before = subshapes(original, TopAbs_FACE)
    after = indexed(candidate, TopAbs_FACE)
    retained = set()
    changed = []
    frame = bounds(clip)
    for i, face in enumerate(before, 1):
        match = after.FindIndex(face)
        if match:
            if after.FindKey(match).Orientation() != face.Orientation():
                raise ValueError("A retained native face changed orientation.")
            retained.add(match)
            continue
        if not overlaps_bounds(bounds(face), frame):
            raise ValueError("The ownership cut changed an exterior face outside its window.")
        modified = [item for item in operation.Modified(face) if item.ShapeType() == TopAbs_FACE]
        positions = [after.FindIndex(item) for item in modified]
        if not all(positions) or any(item.Orientation() != face.Orientation() for item in modified):
            raise ValueError("The modified native boundary could not be traced.")
        expected = _outside_faces([face], clip, boolean)
        observed = _outside_faces(modified, clip, boolean)
        require_same_contacts(expected, observed, boolean)
        retained.update(positions)
        changed.append(i)
    generated = [after.FindKey(i) for i in range(1, after.Size() + 1) if i not in retained]
    if not changed or not generated or not all(_bounded(item, clip) for item in generated):
        raise ValueError("The ownership cut did not confine every generated face to its authorized window.")
    return {"modifiedSourceFaceIndices": changed, "matchedExternalFaces": len(before) - len(changed),
            "newLocalFaces": len(generated)}


def trim_overlap_from_face(shapes, row, boolean):
    first, second = row["bodyIndices"]
    retain, trim = shapes[first], shapes[second]
    ray_order = row.get("rayBodyIndices", row["bodyIndices"])
    face_hits = defaultdict(set)
    before = measure_rays(shapes, row, face_hits)
    if len(face_hits[first]) != 1 or any(gap >= -RAY_ROUNDOFF_MM or states != ["inside", "inside"]
                                         for gap, states, _ in before):
        raise ValueError("A face-local fallback requires one retained face across resolved overlapping rays.")
    limits = window(row["boundsMm"])
    clip = BRepPrimAPI_MakeBox(*(gp_Pnt(*v) for v in limits)).Shape()
    support, = face_hits[first]
    direction = -1 if ray_order[0] == first else 1
    tool, count, resets = _face_tool(retain, support, AXES[row["axis"]], direction, limits, clip, boolean)
    before_stage = "Signed material in the verified native face tool"
    removed = boolean(BOPAlgo_COMMON, trim, tool, before_stage)
    amount = solid_mass(removed, before_stage)
    if amount <= 0 or not _bounded(removed, clip):
        raise ValueError("The native face tool did not establish signed overlap inside the approved window.")
    op = boolean(BOPAlgo_CUT, trim, tool, "Authorized native face ownership cut", with_history=True)
    solids = subshapes(op.Shape(), TopAbs_SOLID)
    if len(solids) != 1 or not all(valid(solids[0])):
        raise ValueError("The face-local ownership cut did not retain one exact-valid solid.")
    result, checks, restored = enforce_cut_tolerances(op, (trim, tool), solids[0])
    if any(a > b + TOLERANCE_ROUNDOFF_MM for a, b in zip(tolerance_limit(result), tolerance_limit(trim))):
        raise ValueError("The face-local ownership cut exceeded a native source tolerance.")
    proof = _outside_shape_proof(trim, solids[0], op, clip, boolean)
    phase = "Face-local residual material"
    if solid_mass(boolean(BOPAlgo_COMMON, result, tool, phase), phase):
        raise ValueError("The face-local ownership cut left residual material.")
    revised = list(shapes)
    revised[second] = result
    check_removed_overlap(revised, row)
    return result, {"removedVolumeMm3": amount, "checkedLocalToleranceEntities": count + checks,
                    "resetBooleanToleranceEntities": resets + restored, "method": "retained-native-face",
                    "retainedFaceIndex": support, "outsideWindowProof": proof}
