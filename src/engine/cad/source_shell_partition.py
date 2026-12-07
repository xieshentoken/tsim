"""Construct a source-bound shared-shell partition once, without a second Boolean.

The ordinary general fragment operation re-intersects every trimmed source face.
This route keeps the original supports and uses OCCT's coincident-face history.
It is opt-in: volumes, native validity, lineage and later mesh/material checks
remain mandatory. All geometry and reported quantities here use millimetres.
"""
from dataclasses import replace
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import time

from local_junction_identity import gmsh_signature, native_signature


class SourceShellPartitionError(ValueError):
    def __init__(self, message, report):
        super().__init__(message)
        self.geometry_details = {"sourceShellPartition": report}


def enclosure_volume_balance(lo, hi, fragment_masses, relative_tolerance):
    """Compare the sum of distinct solid fragments with the original plain box."""
    sides = [b-a for a, b in zip(lo, hi, strict=True)]
    if len(sides) != 3 or any(not math.isfinite(side) or side <= 0 for side in sides):
        raise ValueError("Partition volume comparison requires three positive enclosure dimensions.")
    box_volume = math.prod(sides)
    total = math.fsum(fragment_masses)
    difference = total - box_volume
    return {"enclosureVolumeMm3": box_volume, "fragmentVolumeMm3": total,
            "differenceMm3": difference, "relativeError": difference / box_volume,
            "passed": abs(difference) <= box_volume * relative_tolerance}


