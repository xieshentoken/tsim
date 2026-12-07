"""Freeze the original exterior trim relations in the reviewed STEP and XDE occurrence."""

from collections import defaultdict
import json
import math
import re

from OCP.BOPAlgo import BOPAlgo_CUT
from OCP.BRep import BRep_Tool
from OCP.Standard import Standard_Failure
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
from OCP.TopExp import TopExp
from OCP.TopoDS import TopoDS

from assembly_repair import solid_mass
from assembly_step import subshapes
from cad_validity import analyzer
from worker_progress import progress


_POINT = re.compile(rb",\s*\(([-+.0-9DEde\s,]+)\)\s*\)\s*;")


def validate_exterior_scope(scope, source_sha, indices, protection):
    if (not isinstance(scope, dict) or set(scope) != {"schemaVersion", "sourceSha256", "rows"}
            or scope["schemaVersion"] not in (1, 2) or scope["sourceSha256"] != source_sha
            or any(protection.get(key) for key in ("pairedConicTrims", "pairedConicJunction", "referenceGaps",
                                                  "overlapWindows", "naturalInterfaces"))):
        raise ValueError("Exterior guide-trim repair requires its own source-bound operation.")
    rows = scope["rows"]
    expected = {"bodyIndex", "sourceName", "instancePath", "edgeIndex", "sourceStepEdgeEntity",
                "incidentFaceIndices", "targetFaceIndex", "endpointAnchorsMm", "sourceCurveSha256",
                "sourceTrimsSha256", "sourceSupportsSha256"}
    # Same byte budget as the existing approval attachment (without a natural atlas).
    if not isinstance(rows, list) or not rows or len(json.dumps(protection, ensure_ascii=False,
                                                               separators=(",", ":")).encode("utf-8")) > 512 * 1024:
        raise ValueError("The exterior trim approval is empty or exceeds the reconstruction protection size limit.")
    paired = scope["schemaVersion"] == 2
    if paired and len(rows) != 2:
        raise ValueError("A paired trim approval requires exactly two sides of one original edge.")
    edge_ids, raw_ids, occurrences = set(), set(), {}
    for row in rows:
        if not isinstance(row, dict) or set(row) != expected:
            raise ValueError("An exterior trim approval must identify the complete original single-sided relation.")
        index, edge, raw = [row[key] for key in ("bodyIndex", "edgeIndex", "sourceStepEdgeEntity")]
        names = row["sourceName"], row["instancePath"]
        faces, target, anchors = [row[key] for key in ("incidentFaceIndices", "targetFaceIndex", "endpointAnchorsMm")]
        if (type(index) is not int or index not in indices or type(edge) is not int or edge <= 0
                or type(raw) is not int or raw <= 0
                or not isinstance(faces, list) or len(faces) != 2
                or any(type(face) is not int or face <= 0 for face in faces) or faces[0] >= faces[1]
                or type(target) is not int or target not in faces or not isinstance(anchors, list) or len(anchors) != 2
                or any(not isinstance(point, list) or len(point) != 3
                       or any(type(v) not in (int, float) or not math.isfinite(v) for v in point) for point in anchors)
                or not isinstance(names[0], str) or not 1 <= len(names[0]) <= 512
                or not isinstance(names[1], list) or not 1 <= len(names[1]) <= 64
                or any(not isinstance(part, str) or not 1 <= len(part) <= 512 for part in names[1])
                or (index in occurrences and names != occurrences[index])):
            raise ValueError("Exterior trim scope is ambiguous, duplicated, or outside the selected original occurrences.")
        for key in ("sourceTrimsSha256", "sourceSupportsSha256"):
            if not isinstance(row[key], list) or len(row[key]) != 2:
                raise ValueError("Both adjacent exterior trim and support identities are required.")
        for digest in (row["sourceCurveSha256"], *row["sourceTrimsSha256"], *row["sourceSupportsSha256"]):
            if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
                raise ValueError("The exterior trim scope contains an invalid geometry digest.")
        edge_key, raw_key = ((index, edge, target), (raw, target)) if paired else ((index, edge), raw)
        if edge_key in edge_ids or raw_key in raw_ids:
            raise ValueError("The exterior trim approval contains a duplicated relationship.")
        edge_ids.add(edge_key)
        raw_ids.add(raw_key)
        occurrences[index] = names
    if paired and (len({(row["bodyIndex"], row["edgeIndex"], row["sourceStepEdgeEntity"]) for row in rows}) != 1
                   or len({row["targetFaceIndex"] for row in rows}) != 2):
        raise ValueError("The two approved trims do not identify opposite sides of a single original edge.")
    if set(occurrences) != set(indices) or any(r.get("candidateStates", r["states"]) != r["states"]
                                                for r in protection.get("occupancy", [])):
        raise ValueError("Only occurrences with approved exterior trims may be selected, and no material move is authorized.")


