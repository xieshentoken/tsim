"""Graft verified local shared CAD geometry into source bodies before full partition.

The imported candidate is geometry, never a replacement for the engineering
mesh. The complete assembly is remeshed and reaccepted afterwards.
"""
from dataclasses import replace
import hashlib
import itertools
import json
import math
from pathlib import Path


def _sha(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def graft(gmsh, job, volumes, sources, source_sha256):
    from local_junction_classification import classifier
    from local_junction_contract import finite_vector
    from owned_patch_coverage import diagnostic_mode, remaining_coverage, stop_before_assembly_repair
    diagnostic_mode(job)
    occ = gmsh.model.occ
    region_of_index = {body["index"]: body["region"] for body in job["bodies"]}
    all_reports, boxes = [], []
    originals = {source.index: source.volume for source in sources if source.index is not None}
    original_owned_source = None
    repaired_assembly = None
    if any(json.loads(Path(selection["receiptFile"]).read_text()).get("contract") == "two-solid-source-ownership"
           for selection in job.get("junctionGrafts", [])):
        first = Path(job["out"]).parent
        snapshot = first/"source-original-before-grafts.brep"
        original_owned_source = {"classify": classifier(gmsh, {(3, volumes[index]): name for index, name in region_of_index.items()}, snapshot, original=True),
                                 "brepSha256": _sha(snapshot), "file": str(snapshot)}
        from local_junction_identity import gmsh_signature
        original_owned_source["bindings"] = [gmsh_signature(gmsh, (3, tag)) for tag in volumes]
    for selection in job.get("junctionGrafts", []):
        if _sha(selection["receiptFile"]) != selection["receiptSha256"]:
            raise ValueError("Junction graft receipt changed before native use.")
        receipt = json.loads(Path(selection["receiptFile"]).read_text())
        if receipt.get("contract") == "two-solid-source-ownership":
            from cad_two_solid_graft import graft as graft_owned
            bounds = receipt["scope"]["boundsMm"]
            if any(all(bounds[k] < previous[k+3] and bounds[k+3] > previous[k] for k in range(3)) for previous in boxes):
                raise ValueError("Finite ownership graft windows must be disjoint.")
            boxes.append(bounds)
            volumes, sources, report = graft_owned(gmsh, job, volumes, sources, selection, receipt,
                                                   source_sha256, original_owned_source, originals)
            all_reports.append(report)
            continue
        checks, candidate, scope = receipt["geometryChecks"], receipt["candidate"], receipt["scope"]
        native = receipt["meshChecks"]["native"]
        if (receipt.get("status") != "verified" or receipt.get("approximation") is not False or receipt.get("blockers") != [] or
                receipt["source"]["sha256"] != source_sha256 or receipt["source"].get("preserved") is not True or
                checks.get("nativeBrep", {}).get("status") != "passed" or not checks["nativeBrep"].get("exactGeometryValid") or
                native.get("status") != "passed" or not native.get("combinedPassed") or any(not row.get("passed") for row in native["regions"])):
            raise ValueError("An unverified junction cannot enter the engineering geometry.")
        for key, path in (("brep", "brepFile"), ("regionMap", "regionMapFile"), ("mesh", "meshFile")):
            if _sha(selection[path]) != candidate[key]["sha256"]:
                raise ValueError(f"The verified junction {key} identity changed.")
        indices, names, bounds = scope["bodyIndices"], scope["regionNames"], scope["boundsMm"]
        if len(indices) != 2 or len(set(indices)) != 2 or [region_of_index.get(index) for index in indices] != names or not finite_vector(bounds, 6) or any(bounds[k] >= bounds[k+3] for k in range(3)):
            raise ValueError("The junction source indices no longer identify its assigned materials.")
        if any(all(bounds[k] < previous[k+3] and bounds[k+3] > previous[k] for k in range(3)) for previous in boxes):
            raise ValueError("Junction graft windows must be disjoint.")
        boxes.append(bounds)
        origin = candidate["originMm"]
        if not finite_vector(origin, 3) or candidate["brep"].get("units") != "mm" or any(abs(origin[k] - (bounds[k]+bounds[k+3])/2) > 1e-8 for k in range(3)):
            raise ValueError("The local junction origin does not match its source window.")
        for index in region_of_index:
            box = gmsh.model.getBoundingBox(3, volumes[index])
            if index not in indices and all(box[k] < bounds[k+3] and box[k+3] > bounds[k] for k in range(3)):
                raise ValueError("An unselected source material enters the junction graft window.")
        folder = Path(selection["receiptFile"]).parent
        original_entities = {(3, volumes[index]): region for index, region in region_of_index.items()}
        original_classify = classifier(gmsh, original_entities, folder/"source-before-graft.brep", original=True)
        owner = region_of_index[scope["overlapOwnerBodyIndex"]]
        def normalized(state):
            # Native ON points have zero material volume. Keep them out of the
            # seam volume comparison; independently supplied witnesses must be IN.
            if state["boundary"]:
                return None
            found = state["inside"]
            return [owner] if len(found) == 2 and set(found) == set(names) else found or ["air"]
        epsilon = min(bounds[k+3]-bounds[k] for k in range(3))*1e-5
        seam_points, outside_seam_points = [], []
        for axis, side in itertools.product(range(3), (0, 1)):
            free = [k for k in range(3) if k != axis]
            for a, b in itertools.product((.07, .29, .5, .71, .93), repeat=2):
                point = [(bounds[k]+bounds[k+3])/2 for k in range(3)]
                point[axis] = bounds[axis+3*side] + (epsilon if side == 0 else -epsilon)
                for k, fraction in zip(free, (a, b)):
                    point[k] = bounds[k] + fraction*(bounds[k+3]-bounds[k])
                seam_points.append((point, normalized(original_classify(point))))
                outside_point = list(point)
                outside_point[axis] += -2*epsilon if side == 0 else 2*epsilon
                outside_seam_points.append((outside_point, normalized(original_classify(outside_point))))
        witness_points = [(row["pointMm"], [row["expectedRegion"]]) for row in checks["gapWitnesses"]]
        if (not witness_points or any(not finite_vector(point, 3) or expected[0] not in ["air", *names] or not all(bounds[k] < point[k] < bounds[k+3] for k in range(3)) for point, expected in witness_points) or
                not any(expected == ["air"] for _, expected in witness_points) or any(normalized(original_classify(point)) != expected for point, expected in witness_points)):
            raise ValueError("The junction's independent gap witnesses do not match the original source.")
        imported = occ.importShapes(selection["brepFile"], highestDimOnly=True)
        occ.translate(imported, *origin)
        occ.synchronize()
        mapping = json.loads(Path(selection["regionMapFile"]).read_text())
        if mapping.get("units") != "mm" or mapping.get("originMm") != origin:
            raise ValueError("The junction material map has a different coordinate frame.")
        matched, used = {}, set()
        for dim, tag in imported:
            if dim != 3:
                raise ValueError("The junction BREP contains an unexpected non-volume root.")
            mass, center = occ.getMass(3, tag), occ.getCenterOfMass(3, tag)
            matches = [i for i, row in enumerate(mapping["volumes"]) if i not in used and
                       math.isclose(row["volumeMm3"], mass, rel_tol=1e-5, abs_tol=1e-9) and
                       math.dist([row["centerMm"][k]+origin[k] for k in range(3)], center) < 1e-6]
            if len(matches) != 1:
                raise ValueError("A junction CAD volume does not uniquely match its exported material map.")
            i, = matches
            used.add(i)
            matched[(3, tag)] = mapping["volumes"][i]["region"]
            bb = gmsh.model.getBoundingBox(3, tag)
            if any(bb[k] < bounds[k]-1e-5 or bb[k+3] > bounds[k+3]+1e-5 for k in range(3)):
                raise ValueError("A junction CAD volume escapes its source window.")
        if len(used) != len(mapping["volumes"]) or set(matched.values()) != {"air", *names}:
            raise ValueError("The junction material map does not cover exactly the local CAD volumes.")
        candidate_classify = classifier(gmsh, matched, folder/"translated-junction.brep")
        if sum(expected is not None for _, expected in seam_points) < 100:
            raise ValueError("Too few unambiguous source material points cover the junction seam.")
        for point, expected in seam_points + witness_points:
            if expected is not None and normalized(candidate_classify(point)) != expected:
                raise ValueError(f"Junction seam or positive-gap material mismatch at {point}: expected {expected}.")
        adjustments = []
        for index, name in zip(indices, names):
            entity = (3, volumes[index])
            make_box = lambda: (3, occ.addBox(*bounds[:3], *[bounds[k+3]-bounds[k] for k in range(3)]))
            clipped, _ = occ.intersect(occ.copy([entity]), [make_box()])
            original_local = math.fsum(occ.getMass(dim, tag) for dim, tag in clipped if dim == 3)
            occ.remove(clipped, recursive=True)
            pieces = [entity for entity, region in matched.items() if region == name]
            local_mass = math.fsum(occ.getMass(dim, tag) for dim, tag in pieces)
            approved_delta = 0 if name == owner else -checks["idealContactRemovedFromNonOwnerMm3"]
            if not math.isclose(local_mass, original_local + approved_delta, rel_tol=1e-5, abs_tol=1e-8):
                raise ValueError("The junction changes source volume beyond the explicit ideal-contact ownership.")
            outside, _ = occ.cut([entity], [make_box()])
            if outside:
                rebuilt, _ = occ.fuse(outside, pieces)
            else:
                rebuilt = pieces
            rebuilt = [entity for entity in rebuilt if entity[0] == 3]
            occ.synchronize()
            expected_mass = next(source.volume for source in sources if source.index == index) + approved_delta
            if len(rebuilt) != 1 or not math.isclose(occ.getMass(*rebuilt[0]), expected_mass, rel_tol=1e-5, abs_tol=1e-8):
                raise ValueError("The source body did not close into one volume after junction grafting.")
            volumes[index] = rebuilt[0][1]
            sources = [replace(source, volume=expected_mass) if source.index == index else source for source in sources]
            adjustments.append({"sourceBodyIndex": index, "region": name, "originalSourceVolumeMm3": originals[index],
                                "approvedVolumeAdjustmentMm3": expected_mass-originals[index]})
        occ.remove([entity for entity, name in matched.items() if name == "air"], recursive=True)
        occ.synchronize()
        final_classify = classifier(gmsh, {(3, volumes[index]): region for index, region in region_of_index.items()}, folder/"source-after-graft.brep", original=True)
        if any(expected is not None and normalized(final_classify(point)) != expected for point, expected in seam_points + outside_seam_points + witness_points):
            raise ValueError("The fused source bodies do not preserve seam materials and positive gaps.")
        from local_junction_repair import native_validity
        final_brep = folder/"grafted-source-validity.brep"
        gmsh.write(str(final_brep))
        validity = native_validity(final_brep)
        if validity.get("status") != "passed":
            raise ValueError("The grafted source failed exact native BREP validation.")
        all_reports.append({"receiptSha256": selection["receiptSha256"], "brepSha256": candidate["brep"]["sha256"],
                            "boundsMm": bounds, "sourceBodyIndices": indices, "boundarySamples": len(seam_points),
                            "outsideBoundarySamples": len(outside_seam_points), "gapWitnesses": len(witness_points),
                            "sourceOnBoundarySamples": sum(expected is None for _, expected in seam_points + outside_seam_points),
                            "volumeAdjustments": adjustments, "nativeBrep": validity})
    if original_owned_source:
        from cad_two_solid_graft import OwnedPatchGraftError, outside_material_witnesses
        from local_junction_repair import native_validity
        from local_junction_identity import gmsh_signature
        folder = Path(job["out"]).parent
        from worker_progress import progress
        refinement = job.get("cadBoundaryRefinement") or {}
        stop_before_assembly_repair(job, all_reports, source_sha256, original_owned_source,
                                    region_of_index, folder, progress)
        if (refinement.get("partitionMethod") == "source-shells" and refinement.get("repairNativeSolids")
                and all(p.get("contract") == "two-solid-source-ownership" for p in all_reports)):
            from owned_assembly_repair import repair
            repaired_assembly = repair(gmsh, job, volumes, sources, all_reports, source_sha256, folder, progress)
        progress("owned-patch-graft", status="checking-full-source", patches=len(all_reports))
        final_brep = folder/"grafted-full-source-all-patches.brep"
        gmsh.write(str(final_brep))
        final_classify = classifier(gmsh, {(3, volumes[index]): name for index, name in region_of_index.items()}, folder/"all-owned-patches-classified-source.brep", original=True)
        failures = []
        for report in all_reports:
            for sample in report.get("verificationPoints", []):
                if sample["expectedRegions"] is None:
                    continue
                actual = final_classify(sample["pointMm"])
                if actual["boundary"] or actual["inside"] != sample["expectedRegions"]:
                    failures.append({**sample, "actual": actual})
        remote = outside_material_witnesses((job.get("cadBoundaryRefinement") or {}).get("partitionWitnesses", []),
                                            boxes, original_owned_source["classify"], final_classify)
        summary = {"contract": "two-solid-source-ownership", "sourceSha256": source_sha256, "patches": all_reports,
                   "diagnosticStage": "full-source", "diagnosticMode": diagnostic_mode(job),
                   "outsideMaterialWitnesses": remote,
                   "fullSourceBrep": {"path": str(final_brep), "sha256": _sha(final_brep), "units": "mm"},
                   "bodyBindings": [{"sourceIndex": index, "region": name, "vertexSignature": gmsh_signature(gmsh, (3, volumes[index]))} for index, name in region_of_index.items()],
                   "finalSeamFailureCount": len(failures), "finalSeamFailures": failures[:30],
                   "originalNativeBrep": native_validity(original_owned_source["file"]), "nativeBrep": native_validity(final_brep),
                   "engineeringAccepted": False}
        if repaired_assembly:
            summary["nativeSolidRepair"] = repaired_assembly
        summary["remainingOverlapCoverage"] = remaining_coverage(all_reports)
        open_components = summary["remainingOverlapCoverage"]["openPatchReceipts"]
        (folder/"owned-patches-full-source.json").write_text(json.dumps(summary, indent=2))
        if failures or remote["failed"] or open_components or summary["nativeBrep"].get("status") != "passed":
            raise OwnedPatchGraftError("All selected finite ownership patches were staged, but full-source CAD, seam, outside material or overlap coverage checks remain blocked before engineering meshing.", summary)
    return volumes, sources, all_reports, repaired_assembly
