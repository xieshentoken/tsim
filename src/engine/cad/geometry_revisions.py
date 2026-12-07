"""A bounded axis-plane split, committed only to new STEP and provenance files."""
import json
import os
import tempfile
from datetime import datetime, timezone
from geometry_diagnostics import plane_axis, plane_surface, selected_indices, source_info


def split(job, gmsh, load, extent_bounds, length_unit):
    source = source_info(job["file"], length_unit)
    if source["lengthUnit"] == "unknown":
        raise ValueError("STEP length units are unknown; establish the source units before previewing a revision.")
    if source["sha256"] != job.get("sourceSha256", source["sha256"]):
        raise ValueError("Source STEP changed since preview; preview this split again.")
    axis = plane_axis(job)
    # Keep the revision in STEP writer's native mm units. Scaling a small OCC
    # model after a boolean can approximate analytic faces during export.
    volumes, names = load(job["file"], "MM")
    indices = selected_indices(job, len(volumes))
    if "bodyIndices" not in job and len(volumes) > 32:
        raise ValueError("Select at most 32 body indices explicitly for a large assembly split.")
    before = {"bodies": len(volumes), "volumeMm3": sum(gmsh.model.occ.getMass(3, t) for t in volumes)}
    pieces, changed = [], []
    for i in indices:
        tag = volumes[i]
        lo, hi = extent_bounds(tag)
        pos = job["positionMm"]
        tolerance = max(1e-9, (hi[axis] - lo[axis]) * 1e-8)
        if not lo[axis] + tolerance < pos < hi[axis] - tolerance:
            continue
        sheet = plane_surface(gmsh, axis, pos, lo, hi)
        _, mapping = gmsh.model.occ.fragment([(3, tag)], [(2, sheet)], removeObject=True, removeTool=True)
        gmsh.model.occ.synchronize()
        parts = [t for d, t in mapping[0] if d == 3]
        if len(parts) < 2:
            continue
        changed.append(i)
        for t in parts:
            part_lo, part_hi = extent_bounds(t)
            pieces.append({"sourceBodyIndex": i, "volumeMm3": gmsh.model.occ.getMass(3, t),
                           "minMm": part_lo, "maxMm": part_hi})
        if len(pieces) > 128:
            raise ValueError("Split would produce more than 128 piece records; select fewer bodies.")
    after_volumes = gmsh.model.getEntities(3)
    after = {"bodies": len(after_volumes), "volumeMm3": sum(gmsh.model.occ.getMass(3, t) for _, t in after_volumes)}
    relative = abs(after["volumeMm3"] - before["volumeMm3"]) / before["volumeMm3"]
    if not changed or after["bodies"] <= before["bodies"]:
        raise ValueError("This plane does not split any selected solid into additional bodies; choose an interior plane.")
    if relative > 1e-7:
        raise ValueError(f"Split changed total solid volume by {relative:.3g}; revision rejected.")
    result = {"schemaVersion": 1, "source": source,
              "operation": {"kind": "axisPlaneSplit", "axis": job["axis"], "positionMm": job["positionMm"], "coordinateUnit": "mm", "bodyIndices": indices},
              "before": before, "after": after, "volumeRelativeDifference": relative,
              "changedBodyIndices": changed, "pieces": pieces,
              "requiresRemapping": ["materials", "boundaries", "interfaces", "heatSources"],
              "limitations": ["Volume conservation and STEP re-import do not prove mesh quality or physical equivalence.",
                              "Source body indices and piece bounds are evidence, not stable IDs in the revised STEP.",
                              "Review materials, boundaries, heat sources and newly created interfaces before applying the revised geometry to a spec."]}
    if job.get("mode") != "apply":
        if source_info(job["file"], length_unit)["sha256"] != source["sha256"]:
            raise ValueError("Source STEP changed during split preview; discard this preview and retry.")
        return result
    return write_revision(job, result, after_volumes, gmsh, length_unit)


def write_revision(job, result, volumes, gmsh, length_unit):
    output = job["outputFile"]
    metadata = output + ".revision.json"
    if not os.path.isabs(output) or not output.lower().endswith((".step", ".stp")) or os.path.realpath(output) == os.path.realpath(job["file"]):
        raise ValueError("A revision must use a different absolute STEP output path.")
    if os.path.lexists(output) or os.path.lexists(metadata):
        raise ValueError("Refusing to overwrite an existing STEP or revision metadata file.")
    directory = os.path.dirname(output)
    # Temporary siblings allow atomic no-clobber links on the same filesystem.
    fd, temporary = tempfile.mkstemp(prefix=".split-", suffix=".step", dir=directory)
    os.close(fd)
    meta_temp = temporary + ".json"
    linked = False
    try:
        # The revision model is in mm, matching OCC STEP export's coordinate unit.
        gmsh.model.occ.synchronize()
        gmsh.option.setString("Geometry.OCCTargetUnit", "MM")
        gmsh.write(temporary)
        # Re-import the actual artifact, validating its units, bodies and volume.
        gmsh.model.add("revision-verification")
        gmsh.option.setString("Geometry.OCCTargetUnit", "M")
        gmsh.model.occ.importShapes(temporary)
        gmsh.model.occ.synchronize()
        verified = gmsh.model.getEntities(3)
        volume = sum(gmsh.model.occ.getMass(3, t) for _, t in verified) * 1e9
        if len(verified) != result["after"]["bodies"] or abs(volume - result["after"]["volumeMm3"]) > result["after"]["volumeMm3"] * 1e-7:
            raise ValueError(f"Exported STEP failed re-import validation: {len(verified)} bodies / {volume:.9g} mm³; expected {result['after']['bodies']} / {result['after']['volumeMm3']:.9g} mm³.")
        if source_info(job["file"], length_unit)["sha256"] != result["source"]["sha256"]:
            raise ValueError("Source STEP changed during split; revision discarded.")
        out_source = source_info(temporary, length_unit)
        if out_source["lengthUnit"] != "mm":
            raise ValueError("Exported STEP length unit is not explicitly mm; revision discarded.")
        applied = {**result, "previewId": job["previewId"], "previewedAt": job["previewedAt"],
                   "outputFile": output, "metadataFile": metadata, "outputSha256": out_source["sha256"],
                   "appliedAt": datetime.now(timezone.utc).isoformat()}
        with open(meta_temp, "x") as target:
            json.dump({**applied, "sourceFile": os.path.relpath(job["file"], directory),
                       "outputFile": os.path.basename(output), "metadataFile": os.path.basename(metadata),
                       "pathBase": "revision metadata directory", "outputUnits": "mm", "specApplied": False}, target, indent=2)
        os.link(temporary, output)
        linked = True
        os.link(meta_temp, metadata)
        return applied
    except BaseException:
        if linked and os.path.exists(output) and os.path.samefile(temporary, output):
            os.unlink(output)
        raise
    finally:
        for path in (temporary, meta_temp):
            if os.path.exists(path):
                os.unlink(path)