def _face_adjacency(step, shell):
    incidence, supports = defaultdict(set), {}
    for face in step.links(shell, b"CLOSED_SHELL"):
        refs = step.links(face, b"ADVANCED_FACE")
        supports[face] = refs[-1]
        for bound in refs[:-1]:
            if step.kind(bound) not in (b"FACE_BOUND", b"FACE_OUTER_BOUND"):
                raise ValueError("The original exterior STEP face does not expose known finite bounds.")
            loop, = step.links(bound)
            if step.kind(loop) == b"VERTEX_LOOP":
                continue
            for oriented in step.links(loop, b"EDGE_LOOP"):
                edge, = (entity for entity in step.links(oriented, b"ORIENTED_EDGE")
                         if step.kind(entity) == b"EDGE_CURVE")
                incidence[edge].add(face)
    return incidence, supports


def _endpoint(step, vertex):
    point, = step.links(vertex, b"VERTEX_POINT")
    found = _POINT.search(step.body(point, b"CARTESIAN_POINT"))
    if not found:
        raise ValueError("The original STEP edge lacks a finite Cartesian endpoint.")
    coords = [float(number.strip().replace(b"D", b"E").replace(b"d", b"e")) for number in found[1].split(b",")]
    if len(coords) != 3 or not all(math.isfinite(x) for x in coords):
        raise ValueError("The original guide does not have three-dimensional finite endpoints.")
    return tuple(coords)


def _same_anchors(a, b):
    return any(all(math.dist(left, right) <= 1e-9 for left, right in zip(a, ordered, strict=True))
               for ordered in (b, b[::-1]))


def _matches_face_boundary(shape, native_face_index, raw_face, incidence, endpoint_pairs):
    native_faces = subshapes(shape, TopAbs_FACE)
    if not 1 <= native_face_index <= len(native_faces):
        return False
    edges = subshapes(native_faces[native_face_index - 1], TopAbs_EDGE)
    raw_edges = {edge for edge, uses in incidence.items() if raw_face in uses}
    if len(edges) != len(raw_edges):
        return False
    for item in edges:
        edge = TopoDS.Edge(item)
        vertices = TopExp.FirstVertex_s(edge), TopExp.LastVertex_s(edge)
        if any(vertex.IsNull() for vertex in vertices):
            return False
        anchors = [BRep_Tool.Pnt_s(vertex).Coord() for vertex in vertices]
        matches = [entity for entity in raw_edges if _same_anchors(anchors, endpoint_pairs[entity])]
        if len(matches) != 1:
            return False
        raw_edges.remove(matches[0])
    return not raw_edges


def exterior_source_edges(step, product):
    incidence, supports = _face_adjacency(step, product.shell)
    endpoint_pairs = {}
    for edge in incidence:
        first, last, _ = step.links(edge, b"EDGE_CURVE")
        endpoint_pairs[edge] = [_endpoint(step, vertex) for vertex in (first, last)]
    return incidence, supports, endpoint_pairs


