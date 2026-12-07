"""Authorize and verify paired conic trim reconstruction on frozen native edges."""

import hashlib
import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Tool
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_step import AREA_MM2, inventory, metrics, read_step, subshapes
from cad_reconstruction import ReconstructionError, protected_unchanged
from cad_validity import analyzer, indexed
from reconstruction_conic_shared_edge import rebind_conic_trims, trace_shared_conic_guide
from reconstruction_curves import NATIVE_ERRORS, curve_samples, edge_range
from reconstruction_identity import verify_selected_exchange
from reconstruction_paired_trims import measure_paired_scope, validate_paired_trims
from reconstruction_stock import write_stock_donor
from reconstruction_stock_batch import certify_regenerated_edges
from reconstruction_stock_inspection import inspect_stock


def _digest(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None


def _valid_path(value):
    return (isinstance(value, list) and 1 <= len(value) <= 64
            and all(isinstance(item, str) and 0 < len(item) <= 512 for item in value))


def validate_conic_scope(scope, source_sha256, selected, protection):
    keys = {"sourceSha256", "bodyIndices", "instancePaths", "facePairs", "boundaryPairs"}
    if (not isinstance(scope, dict) or set(scope) != keys or scope["sourceSha256"] != source_sha256
            or not _digest(scope["sourceSha256"])):
        raise ValueError("The paired conic scope does not identify the current frozen STEP.")
    indices = scope["bodyIndices"]
    if (not isinstance(indices, list) or len(indices) != 2 or any(type(i) is not int or i < 0 for i in indices)
            or len(set(indices)) != 2 or set(indices) != set(selected)):
        raise ValueError("The paired conic scope must identify precisely the two selected occurrences.")
    paths = scope["instancePaths"]
    if not isinstance(paths, list) or len(paths) != 2 or not all(_valid_path(path) for path in paths):
        raise ValueError("The paired conic scope must identify the two frozen occurrence paths.")
    if (any(protection.get(key) for key in ("overlapWindows", "naturalInterfaces", "referenceGaps"))
            or any(row.get("candidateStates", row["states"]) != row["states"] for row in protection.get("occupancy", []))):
        raise ValueError("A scoped conic reconstruction does not grant ownership cuts or other geometry edits.")
    validate_paired_trims(_contact_request(scope), indices, selected)
    perimeters = [{row["faceIndices"][i]: set(row["edgeIndices"][i]) for row in scope["facePairs"]} for i in range(2)]
    boundaries = scope["boundaryPairs"]
    if not isinstance(boundaries, list) or not 1 <= len(boundaries) <= 64:
        raise ValueError("The paired conic scope requires explicit original curve bindings.")
    used = [set(), set()]
    for pair in boundaries:
        if not isinstance(pair, list) or len(pair) != 2:
            raise ValueError("Each conic boundary must bind an original curve on both bodies.")
        for i, entry in enumerate(pair):
            if not isinstance(entry, dict) or set(entry) != {"edgeIndex", "faceIndices", "guideSha256"}:
                raise ValueError("Each original conic curve requires its edge, incident faces and curve fingerprint.")
            edge, faces = entry["edgeIndex"], entry["faceIndices"]
            if (type(edge) is not int or edge < 1 or edge in used[i] or not _digest(entry["guideSha256"])
                    or not isinstance(faces, list) or len(faces) != 2 or any(type(f) is not int for f in faces)
                    or faces[0] == faces[1] or any(edge not in perimeters[i].get(f, ()) for f in faces)):
                raise ValueError("A conic guide leaves its explicitly approved frozen contact perimeter.")
            used[i].add(edge)


def _contact_request(scope):
    return {key: scope[key] for key in ("bodyIndices", "facePairs")}


def _measure_contacts(shapes, scope, boolean):
    _, contacts = measure_paired_scope(shapes, _contact_request(scope), boolean)
    faces = [indexed(shapes[i], TopAbs_FACE) for i in scope["bodyIndices"]]
    for row in contacts:
        estimates = []
        for mapping, i in zip(faces, row["faceIndices"], strict=True):
            face = TopoDS.Face(mapping.FindKey(i))
            refinements = []
            for target in (1e-7, 1e-9):
                props = GProp_GProps()
                error = BRepGProp.SurfaceProperties_s(face, props, target, False)
                area = props.Mass()
                if not math.isfinite(area) or area <= 0 or not math.isfinite(error):
                    raise ValueError("The approved contact has no finite adaptive physical area.")
                refinements.append(area)
            estimates.append(refinements)
        row["contactAreaMm2"] = min(values[-1] for values in estimates)
        row["areaIntegrationsMm2"] = estimates
        row["areaConverged"] = all(abs(a - b) <= AREA_MM2 for a, b in estimates)
    return contacts


def source_curve_digest(edge):
    """Fingerprint the original finite, oriented 3D guide in world millimetres."""
    curve, first, last = edge_range(edge)
    guide = BRep_Tool.Curve_s(edge, first, last)
    locations = [curve.Value(t).Coord() for t in curve_samples((guide,), first, last, 33)]
    rounded = [[round(coordinate, 8) for coordinate in point] for point in locations]
    record = [str(curve.GetType()), format(first, ".12g"), format(last, ".12g"), rounded]
    return hashlib.sha256(json.dumps(record, separators=(",", ":")).encode("ascii")).hexdigest()


def bind_conic_scope(originals, scope, paths, boolean):
    """Resolve every proposed contact, original coedge, and paired guide on the input."""
    indices = scope["bodyIndices"]
    if any(list(paths[index]) != path for index, path in zip(indices, scope["instancePaths"], strict=True)):
        raise ValueError("The paired conic occurrence path differs from the current frozen source.")
    contacts = _measure_contacts(originals, scope, boolean)
    face_maps = [indexed(originals[i], TopAbs_FACE) for i in indices]
    edge_maps = [indexed(originals[i], TopAbs_EDGE) for i in indices]
    records = []
    for pair in scope["boundaryPairs"]:
        bound = []
        for current, faces, edges in zip(pair, face_maps, edge_maps, strict=True):
            i = current["edgeIndex"]
            if not 1 <= i <= edges.Extent():
                raise ValueError("The original conic edge is missing from the frozen occurrence.")
            edge = TopoDS.Edge(edges.FindKey(i).Oriented(TopAbs_FORWARD))
            incidence = {j for j in range(1, faces.Extent() + 1)
                         if any(edge.IsSame(item) for item in subshapes(faces.FindKey(j), TopAbs_EDGE))}
            if incidence != set(current["faceIndices"]) or source_curve_digest(edge) != current["guideSha256"]:
                raise ValueError("The current native incidence or 3D curve differs from its approved conic binding.")
            bound.append((current, edge, tuple(TopoDS.Face(faces.FindKey(j)) for j in current["faceIndices"])))
        records.append(tuple(bound))
    return records, contacts


def verify_conic_contacts(shapes, scope, contacts, boolean):
    actual = _measure_contacts(shapes, scope, boolean)
    proof = []
    for old, new in zip(contacts, actual, strict=True):
        if not old["areaConverged"] or not new["areaConverged"]:
            raise ValueError(f"Approved contact faces {old['faceIndices']} lack a converged area within the existing budget.")
        difference = abs(old["contactAreaMm2"] - new["contactAreaMm2"])
        if difference > AREA_MM2:
            raise ValueError(f"Approved contact faces {old['faceIndices']} changed area by {difference:.12g} mm².")
        proof.append({**old, "afterAreaMm2": new["contactAreaMm2"],
                      "afterAreaIntegrationsMm2": new["areaIntegrationsMm2"], "afterAreaConverged": True})
    return proof


def _unchanged_outside(original, edited, allowed):
    old_faces, new_faces = [list(map(TopoDS.Face, subshapes(s, TopAbs_FACE))) for s in (original, edited)]
    old_edges, new_edges = [list(map(TopoDS.Edge, subshapes(s, TopAbs_EDGE))) for s in (original, edited)]
    if (len(old_faces), len(old_edges)) != (len(new_faces), len(new_edges)):
        raise ValueError("The scoped conic trim changed occurrence topology.")
    for i, (old, new) in enumerate(zip(old_edges, new_edges, strict=True), 1):
        if i in allowed or BRep_Tool.Degenerated_s(old):
            continue
        _, first, last = edge_range(old)
        _, lower, upper = edge_range(new)
        left, right = TopLoc_Location(), TopLoc_Location()
        if ((first, last) != (lower, upper)
                or BRep_Tool.Curve_s(old, left, first, last) is not BRep_Tool.Curve_s(new, right, lower, upper)
                or not left.IsEqual(right)):
            raise ValueError("An unapproved original 3D edge changed during scoped conic reconstruction.")
    edge_ids = indexed(original, TopAbs_EDGE)
    edges = {i: sorted({edge_ids.FindIndex(e) for e in subshapes(face, TopAbs_EDGE)} - allowed)
             for i, face in enumerate(old_faces, 1)}
    if not protected_unchanged(edges, old_faces, new_faces, old_edges, new_edges, edges):
        raise ValueError("An unapproved trim or original mathematical support changed.")


def _native_report(index, original, result, edits, scoped_edges):
    standard, exact = [analyzer(result, flag) for flag in (False, True)]
    old = analyzer(original, True)
    faces = subshapes(result, TopAbs_FACE)
    return {
        "bodyIndex": index, "sourceExact": old.IsValid(),
        "sourceFailedFaceCount": sum(not old.IsValid(f) for f in subshapes(original, TopAbs_FACE)),
        "standard": standard.IsValid(), "exact": exact.IsValid(),
        "failedFaceIndices": [i for i, f in enumerate(faces, 1) if not exact.IsValid(f)],
        "nativeTolerancesPreserved": True, "sourceVerticesPreserved": True,
        "protectedTrimGeometryPreserved": True, "protectedSupportGeometryPreserved": True,
        "modifiedEdgeIndices": sorted(row["edgeIndex"] for row in edits),
        "modifiedFaceIndices": sorted({i for row in edits for i in row["incidentFaceIndices"]}),
        "reconstructedEdges": edits, "reconstructedSupports": [],
        "effectiveProtectedFaceIndices": [],
        "referenceFaceIndexMap": {i: i for i in range(1, len(faces) + 1)},
        "scopedSourceEdgeIndices": sorted(scoped_edges),
        "maxEdgeDisplacementMm": max((max(row["sourceToCandidateTrimMm"], row["candidateToSourceTrimMm"])
                                       for row in edits), default=0.),
    }


def rebuild_conic_scope(originals, scope, bindings, contacts, boolean):
    """Attempt only the pinned original guides, keeping failing scope receipts."""
    indices = scope["bodyIndices"]
    private = {i: originals[i] for i in indices}
    allowed = {i: {pair[k]["edgeIndex"] for pair in scope["boundaryPairs"]} for k, i in enumerate(indices)}
    edits = {i: [] for i in indices}
    evidence = {"schemaVersion": 1, "reference": "xde-occurrence-face-edge-1-based",
                "lengthUnit": "mm", "sourcePairedConicTrims": contacts, "unresolvedConicGuides": []}
    for first, second in bindings:
        try:
            guide = trace_shared_conic_guide(first[1], *first[2])
            proposals = [rebind_conic_trims(private[i], [(item[0]["edgeIndex"], item[0]["faceIndices"], guide)], allowed[i])
                         for i, item in zip(indices, (first, second), strict=True)]
        except NATIVE_ERRORS as error:
            evidence["unresolvedConicGuides"].append({
                "originalEdgePair": [first[0]["edgeIndex"], second[0]["edgeIndex"]],
                "reason": str(error) or type(error).__name__,
            })
            continue
        for i, (replacement, proof) in zip(indices, proposals, strict=True):
            private[i] = replacement
            edits[i].extend(proof)
    evidence["bodies"] = []
    for index in indices:
        _unchanged_outside(originals[index], private[index], {row["edgeIndex"] for row in edits[index]})
        evidence["bodies"].append(_native_report(index, originals[index], private[index], edits[index], allowed[index]))
    try:
        staged = [private.get(i, shape) for i, shape in enumerate(originals)]
        evidence["nativePairedConicTrims"] = verify_conic_contacts(staged, scope, contacts, boolean)
    except NATIVE_ERRORS as error:
        evidence["conicContactFailure"] = str(error) or type(error).__name__

    with TemporaryDirectory(prefix="thermal-paired-conic-scope-") as scratch:
        for body in evidence["bodies"]:
            index = body["bodyIndex"]
            exchange = {"accepted": False, "target": "default AP214 STEP readback", "passes": []}
            body["stockExchange"] = exchange
            try:
                path = Path(scratch) / f"scoped-conic-{index}.step"
                write_stock_donor(private[index], path)
                _, (receiver,), _ = inventory(read_step(str(path)))
                snapshot = inspect_stock(private[index], receiver.shape, set())
                exchange["passes"].append({"pass": "scoped-conic", **snapshot.report,
                                           "measuredBoundaries": list(snapshot.failures)})
                exchange["remainingOutsideApprovedGuideIndices"] = [
                    row["edgeIndex"] for row in snapshot.failures if row["edgeIndex"] not in allowed[index]]
                modified = body["modifiedEdgeIndices"]
                if not modified or len(modified) != len(allowed[index]):
                    continue
                checks, rejected = certify_regenerated_edges(private[index], snapshot, {"regeneratedEdgeIndices": modified})
                exchange["approvedGuideReadback"] = checks
                exchange["rejectedApprovedGuideIndices"] = rejected
                if snapshot.clear and body["exact"] and len(checks) == len(modified) and not rejected:
                    matched, normalized = verify_selected_exchange(
                        private[index], snapshot.shape, metrics(private[index]), metrics(snapshot.shape),
                        f"scoped conic occurrence {index}",
                    )
                    exchange.update(accepted=True, verification={
                        "matchedToleranceEntities": matched, "normalizedPointEdges": normalized,
                    })
            except NATIVE_ERRORS as error:
                exchange["passes"].append({"pass": "scoped-conic", "reason": str(error) or type(error).__name__})

    if (evidence["unresolvedConicGuides"] or "conicContactFailure" in evidence or
            not all(row["standard"] and row["exact"] and row["stockExchange"]["accepted"]
                    and set(row["modifiedEdgeIndices"]) == allowed[row["bodyIndex"]] for row in evidence["bodies"])):
        raise ReconstructionError("The approved paired conic scope did not pass all native and ordinary STEP checks.",
                                  evidence)
    return private, evidence
