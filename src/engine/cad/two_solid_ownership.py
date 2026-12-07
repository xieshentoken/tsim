"""Build a source-bound, finite two-solid ownership patch; never invent air.

CLI: python -I two_solid_ownership.py job.json. The existing three-region
junction contract is separate. A verified receipt covers only its stated box;
full-source graft and engineering mesh acceptance are still required.
"""
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import re
import sys
import traceback

sys.path[:0] = [os.environ.get("GMSH_PYTHON_DIR", ""), str(Path(__file__).resolve().parent), os.environ.get("THERMAL_OCP_PYTHON_DIR", "")]


def sha(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def build(job, directory):
    import gmsh
    import worker
    from local_junction_classification import classifier
    from local_junction_identity import gmsh_signature, native_signature
    from local_junction_repair import native_validity
    from local_junction_native import check
    from local_junction_cells import median_cells
    from OCP.BRep import BRep_Builder, BRep_Tool
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_SOLID, TopAbs_FACE, TopAbs_VERTEX
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS_Shape, TopoDS
    from OCP.gp import gp_Pnt
    from worker_progress import progress
    bounds, indices, names = job["boundsMm"], job["bodyIndices"], job["regionNames"]
    if (len(bounds) != 6 or any(not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) for v in bounds) or
            any(bounds[k] >= bounds[k+3] for k in range(3)) or len(indices) != 2 or len(set(indices)) != 2 or
            any(type(index) is not int or index < 0 for index in indices) or
            len(names) != 2 or len(set(names)) != 2 or any(not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) for name in names) or
            type(job["overlapOwnerBodyIndex"]) is not int or job["overlapOwnerBodyIndex"] not in indices):
        raise ValueError("Two distinct source bodies, regions, a chosen owner and finite ordered bounds are required.")
    if sha(job["file"]) != job["sourceSha256"]:
        raise ValueError("The original STEP changed before finite ownership construction.")
    origin = [(bounds[k]+bounds[k+3])/2 for k in range(3)]
    widths = [bounds[k+3]-bounds[k] for k in range(3)]
    result = {"schemaVersion": 1, "contract": "two-solid-source-ownership", "status": "blocked", "approximation": False,
              "engineeringAccepted": False, "source": {"sha256": job["sourceSha256"], "file": job["file"], "preserved": False},
              "scope": {"bodyIndices": indices, "regionNames": names, "boundsMm": bounds,
                        "overlapOwnerBodyIndex": job["overlapOwnerBodyIndex"]},
              "candidate": {"originMm": origin}, "geometryChecks": {}, "meshChecks": {}, "blockers": [],
              "remainingOutsideScope": "Not certified by this finite patch. Whole-source CAD, mixed intersections, positive gaps and final native mesh must be checked after grafting."}
    gmsh.initialize(readConfigFiles=False)
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.option.setNumber("General.NumThreads", 2)
    try:
        worker.CACHE["dir"] = job.get("cacheDir")
        volumes, _ = worker.load(job["file"], target_unit="MM")
        selected = dict(zip(indices, names))
        snapshot = directory/"source-mm.brep"
        source_classify = classifier(gmsh, {(3, tag): selected.get(i, f"unselectedBody{i}") for i, tag in enumerate(volumes)}, snapshot, original=True)
        source_brep_sha = sha(snapshot)
        root = TopoDS_Shape()
        if not BRepTools.Read_s(root, str(snapshot), BRep_Builder()):
            raise ValueError("Could not read the original source-bound native snapshot.")

        def each(shape, kind):
            explorer, rows = TopExp_Explorer(shape, kind), []
            while explorer.More():
                item = explorer.Current()
                if not any(item.IsSame(previous) for previous in rows):
                    rows.append(item)
                explorer.Next()
            return rows

        pool = each(root, TopAbs_SOLID)
        fingerprints = [native_signature(shape) for shape in pool]
        shapes = []
        for index in indices:
            fingerprint = gmsh_signature(gmsh, (3, volumes[index]))
            matches = [i for i, candidate in enumerate(fingerprints) if candidate == fingerprint]
            if len(matches) != 1:
                raise ValueError("A finite ownership source body has ambiguous native identity.")
            shapes.append(pool[matches[0]])
        proof_file = directory/"continuous-proof.json"
        from owned_patch_proof import certify_source_box, validate_proof
        ordered = []
        for tag in volumes:
            matches = [i for i, identity in enumerate(fingerprints) if identity == gmsh_signature(gmsh, (3, tag))]
            if len(matches) != 1:
                raise ValueError("The continuous source proof inventory lost its native body identity.")
            ordered.append(pool[matches[0]])
        proof = certify_source_box(shapes, ordered, job["sourceSha256"], source_brep_sha, indices, bounds, job["overlapOwnerBodyIndex"], progress, job.get("sourceProof"))
        proof_file.write_text(json.dumps(proof, indent=2))
        continuous = validate_proof(proof, job["sourceSha256"], source_brep_sha, indices, bounds)
        result["continuousProof"] = {"path": str(proof_file), "sha256": sha(proof_file), **continuous}
        result["source"]["brepSha256"] = source_brep_sha
        result["candidate"]["sourceSnapshotBodies"] = [{"bodyIndex": i, "region": name, "vertexSignature": native_signature(shape)} for i, name, shape in zip(indices, names, shapes)]

        from owned_patch_construction import construct
        from owned_box_volume import measure_fill
        progress("two-solid-ownership", status="clip-and-own")
        owner_index = indices.index(job["overlapOwnerBodyIndex"])
        clipped, model_scale, removed, construction = construct(shapes, bounds, owner_index, proof, continuous["overlapVolumeBoundsMm3"])
        result["geometryChecks"].update(nonOwnerConstruction=construction, idealContactRemovedFromNonOwnerMm3=removed)
        conditioned = construction["construction"] == "normalized-certified-source-graphs"
        raw = []
        for i, shape in enumerate(clipped):
            path = directory/f"clipped-{i}.brep"
            BRepTools.Write_s(shape, str(path))
            raw.append(path)
        gmsh.model.remove()
        gmsh.model.add("two-solid-ownership")
        entities = [gmsh.model.occ.importShapes(str(path), highestDimOnly=True) for path in raw]
        if not conditioned:
            for group in entities:
                gmsh.model.occ.translate(group, *[-v for v in origin])
        _, mappings = gmsh.model.occ.fragment(entities[0], entities[1])
        gmsh.model.occ.synchronize()
        kinds = {}
        for name, mapping in zip(names, mappings):
            for dimension, tag in mapping:
                if dimension == 3:
                    if tag in kinds:
                        raise ValueError("A local ownership fragment still belongs to both solids.")
                    kinds[tag] = name
        if set(kinds.values()) != set(names):
            raise ValueError("Both corrected source materials must remain present.")
        box_volume = math.prod(widths)
        brep = directory/"candidate-local.brep"
        from owned_patch_native import read, solids
        if not conditioned:
            gmsh.write(str(brep))
        else:
            from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
            from OCP.gp import gp_Trsf
            normalized = directory/"normalized-kernel.brep"
            gmsh.write(str(normalized))
            result["candidate"]["normalizedKernel"] = {"path": str(normalized), "sha256": sha(normalized)}
            to_physical = gp_Trsf()
            to_physical.SetScale(gp_Pnt(0,0,0), 1/model_scale)
            if not BRepTools.Write_s(BRepBuilderAPI_Transform(read(normalized), to_physical, True).Shape(), str(brep)):
                raise ValueError("Could not serialize the finite ownership BREP in physical millimetres.")

        fill = measure_fill(solids(read(brep)), box_volume, len(kinds))
        result["geometryChecks"]["finiteBoxVolume"] = fill
        if not fill["passed"]:
            raise ValueError("The serialized ownership fragments do not fill the certified box "
                             f"within {fill['toleranceMm3']:.6g} mm3 (difference {fill['differenceMm3']:.6g} mm3).")
        exterior, orphan = [], []
        for _, surface in gmsh.model.getEntities(2):
            up = [v for v in gmsh.model.getAdjacencies(2, surface)[0] if v in kinds]
            if len(up) == 2:
                continue
            exterior.append(surface)
            on_box = False
            if gmsh.model.getType(2, surface) == "Plane":
                low, high = gmsh.model.getParametrizationBounds(2, surface)
                uv = [(a+b)/2 for a, b in zip(low, high)]
                point, normal = gmsh.model.getValue(2, surface, uv), gmsh.model.getNormal(surface, uv)
                axis = max(range(3), key=lambda k: abs(normal[k]))
                on_box = abs(abs(normal[axis])-1) < 1e-9 and abs(abs(point[axis])-widths[axis]*model_scale/2) < 1e-6
            if len(up) != 1 or not on_box:
                orphan.append(surface)
        if orphan:
            raise ValueError("An unshared material interface remains inside the finite ownership box.")
        for name in names:
            gmsh.model.addPhysicalGroup(3, [tag for tag, region in kinds.items() if region == name], name=name)
        gmsh.model.addPhysicalGroup(2, exterior, name="patchExterior")
        result["candidate"]["brep"] = {"path": str(brep), "sha256": sha(brep), "units": "mm"}
        result["geometryChecks"]["nativeBrep"] = native_validity(brep)
        if result["geometryChecks"]["nativeBrep"].get("status") != "passed":
            raise ValueError("The finite ownership patch failed exact native BREP validation.")
        region_map = directory/"region-map.json"
        region_map.write_text(json.dumps({"units": "mm", "originMm": origin, "volumes": [
            {"region": region, "volumeMm3": gmsh.model.occ.getMass(3, tag)/model_scale**3, "centerMm": [v/model_scale for v in gmsh.model.occ.getCenterOfMass(3, tag)]}
            for tag, region in kinds.items()]}, indent=2))
        result["candidate"]["regionMap"] = {"path": str(region_map), "sha256": sha(region_map)}
        actual = classifier(gmsh, {(3, tag): name for tag, name in kinds.items()}, directory/"classified-patch.brep", original=True)
        owner = names[owner_index]
        points = [[bounds[k]+widths[k]*(.07+.86*(i, j, l)[k]/8) for k in range(3)] for i, j, l in itertools.product(range(9), repeat=3)]
        epsilon = min(widths)*1e-5
        seams = []
        for axis, side in itertools.product(range(3), (0, 1)):
            free = [k for k in range(3) if k != axis]
            for a, b in itertools.product((.07, .29, .5, .71, .93), repeat=2):
                point = list(origin)
                point[axis] = bounds[axis+3*side] + (epsilon if side == 0 else -epsilon)
                for k, fraction in zip(free, (a, b)):
                    point[k] = bounds[k]+fraction*widths[k]
                seams.append(point)
        failures, excluded_boundary = [], []
        for point in points+seams:
            source_state = source_classify(point)
            candidate_state = actual([(point[k]-origin[k])*model_scale for k in range(3)])
            if source_state["boundary"]:
                excluded_boundary.append({"pointMm": point, "source": source_state, "candidate": candidate_state})
                continue
            wanted = [owner] if set(source_state["inside"]) == set(names) else source_state["inside"]
            if source_state["boundary"] or candidate_state["boundary"] or candidate_state["inside"] != wanted or len(wanted) != 1:
                failures.append({"pointMm": point, "source": source_state, "candidate": candidate_state, "expected": wanted})
        result["geometryChecks"]["materialSamples"] = {"volumePoints": len(points), "seamPoints": len(seams), "failures": failures[:20], "failedCount": len(failures),
            "sourceBoundaryPointsExcludedFromVolumeComparison": len(excluded_boundary), "sourceBoundaryExamples": excluded_boundary[:20]}
        if len(points)+len(seams)-len(excluded_boundary) < 600:
            raise ValueError("Too few unambiguous source volume/seam points cover the finite ownership scope.")
        if failures:
            raise ValueError("The finite patch does not preserve original-CAD owner and seam materials.")
        gap_rows = []
        for witness in job.get("positiveGapWitnesses", []):
            point = witness["pointMm"]
            state = source_classify(point)
            outside = any(point[k] <= bounds[k] or point[k] >= bounds[k+3] for k in range(3))
            passed = outside and witness.get("expectedRegion") == "air" and not state["inside"] and not state["boundary"]
            gap_rows.append({**witness, "source": state, "sourceMatches": passed, "requiresWholeSourceGraftRecheck": True})
        result["geometryChecks"]["positiveGapWitnesses"] = gap_rows
        if not gap_rows or any(not row["sourceMatches"] for row in gap_rows):
            raise ValueError("Source-bound positive air-gap witnesses outside the patch are required.")
        progress("two-solid-ownership", status="mesh")
        size = job["meshSizeMm"]
        if not isinstance(size, (int, float)) or isinstance(size, bool) or not math.isfinite(size) or size <= 0:
            raise ValueError("The local ownership cell size must be positive and finite.")
        size *= model_scale
        for key, value in {"Mesh.MeshSizeMax": size, "Mesh.MeshSizeMin": size/2,
                           "Mesh.MeshSizeFromCurvature": 0, "Mesh.MeshSizeFromPoints": 0, "Mesh.MeshSizeExtendFromBoundary": 0}.items():
            gmsh.option.setNumber(key, value)
        gmsh.model.mesh.generate(3)
        gmsh.model.mesh.optimize("Netgen")
        from local_junction_repair import preview
        result["candidate"]["preview"] = preview(gmsh, kinds, origin, directory/"candidate-preview.json", model_scale=model_scale)
        count = sum(len(tags) for _, tags in zip(*gmsh.model.mesh.getElements(3)[:2]))
        if count*4 > job.get("maxCells", 500000):
            raise ValueError("The finite ownership mesh exceeds its explicit cell budget.")
        gmsh.option.setNumber("Mesh.MshFileVersion", 2.2)
        gmsh.option.setNumber("Mesh.ScalingFactor", .001/model_scale)
        tetra = directory/"tetra-si.msh"
        gmsh.write(str(tetra))
        mesh = directory/"mesh-si.msh"
        result["meshChecks"]["cellConstruction"] = median_cells(tetra, mesh)
        result["candidate"]["mesh"] = {"path": str(mesh), "sha256": sha(mesh), "units": "m"}
        result["meshChecks"]["native"] = check(directory, names)
        if result["meshChecks"]["native"].get("status") != "passed":
            raise ValueError(result["meshChecks"]["native"].get("reason")
                             or "The finite ownership mesh failed combined or per-material strict native checks.")
        result["candidate"]["combinedStrictLog"] = {"path": str(directory/"log.combined"), "sha256": sha(directory/"log.combined")}
        progress("two-solid-ownership", status="native-material-ownership")
        from ownership_native_audit import audit
        result["meshChecks"]["materialOwnership"] = audit(directory, result)
        for key, name in (("nativeSamples", "native-material-samples.ndjson"), ("nativeSampleMetadata", "native-material-samples.json")):
            result["candidate"][key] = {"path": str(directory/name), "sha256": sha(directory/name)}
        if not result["meshChecks"]["materialOwnership"]["passed"]:
            raise ValueError("The final native ownership patch has mismatched or unresolved source material points.")
        if sha(job["file"]) != job["sourceSha256"]:
            raise ValueError("The original STEP changed during finite ownership construction.")
        result["source"]["preserved"] = True
        result["status"] = "verified"
    except Exception as error:
        result["blockers"].append(str(error))
        diagnostic = getattr(error, "geometry_details", {}).get("nativeSourceEnclosure")
        if diagnostic:
            failed_proof = directory/"blocked-continuous-proof.json"
            failed_proof.write_text(json.dumps(diagnostic, indent=2))
            result["geometryChecks"]["continuousSourceDiagnostic"] = {"status":"blocked", "path":str(failed_proof), "sha256":sha(failed_proof)}
        result["failureTrace"] = traceback.format_exc()
        result["source"]["preserved"] = sha(job["file"]) == job["sourceSha256"]
    finally:
        gmsh.finalize()
    path = directory/"ownership-result.json"
    path.write_text(json.dumps(result, indent=2))
    return result


if __name__ == "__main__":
    job = json.loads(Path(sys.argv[1]).read_text())
    output = Path(job["candidateDir"])
    if not output.is_absolute():
        raise ValueError("Finite ownership candidates require a new absolute output directory.")
    output.mkdir(parents=False, exist_ok=False)
    from geometry_memory import watch_memory
    with watch_memory(6*1024**3, operation="two-solid-ownership"):
        answer = build(job, output)
    print(json.dumps({"status": answer["status"], "receiptFile": str(output/"ownership-result.json"), "blockers": answer["blockers"]}))