def bind_raw_exterior_edge(step, instance, name, row, source_edges):
    """Resolve one native edge against the original STEP and both of its finite face boundaries."""
    if len(instance.path) != 1 or not instance.location.IsIdentity():
        raise ValueError("Exterior STEP trim updates require a directly exported product with identity placement.")
    if row["sourceName"] != name or row["instancePath"] != list(instance.path):
        raise ValueError(f"Exterior trim occurrence identity changed for body {row['bodyIndex']}.")
    incidence, supports, endpoint_pairs = source_edges
    raw_matches = [edge for edge, points in endpoint_pairs.items() if _same_anchors(row["endpointAnchorsMm"], points)]
    if len(raw_matches) != 1:
        raise ValueError("The native endpoints do not identify a unique original STEP edge.")
    raw_edge, = raw_matches
    if row.get("sourceStepEdgeEntity", raw_edge) != raw_edge or len(incidence[raw_edge]) != 2:
        raise ValueError(f"Original STEP edge #{raw_edge} is not the approved endpoint-bound two-face relation.")
    _, _, curve = step.links(raw_edge, b"EDGE_CURVE")
    guide, left, right = step.links(curve, b"SURFACE_CURVE")
    first, _ = step.links(left, b"PCURVE")
    second, _ = step.links(right, b"PCURVE")
    if first == second or {first, second} != {supports[face] for face in incidence[raw_edge]}:
        raise ValueError(f"Original STEP edge #{raw_edge} does not bind exactly the two original trim supports.")
    native_to_raw = {}
    for face in row["incidentFaceIndices"]:
        matches = [entity for entity in incidence[raw_edge]
                   if _matches_face_boundary(instance.shape, face, entity, incidence, endpoint_pairs)]
        if len(matches) != 1:
            raise ValueError(f"Original STEP edge #{raw_edge} has no unique same-boundary original face match.")
        native_to_raw[face] = matches[0]
    if set(native_to_raw.values()) != incidence[raw_edge]:
        raise ValueError(f"Original STEP edge #{raw_edge} has ambiguous editable and retained support sides.")
    return {"bodyIndex": row["bodyIndex"], "edgeIndex": row["edgeIndex"], "targetFaceIndex": row["targetFaceIndex"],
            "sourceStepEdgeEntity": raw_edge, "sourceStepGuideEntity": guide,
            "sourceStepFaceEntities": sorted(incidence[raw_edge]), "sourceStepPCurveEntities": [left, right],
            "sourceStepTargetFaceEntity": native_to_raw[row["targetFaceIndex"]]}


def bind_raw_exterior_edges(step, records, names, rows):
    bound, by_body = [], {}
    for row in rows:
        index = row["bodyIndex"]
        product, instance, _, _ = records[index]
        if index not in by_body:
            by_body[index] = exterior_source_edges(step, product)
        bound.append(bind_raw_exterior_edge(step, instance, names[index], row, by_body[index]))
    return bound


def rebuild_exterior_scope(originals, scope, indices, evidence, fit_plan=None):
    from reconstruction_exterior_trims import reconstruct_exterior_guide_trims

    attempts = evidence.setdefault("exteriorGuideTrims", {}).setdefault("nativeAttempts", [])
    replacements, bodies = {}, []
    for index in indices:
        rows = [row for row in scope["rows"] if row["bodyIndex"] == index]
        progress("reconstruction-exterior-trim-native", bodyIndex=index, selectedTrimCount=len(rows))
        try:
            private, proof = reconstruct_exterior_guide_trims(originals[index], rows,
                                                           allow_paired=scope["schemaVersion"] == 2, fit_plan=fit_plan)
        except (ValueError, RuntimeError, TypeError, Standard_Failure) as error:
            attempts.append({"bodyIndex": index, "reason": str(error) or type(error).__name__,
                             **({"measurement": error.geometry_details} if hasattr(error, "geometry_details") else {})})
            continue
        ordinary, exact = (analyzer(private, mode).IsValid() for mode in (False, True))
        attempts.append({"bodyIndex": index, "ordinary": ordinary, "exact": exact, "proof": proof})
        replacements[index] = private
        # These are changed 2D relationships, not a movement of their original 3D guides.
        target_faces = sorted({row["targetFaceIndex"] for row in rows})
        bodies.append({"bodyIndex": index, "exact": exact, "standard": ordinary,
                       "sourceExact": analyzer(originals[index], True).IsValid(),
                       "nativeTolerancesPreserved": True, "sourceVerticesPreserved": True,
                       "modifiedEdgeIndices": sorted({row["edgeIndex"] for row in rows}),
                       "reconstructedEdges": [{"edgeIndex": row["edgeIndex"], "incidentFaceIndices": row["incidentFaceIndices"]}
                                              for row in {row["edgeIndex"]: row for row in rows}.values()],
                       "reconstructedSupports": [], "maxEdgeDisplacementMm": 0.,
                       "sourceChangedFaceIndices": target_faces, "candidateChangedFaceIndices": target_faces})
    evidence["selected"] = [{"bodyIndex": attempt["bodyIndex"], "nativeExact": attempt["exact"]}
                            for attempt in attempts if "exact" in attempt]
    if set(replacements) != set(indices):
        raise ValueError("At least one approved exterior trim could not be constructed within its original scope.")
    return replacements, {"bodies": bodies}


