"""Apply only a verified finite two-solid patch to an isolated full CAD copy."""
from dataclasses import replace
import hashlib
import json
import math
from pathlib import Path


class OwnedPatchGraftError(ValueError):
    def __init__(self, message, report):
        super().__init__(message)
        self.geometry_details = {"ownedPatchGraft": report}


def outside_material_witnesses(witnesses, boxes, original, candidate):
    rows = []
    for witness in witnesses:
        point = witness["point"]
        if any(all(bounds[k]-1e-8 <= point[k] <= bounds[k+3]+1e-8 for k in range(3)) for bounds in boxes):
            continue
        before, after = original(point), candidate(point)
        expected = sorted(witness["sourceRegions"])
        passed = all(state["inside"] == expected and not state["boundary"] for state in (before, after))
        rows.append({"label": witness["label"], "pointMm": point, "sourceRegions": expected,
                     "before": before, "after": after, "passed": passed})
    return {"checked": len(rows), "failed": sum(not row["passed"] for row in rows), "rows": rows}


def graft(gmsh, job, volumes, sources, selection, receipt, source_sha, original, originals):
    from local_junction_classification import classifier
    from local_junction_repair import native_validity
    from two_solid_ownership import sha
    from owned_patch_proof import validate_proof, certify_source_box
    from owned_patch_interior import source_shapes, overlap_centres
    from worker_progress import progress
    scope, candidate = receipt["scope"], receipt["candidate"]
    indices, names, bounds = scope["bodyIndices"], scope["regionNames"], scope["boundsMm"]
    owner_index = scope["overlapOwnerBodyIndex"]
    if (receipt.get("contract") != "two-solid-source-ownership" or receipt.get("status") != "verified" or
            receipt.get("approximation") is not False or receipt.get("blockers") != [] or
            receipt["source"]["sha256"] != source_sha or receipt["source"].get("preserved") is not True or
            receipt["geometryChecks"]["nativeBrep"].get("status") != "passed" or
            receipt["geometryChecks"]["nativeBrep"].get("exactGeometryValid") is not True or
            receipt["meshChecks"]["native"].get("status") != "passed" or not receipt["meshChecks"]["native"].get("combinedPassed") or
            {r["region"] for r in receipt["meshChecks"]["native"]["regions"]} != set(names) or
            any(not r.get("passed") for r in receipt["meshChecks"]["native"]["regions"])):
        raise ValueError("Only a verified exact two-solid ownership receipt may enter a full-source graft.")
    regions = {body["index"]: body["region"] for body in job["bodies"]}
    if len(indices) != 2 or len(set(indices)) != 2 or [regions.get(index) for index in indices] != names or owner_index not in indices:
        raise ValueError("The finite ownership patch no longer identifies its current source materials.")
    for key, file in (("brep", "brepFile"), ("regionMap", "regionMapFile"), ("mesh", "meshFile")):
        if sha(selection[file]) != candidate[key]["sha256"]:
            raise ValueError("A verified ownership asset changed before full-source grafting.")
    audit = receipt["meshChecks"].get("materialOwnership", {})
    audit_file = Path(selection["receiptFile"]).parent/"native-material-audit.json"
    if (not audit.get("passed") or not audit.get("complete") or audit.get("mismatched") != 0 or audit.get("uncertain") != 0 or
            audit.get("sourceSha256") != source_sha or audit.get("mshSha256") != candidate["mesh"]["sha256"] or
            not audit_file.is_file() or sha(audit_file) != audit.get("sha256") or
            receipt["meshChecks"]["native"].get("checkedMshSha256") != candidate["mesh"]["sha256"] or
            sha(audit_file.parent/"native-material-samples.ndjson") != audit.get("rowsSha256") or
            sha(audit_file.parent/"native-material-samples.json") != audit.get("metadataSha256")):
        raise ValueError("The finite patch needs its unchanged complete final native source-material audit.")
    proof_file = selection.get("continuousProofFile")
    if not proof_file or sha(proof_file) != receipt["continuousProof"]["sha256"]:
        raise ValueError("The continuous finite ownership proof is missing or changed.")
    folder = Path(job["out"]).parent/f"owned-patch-graft-{selection['receiptSha256'][:12]}"
    folder.mkdir()
    progress("owned-patch-graft", status="revalidating-source", sourceBodyIndices=indices)
    proof = json.loads(Path(proof_file).read_text())
    current_proof_file = None
    if proof.get("sourceBrepSha256") != original["brepSha256"]:
        # BREP serialization may differ after cache/STEP import. Never accept
        # that difference by weakening the hash: recompute the whole continuous
        # proof from this actual source snapshot and its strict body identities.
        ordered = source_shapes(original)
        proof = certify_source_box([ordered[i] for i in indices], ordered, source_sha,
                                   original["brepSha256"], indices, bounds, owner_index, source_proof=proof.get("options"))
        current_proof_file = folder/"current-source-continuous-proof.json"
        current_proof_file.write_text(json.dumps(proof, indent=2))
    continuous = validate_proof(proof, source_sha, original["brepSha256"], indices, bounds)
    origin = candidate["originMm"]
    if len(origin) != 3 or any(abs(origin[k]-(bounds[k]+bounds[k+3])/2) > 1e-9 for k in range(3)):
        raise ValueError("The finite ownership patch has a different coordinate frame.")
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.TopoDS import TopoDS_Shape
    from OCP.BRepBndLib import BRepBndLib
    from OCP.Bnd import Bnd_Box
    bounded_patch = TopoDS_Shape()
    if not BRepTools.Read_s(bounded_patch, selection["brepFile"], BRep_Builder()):
        raise ValueError("The frozen ownership BREP could not be independently read.")
    precise_box = Bnd_Box()
    BRepBndLib.AddOptimal_s(bounded_patch, precise_box, False, False)
    native_bounds = [*precise_box.CornerMin().Coord(), *precise_box.CornerMax().Coord()]
    if any(native_bounds[k]+origin[k] < bounds[k]-1e-6 or native_bounds[k+3]+origin[k] > bounds[k+3]+1e-6 for k in range(3)):
        raise ValueError("The actual native ownership geometry escapes its authorized box.")
    from owned_patch_native import read, solids, third_body_clearance
    from source_shell_identity import serialized_signatures
    third_body_checks = []
    for index, tag in enumerate(volumes):
        if index in regions and index not in indices:
            box = gmsh.model.getBoundingBox(3, tag)
            if all(box[k] <= bounds[k+3] and box[k+3] >= bounds[k] for k in range(3)):
                current_dir = folder/f"third-source-{index}"
                current_dir.mkdir()
                _, snapshots = serialized_signatures(gmsh, [tag], current_dir)
                current, = solids(read(snapshots[0]["file"]))
                check = {"sourceBodyIndex": index, "region": regions[index], "sha256": snapshots[0]["sha256"],
                         **third_body_clearance(current, bounds)}
                third_body_checks.append(check)
                if not check["clear"]:
                    raise OwnedPatchGraftError(f"Clearance from unselected source body {regions[index]} is unproved inside the finite graft box.",
                                               {"boundsMm": bounds, "thirdBodyClearanceChecks": third_body_checks})
    occ = gmsh.model.occ
    imported = occ.importShapes(selection["brepFile"], highestDimOnly=True)
    occ.translate(imported, *origin)
    occ.synchronize()
    mapping = json.loads(Path(selection["regionMapFile"]).read_text())
    if mapping.get("originMm") != origin or mapping.get("units") != "mm":
        raise ValueError("The finite ownership material map has a different frame.")
    matched, used = {}, set()
    for dim, tag in imported:
        matches = [i for i, row in enumerate(mapping["volumes"]) if i not in used and dim == 3 and
                   math.isclose(row["volumeMm3"], occ.getMass(3, tag), rel_tol=1e-7, abs_tol=1e-10) and
                   math.dist([row["centerMm"][k]+origin[k] for k in range(3)], occ.getCenterOfMass(3, tag)) < 1e-7]
        if len(matches) != 1:
            raise ValueError("The finite ownership BREP does not uniquely match its two material volumes.")
        i, = matches
        used.add(i)
        matched[(3, tag)] = mapping["volumes"][i]["region"]
    if len(used) != len(mapping["volumes"]) or set(matched.values()) != set(names):
        raise ValueError("The finite ownership patch must contain exactly its two solids.")
    kernel = candidate.get("normalizedKernel")
    if kernel:
        from conditioned_patch_classifier import conditioned_classifier
        construction = receipt["geometryChecks"]["nonOwnerConstruction"]
        if construction["construction"] != "normalized-certified-source-graphs" or not selection.get("normalizedKernelFile"):
            raise ValueError("The conditioned ownership patch requires its original frozen kernel.")
        local_classify = conditioned_classifier(selection["normalizedKernelFile"], kernel["sha256"], candidate["brep"]["sha256"],
                                                construction["kernelUnitsPerMm"], origin, mapping, folder)
    else:
        local_classify = classifier(gmsh, matched, folder/"translated-owned-patch.brep", original=True)
    owner = regions[owner_index]

    def wanted(point, inside):
        state = original["classify"](point)
        if state["boundary"]:
            return None
        return [owner] if inside and set(state["inside"]) == set(names) else state["inside"]

    epsilon = min(bounds[k+3]-bounds[k] for k in range(3))*1e-5
    inside_points, outside_points = [], []
    import itertools
    for axis, side in itertools.product(range(3), (0, 1)):
        free = [k for k in range(3) if k != axis]
        for a, b in itertools.product((.07, .29, .5, .71, .93), repeat=2):
            point = list(origin)
            point[axis] = bounds[axis+3*side]+(epsilon if side == 0 else -epsilon)
            for k, fraction in zip(free, (a, b)):
                point[k] = bounds[k]+fraction*(bounds[k+3]-bounds[k])
            inside_points.append((point, wanted(point, True)))
            other = list(point)
            other[axis] += -2*epsilon if side == 0 else 2*epsilon
            outside_points.append((other, wanted(other, False)))
    for point, expected in inside_points:
        state = local_classify(point)
        if expected is not None and (state["boundary"] or state["inside"] != expected):
            raise ValueError("The finite ownership patch changes a source material on its inside seam.")
    interior_points = []
    for point in overlap_centres(proof, bounds, indices, owner_index, original):
        before, local = original["classify"](point), local_classify(point)
        if before["boundary"] or before["inside"] != sorted(names):
            raise ValueError(f"The two original materials are not distinctly inside at overlap probe {point}.")
        if local["boundary"] or local["inside"] != [owner]:
            raise ValueError(f"The verified local patch does not uniquely assign overlap probe {point} to {owner}.")
        interior_points.append((point, [owner]))
    trimmed = next(index for index in indices if index != owner_index)
    trimmed_name = regions[trimmed]
    removed = receipt["geometryChecks"]["idealContactRemovedFromNonOwnerMm3"]
    interval = continuous["overlapVolumeBoundsMm3"]
    from owned_box_volume import removal_matches
    resolution = receipt["geometryChecks"].get("nonOwnerConstruction", {}).get("integrationResolutionMm3", 0)
    if not removal_matches(removed, interval, 1e-10, resolution):
        raise ValueError("The finite ownership removal exceeds its continuous original-CAD intersection bound.")
    from owned_patch_native import replace_cover, original_volumes
    progress("owned-patch-graft", status="applying-finite-patch", sourceBodyIndices=indices)
    native_rebuild = replace_cover(gmsh, volumes[trimmed], selection["brepFile"], mapping, trimmed_name, origin, bounds, folder)
    expected_mass = native_rebuild["beforeVolumeMm3"]-removed
    actual_mass = native_rebuild["afterVolumeMm3"]
    if native_rebuild["solids"] != 1 or not math.isclose(actual_mass, expected_mass, rel_tol=1e-5, abs_tol=1e-9):
        native_rebuild.update(expectedVolumeMm3=expected_mass, relativeVolumeError=(actual_mass-expected_mass)/expected_mass)
        (folder/"native-rebuild-volume-failure.json").write_text(json.dumps(native_rebuild, indent=2))
        raise OwnedPatchGraftError("The finite ownership cover did not reclose within the unchanged full-source native volume tolerance.", native_rebuild)
    canonical = original.setdefault("canonicalMasses", {})
    canonical.update(original_volumes(original["file"], original["bindings"], [index for index in indices if index not in canonical]))
    adjustments = original.setdefault("approvedAdjustments", {})
    for index in indices:
        if index not in adjustments:
            adjustments[index] = next(source.volume for source in sources if source.index == index)-originals[index]
    adjustments[trimmed] -= removed
    old_cover = (3, volumes[trimmed])
    occ.remove([old_cover, *matched], recursive=True)
    new_entities = occ.importShapes(native_rebuild["path"], highestDimOnly=True)
    if len(new_entities) != 1 or new_entities[0][0] != 3:
        raise ValueError("The native rebuilt cover did not import as one source solid.")
    volumes[trimmed] = new_entities[0][1]
    sources = [replace(source, volume=canonical[source.index]+adjustments[source.index]) if source.index in indices else source for source in sources]
    occ.synchronize()
    final = classifier(gmsh, {(3, volumes[index]): name for index, name in regions.items()}, folder/"source-after-owned-patch.brep", original=True)
    failures = []
    for point, expected in inside_points+outside_points+interior_points:
        state = final(point)
        if expected is not None and (state["boundary"] or state["inside"] != expected):
            failures.append({"pointMm": point, "expected": expected, "actual": state})
    gaps = []
    for witness in receipt["geometryChecks"]["positiveGapWitnesses"]:
        point = witness["pointMm"]
        source, state = original["classify"](point), final(point)
        passed = not source["inside"] and not source["boundary"] and not state["inside"] and not state["boundary"]
        gaps.append({"pointMm": point, "passed": passed, "source": source, "candidate": state})
    full_brep = folder/"grafted-full-source.brep"
    gmsh.write(str(full_brep))
    report = {"contract": "two-solid-source-ownership", "receiptSha256": selection["receiptSha256"],
              "brepSha256": candidate["brep"]["sha256"], "boundsMm": bounds, "sourceBodyIndices": indices,
              "nativeLocalBoundsMm": native_bounds, "thirdBodyClearanceChecks": third_body_checks,
              "trimmedSourceIndex": trimmed,
              "boundarySamples": len(inside_points), "outsideBoundarySamples": len(outside_points),
              "overlapInteriorSamples": len(interior_points),
              "gapWitnesses": gaps, "seamFailures": failures[:20], "seamFailureCount": len(failures),
              "componentEnclosed": continuous["componentEnclosed"], "remainingOutsideScope": receipt["remainingOutsideScope"],
              "fullSourceBrep": {"path": str(full_brep), "sha256": sha(full_brep), "units": "mm"},
              "volumeAdjustments": [{"sourceBodyIndex": index, "region": regions[index], "originalSourceVolumeMm3": canonical[index],
                                     "approvedVolumeAdjustmentMm3": adjustments[index]}
                                    for index in indices],
              "nativeRebuild": native_rebuild, "measuredRebuiltVolumeMm3": actual_mass, "expectedRebuiltVolumeMm3": expected_mass,
              "unexplainedVolumeResidualMm3": actual_mass-expected_mass,
              "verificationPoints": [{"pointMm": point, "expectedRegions": expected} for point, expected in inside_points+outside_points+interior_points],
              "engineeringAccepted": False}
    if current_proof_file:
        report["currentSourceContinuousProof"] = {"path": str(current_proof_file), "sha256": sha(current_proof_file), "sourceBrepSha256": original["brepSha256"]}
    report["nativeBrep"] = {"status": "not-run", "reason": "Full-source exact validation follows all selected finite grafts."}
    proof_path = folder/"owned-patch-graft.json"
    proof_path.write_text(json.dumps(report, indent=2))
    progress("owned-patch-graft", status="staged", sourceBodyIndices=indices, seamFailureCount=len(failures), componentEnclosed=continuous["componentEnclosed"])
    if failures or any(not row["passed"] for row in gaps):
        raise OwnedPatchGraftError("The finite ownership patch was staged in the full CAD copy, but seam, positive-gap or full-source exact geometry validation remains blocked.", report)
    return volumes, sources, report
