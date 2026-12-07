"""Apply approved reference edits and track native face lineage before STEP exchange."""
import math

from OCP.BRep import BRep_Tool
from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS

from assembly_step import metrics, overlaps_bounds, subshapes
from cad_reconstruction import same_support
from cad_validity import analyzer
from reconstruction_curves import BoundaryError


def _anchors(shape):
    return {BRep_Tool.Pnt_s(TopoDS.Vertex(v)).Coord() for v in subshapes(shape, TopAbs_VERTEX)}


def _approved_reference_edits(rows, unions):
    if unions:
        from reconstruction_same_support import merge_coincident_support_faces

        for pair in unions:
            yield pair, False, merge_coincident_support_faces, None
    if rows:
        from reconstruction_reference_strip import reconstruct_reference_strip

        for row, excluded in rows:
            pair = row["conflictingFaceIndex"], row["authoritativeFaceIndex"]

            def splice(shape, current):
                rebased = {**row, "conflictingFaceIndex": current[0], "authoritativeFaceIndex": current[1]}
                return reconstruct_reference_strip(shape, rebased, excluded_rays=excluded)

            yield pair, True, splice, row


def _recheck_previous_strips(updated, receipt, earlier, source_to_current):
    frame = receipt["boundsMm"]
    if (len(frame) != 6 or any(not math.isfinite(n) for n in frame)
            or any(frame[i] > frame[i + 3] for i in range(3))):
        raise BoundaryError("A reference strip has no finite physical footprint.")
    if not earlier:
        return
    from reconstruction_reference_strip import verify_reference_strip_rays

    for previous, old in earlier:
        if overlaps_bounds(frame, old["boundsMm"]):
            raise BoundaryError("Approved reference strips would alter the same physical footprint.")
        rebased = {**previous, **{key: source_to_current[previous[key]] for key in
                                 ("conflictingFaceIndex", "authoritativeFaceIndex")}}
        verify_reference_strip_rays(updated, rebased)


def _correspondence(old_count, new_count, receipt, affected, patch, strip, pair):
    old = set(range(1, old_count + 1))
    new = set(range(1, new_count + 1))
    mapping = receipt["faceIndexMap"]
    removed = (set(pair) if not strip else set())
    merged = {mapping[i] for i in removed if i in mapping}
    if (set(mapping) != old or set(mapping.values()) | patch != new
            or not affected <= old or patch.intersection(mapping.values())):
        raise BoundaryError("The native reference edit did not establish complete face lineage.")
    if strip and len(set(mapping.values())) != old_count:
        raise BoundaryError("A reference strip merged pre-existing native faces.")
    if not strip and (len(merged) != 1 or new_count != old_count - 1):
        raise BoundaryError("A reference union did not join exactly the two approved native faces.")
    return mapping


def apply_reference_edits(staged, native, source, protected, locked, rows, unions, changed_source):
    """Apply source-addressed recipes and preserve all original anchor positions."""
    original = subshapes(source, TopAbs_FACE)
    staged_faces = subshapes(staged, TopAbs_FACE)
    if len(staged_faces) != len(original):
        raise BoundaryError("The pre-exchange native face inventory does not match the selected source.")
    initial_anchors = _anchors(staged)
    face_map = {i: i for i in range(1, len(original) + 1)}
    generated_faces = {}
    candidate_changed = set(changed_source)
    union_faces = set()
    earlier_strips = []
    receipts = {True: [], False: []}
    for pair, strip, edit, row in _approved_reference_edits(rows, unions):
        if len(pair) != 2 or len(set(pair)) != 2 or set(pair) - face_map.keys() or set(pair) & union_faces:
            raise BoundaryError("Native reference edits require distinct and available source faces.")
        current = tuple(face_map[i] for i in pair)
        if not strip and protected.intersection(current):
            raise BoundaryError("The reference union would remove a protected contact trim.")
        previous_supports = {old[key] for old, _ in earlier_strips for key in
                             ("conflictingFaceIndex", "authoritativeFaceIndex")}
        support_ids = set(pair if not strip else pair[1:]) | (previous_supports & set(pair))
        for source_index in support_ids:
            staged_index = face_map[source_index]
            if not same_support(TopoDS.Face(original[source_index - 1]), TopoDS.Face(staged_faces[staged_index - 1])):
                raise BoundaryError("An approved native support changed before its source-referenced edit.")

        updated, receipt = edit(staged, current)
        updated_faces = subshapes(updated, TopAbs_FACE)
        affected = set(receipt.get("affectedFaceIndicesBefore", current))
        patch = {receipt["referencePatchFaceIndex"]} if strip else set()
        correspondence = _correspondence(len(staged_faces), len(updated_faces), receipt, affected, patch, strip, current)
        if affected & protected:
            raise BoundaryError("The source-referenced edit touched a protected contact trim.")
        checked_supports = locked.intersection(affected)
        if not strip:
            # The union independently proves its two source supports agree
            # mathematically, even when OCCT stores separate surface handles.
            checked_supports.difference_update(current)
        for i in checked_supports:
            if not same_support(TopoDS.Face(staged_faces[i - 1]), TopoDS.Face(updated_faces[correspondence[i] - 1])):
                raise BoundaryError("The source-referenced edit changed a protected support.")

        source_affected = {i for i, j in face_map.items() if j in affected}
        if not strip:
            union_faces.update(source_affected)
        changed_source.update(source_affected)
        candidate_changed = {correspondence[i] for i in candidate_changed | affected} | patch
        face_map = {i: correspondence[j] for i, j in face_map.items()}
        generated_faces = {correspondence[i]: lineage for i, lineage in generated_faces.items()}
        protected = {correspondence[i] for i in protected} | patch
        locked = {correspondence[i] for i in locked} | patch
        if strip:
            generated_faces[receipt["referencePatchFaceIndex"]] = list(pair)
            _recheck_previous_strips(updated, receipt, earlier_strips, face_map)
            earlier_strips.append((row, receipt))
        receipts[strip].append(receipt)
        staged, staged_faces = updated, updated_faces

    result = metrics(staged)
    if (staged.ShapeType() != TopAbs_SOLID or not initial_anchors.issubset(_anchors(staged)) or result.volume <= 0
            or not all(analyzer(staged, exact).IsValid() for exact in (False, True))):
        raise BoundaryError("The reference edits did not retain one verified native solid with all original anchors.")
    return staged, {**native, "signedVolumeMm3": result.volume, "boundsMm": result.box,
                    "referenceStrips": receipts[True], "referenceUnions": receipts[False],
                    "effectiveProtectedFaceIndices": sorted(protected), "effectiveProtectedSupportFaceIndices": sorted(locked),
                    "referenceFaceIndexMap": face_map, "referenceGeneratedFaceLineage": generated_faces,
                    "sourceChangedFaceIndices": sorted(changed_source),
                    "candidateChangedFaceIndices": sorted(candidate_changed)}, protected, locked