def build(gmsh, job, sources, solids, progress, *, witness_source=None, repaired_assembly=None):
    runtime = os.environ.get("THERMAL_OCP_PYTHON_DIR")
    if not runtime:
        raise ValueError("Source-shell partition requires the application's verified native CAD runtime.")
    sys.path.insert(0, runtime)
    from OCP.BRep import BRep_Builder
    from OCP.BRepTools import BRepTools
    from OCP.BRepGProp import BRepGProp
    from OCP.BOPAlgo import BOPAlgo_Builder, BOPAlgo_GlueEnum
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.GProp import GProp_GProps
    from OCP.OSD import OSD_ThreadPool
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS_Shape
    from OCP.gp import gp_Pnt

    if not job.get("enclosure") or job.get("channels") or job.get("ports") or job.get("surfacePatches"):
        raise ValueError("Source-shell partition currently requires a plain enclosure without channel, port or surface-patch imprint tools.")
    folder = Path(job["out"]).parent / "source-shell-partition"
    folder.mkdir()
    snapshot = folder / "source-mm.brep"
    gmsh.model.occ.synchronize()
    original_signatures = [gmsh_signature(gmsh, entity) for entity in solids]
    gmsh.write(str(snapshot))

    def entities(shape):
        explorer = TopExp_Explorer(shape, TopAbs_SOLID)
        result = []
        while explorer.More():
            entity = explorer.Current()
            if not any(entity.IsSame(other) for other in result):
                result.append(entity)
            explorer.Next()
        return result

    root = TopoDS_Shape()
    if not BRepTools.Read_s(root, str(snapshot), BRep_Builder()):
        raise ValueError("Could not read the source-bound native partition snapshot.")
    original = entities(root)
    signatures = [native_signature(shape) for shape in original]
    source_shapes = []
    used = set()
    for signature in original_signatures:
        matches = [i for i, candidate in enumerate(signatures) if signature and signature == candidate and i not in used]
        if len(matches) != 1:
            raise ValueError("Source-shell partition cannot uniquely bind a native source body to its inspected identity.")
        used.add(matches[0])
        source_shapes.append(original[matches[0]])
    if len(used) != len(original):
        raise ValueError("Source-shell partition snapshot contains an unselected native body.")

    def mass(shape):
        properties = GProp_GProps()
        BRepGProp.VolumeProperties_s(shape, properties, 1e-8, True, False)
        value = properties.Mass()
        if not math.isfinite(value) or value <= 0:
            raise ValueError("Source-shell partition has a non-positive adaptive native volume.")
        return value

    original_material_shapes = source_shapes
    native_solid_repair = repaired_assembly
    if job["cadBoundaryRefinement"].get("repairNativeSolids") and native_solid_repair is None:
        from source_solid_repair import prepare
        local = job["cadBoundaryRefinement"]
        source_shapes, native_solid_repair = prepare(
            Path(job["file"]), local["sourceSha256"], source_shapes, sources, folder/"native-repair",
            local["acceptance"]["volumeRelativeTolerance"], progress, use_xde=not (job.get("junctionGrafts") or job.get("pairedReplacement")),
            protections=[p for p in local.get("sourceFaceProtections", ())
                         if not job.get("pairedReplacement") or p['region'] not in
                         json.loads(Path(job['pairedReplacement']['receiptFile']).read_text())['scope']['regionNames']])

    lo, hi = (job["enclosure"][side] for side in ("min", "max"))
    enclosure = BRepPrimAPI_MakeBox(gp_Pnt(*lo), gp_Pnt(*hi)).Shape()
    operation = BOPAlgo_Builder()
    operation.SetNonDestructive(True)
    operation.SetRunParallel(True)
    OSD_ThreadPool.DefaultPool_s(3)
    operation.SetUseOBB(True)
    operation.SetToFillHistory(True)
    operation.SetGlue(BOPAlgo_GlueEnum.BOPAlgo_GlueShift)
    for shape in [enclosure, *source_shapes]:
        operation.AddArgument(shape)
    started = time.monotonic()
    progress("source-shell-partition", status="building", sources=len(sources))
    operation.Perform()
    if operation.HasErrors():
        raise ValueError("Native source-shell construction failed; the source has not been changed.")
    result = operation.Shape()
    fragments = entities(result)
    progress("source-shell-partition", status="measuring", fragments=len(fragments))
    fragment_masses = [mass(shape) for shape in fragments]
    rows = []
    mapped = []
    for source, shape in zip(sources, source_shapes):
        history = list(operation.Modified(shape)) or [shape]
        indices = sorted({i for item in history for part in entities(item)
                          for i, fragment in enumerate(fragments) if part.IsSame(fragment)})
        if not indices:
            raise ValueError(f"Native source-shell construction lost {source.name!r}.")
        before = mass(shape)
        after = math.fsum(fragment_masses[i] for i in indices)
        mapped.append(indices)
        rows.append({"sourceIndex": source.index, "region": source.region,
                     "sourceVolumeMm3": before, "partitionVolumeMm3": after,
                     "relativeVolumeError": after / before - 1, "fragmentIndices": indices})
    report = {"schemaVersion": 1, "method": "native-shared-source-shells",
              "sourceSha256": job["cadBoundaryRefinement"]["sourceSha256"],
              "volumeMeasurement": "occt-adaptive-surface-integration-eps-1e-8",
              "relativeVolumeTolerance": 1e-5, "bodyCount": len(rows), "fragmentCount": len(fragments),
              "nativeWarnings": bool(operation.HasWarnings()), "bodies": rows,
              "engineeringAccepted": False,
              "materialExclusivity": {"status": "unverified", "coverage": "Lineage and scalar volumes do not exclude mixed solid intersections; explicit witnesses and complete final native mesh material checks are required."},
              "elapsedSeconds": time.monotonic() - started,
              "limitations": ["CAD source equivalence is checked by lineage and per-body volume; final native centroid and near-face classification remains required."]}
    if native_solid_repair:
        report["nativeSolidRepair"] = native_solid_repair
    evidence = folder / "partition.json"
    report["enclosureVolumeBalance"] = enclosure_volume_balance(
        lo, hi, fragment_masses, report["relativeVolumeTolerance"])
    if not report["enclosureVolumeBalance"]["passed"] and report["enclosureVolumeBalance"]["differenceMm3"] > 0:
        from source_shell_cover import reconcile
        progress("source-shell-partition", status="checking-redundant-fluid", fragments=len(fragments))
        cover, reason = reconcile(fragments, mapped, lo, hi, report["relativeVolumeTolerance"])
        audit = {"status": "unresolved", "originalFragmentCount": len(fragments),
                 "originalVolumeBalance": report["enclosureVolumeBalance"]}
        report["fluidCoverRepair"] = audit
        if cover is None:
            audit["reason"] = reason
        else:
            compound, retained, proof = cover
            original_indices = proof["retainedFragmentIndices0"]
            changed = set(proof["reconstructedFluidIndices0"])
            new_masses = [mass(shape) if i in changed else fragment_masses[i]
                          for i, shape in zip(original_indices, retained, strict=True)]
            balance = enclosure_volume_balance(lo, hi, new_masses, report["relativeVolumeTolerance"])
            audit.update(proof, candidateVolumeBalance=balance)
            if balance["passed"]:
                raw_file = folder / "partition-before-fluid-repair-mm.brep"
                if not BRepTools.Write_s(result, str(raw_file)):
                    raise ValueError("Could not save the original partition before fluid repair.")
                with raw_file.open("rb") as stream:
                    audit["originalBrepSha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
                audit.update(status="reconciled", originalBrepFile=str(raw_file))
                remap = {i: j for j,i in enumerate(original_indices)}
                mapped = [[remap[i] for i in indices] for indices in mapped]
                for row, indices in zip(rows, mapped, strict=True):
                    row["fragmentIndices"] = indices
                result, fragments, fragment_masses = compound, retained, new_masses
                report.update(fragmentCount=len(fragments), enclosureVolumeBalance=balance)
            else:
                audit["reason"] = "The material cover still fails enclosure volume conservation."
    report["evidenceFile"] = str(evidence)
    target = folder / "partition-mm.brep"
    if not BRepTools.Write_s(result, str(target)):
        raise ValueError("Could not save the native shared-shell partition.")
    with target.open("rb") as geometry:
        report["brepSha256"] = hashlib.file_digest(geometry, "sha256").hexdigest()
    witnesses = job["cadBoundaryRefinement"].get("partitionWitnesses", [])
    if witnesses:
        from source_shell_witnesses import verify
        progress("source-shell-partition", status="material-witnesses", count=len(witnesses))
        fragment_regions = [[source.region for source, indices in zip(sources, mapped) if i in indices]
                            or [job["fluidRegion"]] for i in range(len(fragments))]
        original_witness_shapes, original_witness_regions = original_material_shapes, [source.region for source in sources]
        if witness_source:
            untouched = TopoDS_Shape()
            if not BRepTools.Read_s(untouched, witness_source["file"], BRep_Builder()):
                raise ValueError("Could not read the original pre-graft material witness snapshot.")
            original_witness_shapes, original_witness_regions = [], []
            pool = entities(untouched)
            identities = [native_signature(shape) for shape in pool]
            claimed = set()
            for body in witness_source["bodies"]:
                matches = [i for i, identity in enumerate(identities) if identity == body["signature"] and i not in claimed]
                if len(matches) != 1:
                    raise ValueError("The original pre-graft material witness body identity is ambiguous.")
                claimed.add(matches[0])
                original_witness_shapes.append(pool[matches[0]])
                original_witness_regions.append(body["region"])
            with Path(witness_source["file"]).open("rb") as stream:
                report["preGraftWitnessSourceSha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
        report["materialWitnesses"] = verify(original_witness_shapes, original_witness_regions,
                                             fragments, fragment_regions, witnesses)
    # Evaluate independent gates together so a failed material witness does
    # not conceal an invalid solid on the other side of the assembly.
    report["status"] = "checking"
    evidence.write_text(json.dumps(report, indent=2))
    progress("source-shell-partition", status="native-validity", fragments=len(fragments))
    from source_shell_identity import readback_validity
    report["nativeValidity"] = readback_validity(target, len(fragments))
    failures = []
    if witnesses and not report["materialWitnesses"]["passed"]:
        failures.append("fails an explicit original-CAD material witness")
    if any(abs(row["relativeVolumeError"]) > report["relativeVolumeTolerance"] for row in rows):
        failures.append("changed a source volume beyond 1e-5")
    if not report["enclosureVolumeBalance"]["passed"]:
        failures.append("does not conserve the total enclosed volume")
    if report["nativeValidity"].get("status") != "passed":
        failures.append("failed exact native geometry validation")
    if failures:
        report.update(status="blocked", failures=failures)
        evidence.write_text(json.dumps(report, indent=2))
        raise SourceShellPartitionError(f"Source-shell partition {', '.join(failures)}; evidence: {evidence}", report)
    # Read exactly that native result. Re-fragmenting it would repeat the
    # periodic/BSpline trim intersection that this route avoids.
    gmsh.model.remove()
    gmsh.model.add("source-shell-partition")
    progress("source-shell-partition", status="binding-native-fragments", fragments=len(fragments))
    gmsh.model.occ.importShapes(str(target))
    gmsh.model.occ.synchronize()
    tags = [tag for _, tag in gmsh.model.getEntities(3)]
    imported = [gmsh_signature(gmsh, (3, tag)) for tag in tags]
    native = [native_signature(fragment) for fragment in fragments]
    # Recursive model boundaries omit INTERNAL vertices introduced at touching
    # trims. Re-export only those unmatched solids and compare their complete
    # native vertex inventory, rather than accepting a reduced fingerprint.
    unknown = [tag for tag, signature in zip(tags, imported) if signature not in native]
    if unknown:
        from source_shell_identity import serialized_signatures
        serialized, proofs = serialized_signatures(gmsh, unknown, folder)
        imported = [serialized.get(tag, signature) for tag, signature in zip(tags, imported)]
        report["importIdentitySnapshots"] = proofs
    reconciled = []
    used.clear()
    for signature in native:
        matches = [i for i, candidate in enumerate(imported) if signature and signature == candidate and i not in used]
        if len(matches) != 1:
            raise ValueError("Imported source-shell fragment identity is ambiguous; refusing the partition.")
        used.add(matches[0])
        reconciled.append(tags[matches[0]])
    if len(used) != len(tags):
        raise ValueError("An imported source-shell fragment has no native lineage.")
    masses = dict(zip(reconciled, fragment_masses))
    source_rows = [replace(source, volume=row["sourceVolumeMm3"]) for source, row in zip(sources, rows)]
    from mesh_interfaces import VolumeSource
    source_rows.insert(0, VolumeSource("fluid enclosure", job["fluidRegion"], mass(enclosure), enclosure=True))
    mapping = [[(3, tag) for tag in reconciled]] + [[(3, reconciled[i]) for i in row] for row in mapped]
    report["bodies"] = [{**row, "fragmentTags": [reconciled[i] for i in row["fragmentIndices"]]} for row in rows]
    report["status"] = "partitioned"
    evidence.write_text(json.dumps(report, indent=2))
    progress("source-shell-partition", status="partitioned", fragments=len(fragments), evidence=str(evidence))
    return source_rows, mapping, masses, report