def verify_exterior_source_material(originals, staged, indices, boolean):
    """A native- and STEP-valid repair still requires unchanged source material."""
    for index in indices:
        purpose = f"verify original material after exterior trim correction for body {index}"
        original, candidate = originals[index], staged[index]
        for first, second in ((original, candidate), (candidate, original)):
            if solid_mass(boolean(BOPAlgo_CUT, first, second, purpose), purpose):
                raise ValueError(f"The approved exterior trim correction changed native material occupancy for body {index}.")


def exterior_verification(originals, staged, current, scope, evidence):
    from reconstruction_exterior_trims import verify_exterior_guide_readback

    attempts = evidence["exteriorGuideTrims"]["nativeAttempts"]
    fresh_by_body, unresolved = {}, []
    for attempt in attempts:
        index = attempt["bodyIndex"]
        rows = [row for row in scope["rows"] if row["bodyIndex"] == index]
        progress("reconstruction-exterior-trim-readback", bodyIndex=index, selectedTrimCount=len(rows))
        ordinary, exact = (analyzer(current[index], mode).IsValid() for mode in (False, True))
        result = {"bodyIndex": index, "ordinary": ordinary, "exact": exact}
        evidence["exteriorGuideTrims"].setdefault("readbackAttempts", []).append(result)
        try:
            proof = verify_exterior_guide_readback(originals[index], staged[index], current[index], rows,
                                                    allow_paired=scope["schemaVersion"] == 2)
            result["proof"] = proof
        except (ValueError, RuntimeError, TypeError, Standard_Failure) as error:
            result["reason"] = str(error) or type(error).__name__
            unresolved.append(index)
            continue
        if not (attempt["ordinary"] and attempt["exact"] and ordinary and exact and proof.get("transportPassed") is True):
            unresolved.append(index)
        fresh_by_body[index] = proof
    if unresolved:
        raise ValueError(f"Exterior trim diagnostics are saved, and complete native/default STEP acceptance failed for {unresolved}.")
    verified = []
    for binding in scope["rows"]:
        index, edge, target = (binding[key] for key in ("bodyIndex", "edgeIndex", "targetFaceIndex"))
        native, = (row for attempt in attempts if attempt["bodyIndex"] == index
                   for row in attempt["proof"]["rows"] if (row["edgeIndex"], row["targetFaceIndex"]) == (edge, target))
        fresh, = (row for row in fresh_by_body[index]["rows"]
                  if (row["edgeIndex"], row["targetFaceIndex"]) == (edge, target))
        tolerance = native["sourceToleranceMm"]
        if not (0 < tolerance < math.inf and native["sourceResidualMm"] > tolerance and
                all(0 <= value <= tolerance for value in (native["nativeResidualMm"], fresh["readbackResidualMm"]))):
            raise ValueError("The approved exterior trim exceeds its original independently verified edge tolerance.")
        verified.append({"binding": binding, "sourceToleranceMm": tolerance,
                         "sourceResidualMm": native["sourceResidualMm"], "nativeResidualMm": native["nativeResidualMm"],
                         "readbackResidualMm": fresh["readbackResidualMm"], "preserved3dGuide": True,
                         "preservedSupports": True, "preservedVertices": True, "preservedTopology": True,
                         "preservedOtherTrims": True, "preservedMaterial": True})
    return {"schemaVersion": scope["schemaVersion"], "sourceSha256": scope["sourceSha256"], "rows": verified}
