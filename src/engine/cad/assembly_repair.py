"""Bounded local trim and STEP readback for an explicitly selected XDE instance."""
import io
import math
import os
import uuid

from OCP.BOPAlgo import BOPAlgo_BOP, BOPAlgo_COMMON, BOPAlgo_CUT
from OCP.BRep import BRep_Tool
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.collections import List_TopoDS_Shape
from OCP.gp import gp_Pnt
from OCP.TopAbs import TopAbs_COMPOUND, TopAbs_EDGE, TopAbs_FACE, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopoDS import TopoDS, TopoDS_Iterator

from assembly_step import (
    AREA_MM2, LENGTH_MM, VOLUME_MM3, bounds, gmsh_inventory, inventory, mass_properties, metrics, near,
    overlaps_bounds, read_step, reconcile, replace_instance, same_faces, same_metrics, subshapes, surface_area,
    vectors_near, write_step,
)
from cad_validity import CadValidityError, analyzer, diagnose_loaded, selected_occurrences
from geometry_diagnostics import source_info
from worker_progress import progress


class LocalBooleanError(ValueError):
    def __init__(self, message, operation):
        super().__init__(message)
        self.operation = operation


class LocalBooleans:
    """No assembly-wide Boolean; bound work even with many adjacent surfaces."""
    def __init__(self, limit=1024):
        self.count = 0
        self.limit = limit
        self.warnings = set()

    def __call__(self, kind, first, second, phase, *, with_history=False):
        self.count += 1
        if self.count > self.limit:
            raise ValueError(f"The selected repair needs more than {self.limit} local Boolean checks.")
        op = BOPAlgo_BOP()
        for setter, arg in ((op.SetArguments, first), (op.SetTools, second)):
            shapes = List_TopoDS_Shape()
            shapes.Append(arg)
            setter(shapes)
        op.SetOperation(kind)
        op.SetNonDestructive(True)
        op.SetRunParallel(False)
        op.SetFuzzyValue(0.0)
        op.SetCheckInverted(True)
        if with_history:
            op.SetToFillHistory(True)
        op.Perform()
        errors, warnings = io.BytesIO(), io.BytesIO()
        if op.HasErrors():
            op.DumpErrors(errors)
        if op.HasWarnings():
            op.DumpWarnings(warnings)
        alerts = set(warnings.getvalue().decode(errors="replace").split())
        # A face builder can omit redundant co-planar edges; all accepted output
        # still has to pass exact validity and independent physical checks.
        if op.HasErrors() or alerts - {"BOPAlgo_AlertFaceBuilderUnusedEdges"} or op.Shape().IsNull():
            reason = (errors.getvalue() + warnings.getvalue()).decode(errors="replace")[:300]
            raise LocalBooleanError(f"{phase}: OCCT could not establish a clean Boolean result ({reason}).", op)
        self.warnings.update(alerts)
        return op if with_history else op.Shape()


def solid_mass(shape, phase):
    volumes = [mass_properties(s)[0] for s in subshapes(shape, TopAbs_SOLID)]
    if any(not math.isfinite(v) or v <= 0 for v in volumes):
        raise ValueError(f"{phase}: Boolean returned a non-positive or non-finite signed volume.")
    return math.fsum(volumes)


def valid(shape):
    standard = BRepCheck_Analyzer(shape, True, False, False).IsValid()
    return standard, BRepCheck_Analyzer(shape, True, False, True).IsValid()


def tolerance_limit(shape):
    result = []
    for kind, cast in ((TopAbs_EDGE, TopoDS.Edge), (TopAbs_VERTEX, TopoDS.Vertex), (TopAbs_FACE, TopoDS.Face)):
        result.append(max((BRep_Tool.Tolerance_s(cast(s)) for s in subshapes(shape, kind)), default=0.0))
    return result


def contact_faces(first, second, boolean):
    left = [(face, bounds(face)) for face in subshapes(first, TopAbs_FACE)]
    right = [(face, bounds(face)) for face in subshapes(second, TopAbs_FACE)]
    result = []
    for a, ab in left:
        for b, bb in right:
            if overlaps_bounds(ab, bb):
                patch = boolean(BOPAlgo_COMMON, a, b, "Contact patch")
                result.extend(subshapes(patch, TopAbs_FACE))
    return result


def measure_contact(faces):
    result = math.fsum(surface_area(face) for face in faces)
    if not math.isfinite(result) or result < 0:
        raise ValueError("Could not verify the physical contact area.")
    return result


def outside_faces(faces, box, boolean):
    return [patch for face in faces
            for patch in subshapes(boolean(BOPAlgo_CUT, face, box, "Protected contact"), TopAbs_FACE)]


def empty_compound(shape):
    # Only the canonical, non-null compound with no children proves the empty set.
    # Zero mass alone cannot establish emptiness (faces/shells may still be present).
    return not shape.IsNull() and shape.ShapeType() == TopAbs_COMPOUND and not TopoDS_Iterator(shape).More()


def occupancy_difference(first, second, boolean):
    # OCCT rejects empty operands with AlertEmptyShape. Apply exact set identities
    # only after topological emptiness is independently established; all nonempty
    # operands retain the strict native Boolean and alert checks.
    if first.IsNull() or second.IsNull():
        raise ValueError("Null geometry cannot prove protected material occupancy.")
    if empty_compound(first) or empty_compound(second):
        return first  # empty \ B = empty; A \ empty = A.
    return boolean(BOPAlgo_CUT, first, second, "Protected material occupancy")


def verify_ownership(before, after, owner, box, boolean, expected_removed):
    residual = boolean(BOPAlgo_COMMON, after, owner, "Residual overlap")
    if solid_mass(residual, "Residual overlap") != 0:
        raise ValueError("The selected instances still have a volumetric overlap.")
    gained = boolean(BOPAlgo_CUT, after, before, "Added material check")
    if solid_mass(gained, "Added material check") != 0:
        raise ValueError("The repaired instance added material instead of only trimming it.")
    removed = boolean(BOPAlgo_CUT, before, after, "Removed material check")
    measured = solid_mass(removed, "Removed material check")
    if not near(measured, expected_removed, VOLUME_MM3):
        raise ValueError("The removed material does not match the requested local overlap.")
    if not all(bounds(removed)[i] >= bounds(box)[i] - LENGTH_MM and
               bounds(removed)[i + 3] <= bounds(box)[i + 3] + LENGTH_MM for i in range(3)):
        raise ValueError("The removed material extends outside the supplied repair bounds.")
    outer_before = boolean(BOPAlgo_CUT, before, box, "Source geometry outside bounds")
    outer_after = boolean(BOPAlgo_CUT, after, box, "Candidate geometry outside bounds")
    if not near(surface_area(outer_before), surface_area(outer_after), AREA_MM2, 2e-10):
        raise ValueError("The edited solid's surface area changed outside the supplied repair bounds.")
    differences = [solid_mass(occupancy_difference(first, second, boolean), "Protected material occupancy")
                   for first, second in ((outer_before, outer_after), (outer_after, outer_before))]
    if any(differences):
        raise ValueError("The edited solid's material occupancy changed outside the supplied repair bounds.")
    return {"method": "bidirectional-material-difference", "sourceEmpty": empty_compound(outer_before),
            "candidateEmpty": empty_compound(outer_after), "symmetricDifferenceMm3": differences}


def verify_contacts(retain, old_trim, new_trim, box, neighbours, boolean):
    original = outside_faces(contact_faces(retain, old_trim, boolean), box, boolean)
    current = contact_faces(retain, new_trim, boolean)
    protected = outside_faces(current, box, boolean)
    require_same_contacts(original, protected, boolean)
    pairs = []
    for index, other in neighbours:
        before = contact_faces(old_trim, other, boolean)
        after = contact_faces(new_trim, other, boolean)
        require_same_contacts(before, after, boolean)
        if measure_contact(before) > AREA_MM2:
            pairs.append({"sourceIndex": index, "areaMm2": measure_contact(after)})
    total = measure_contact(current)
    protected_area = measure_contact(protected)
    if total - protected_area <= AREA_MM2:
        raise ValueError("The edit did not produce a measurable contact patch inside the supplied bounds.")
    return total, protected_area, pairs


def require_same_contacts(before, after, boolean):
    if not near(measure_contact(before), measure_contact(after), AREA_MM2, 2e-10):
        raise ValueError("An existing protected contact patch changed area.")
    # Check coverage on each physical patch, so equal totals cannot hide a displaced contact.
    for first, second in ((before, after), (after, before)):
        candidates = [(face, bounds(face)) for face in second]
        for face in first:
            extent = bounds(face)
            patches = [boolean(BOPAlgo_COMMON, face, other, "Protected contact coverage")
                       for other, box in candidates if overlaps_bounds(extent, box)]
            area = math.fsum(surface_area(p) for p in patches)
            if not near(surface_area(face), area, AREA_MM2, 2e-10):
                raise ValueError("An existing protected contact patch changed position.")


def repair(job, gmsh, load, length_unit):
    source_path = job["file"]
    progress("assembly-repair-source")
    source = source_info(source_path, length_unit)
    if source["sha256"] != job["sourceSha256"]:
        raise ValueError("The STEP changed since the diagnostic measurement. Inspect it again.")
    if source["lengthUnit"] != "mm":
        raise ValueError("Assembly repair requires a STEP with millimetre length units.")
    indices = job["retainBodyIndex"], job["trimBodyIndex"]
    limits = job["boundsMm"]
    lower, upper = limits["min"], limits["max"]
    if (any(type(i) is not int or i < 0 for i in indices) or indices[0] == indices[1]
            or len(lower) != 3 or len(upper) != 3 or not all(type(v) in (int, float) and math.isfinite(v) for v in (*lower, *upper))
            or any(a >= b for a, b in zip(lower, upper))):
        raise ValueError("Select distinct source indices and finite ordered repair bounds in mm.")
    gmsh.option.setNumber("General.NumThreads", 1)
    names, formal = gmsh_inventory(gmsh, source_path, load)
    if max(indices) >= len(formal):
        raise ValueError(f"The selected index is outside the {len(formal)} imported STEP bodies.")
    if any(not math.isfinite(m.volume) or m.volume <= 0 for m in formal):
        raise ValueError("The source STEP has a non-positive or non-finite signed solid volume.")
    progress("assembly-repair-xde", bodyCount=len(formal))
    doc = read_step(source_path)
    tool, instances, mode = inventory(doc)
    records = [metrics(i.shape) for i in instances]
    # Diagnose selected inputs even if a different occurrence cannot be reconciled.
    selected = selected_occurrences(formal, names, instances, records, indices)
    selected_indices = [position for position, _ in selected]
    keep, trim = (instances[n].shape for n in selected_indices)
    analyzers = [(analyzer(shape, False), analyzer(shape, True)) for shape in (keep, trim)]
    checks = [(standard.IsValid(), exact.IsValid()) for standard, exact in analyzers]
    progress("assembly-repair-validity", bodyCount=len(instances), checks=[
        {"index": n, "name": names[n], "standard": s, "exact": e, "signedVolumeMm3": formal[n].volume}
        for n, (s, e) in zip(indices, checks)])
    if not all(standard and exact for standard, exact in checks):
        invalid = ", ".join(f"{n} {names[n]} (standard={s}, exact={e})"
                            for n, (s, e) in zip(indices, checks) if not s or not e)
        evidence = diagnose_loaded(source, names, formal, instances, selected, indices, analyzers)
        progress("assembly-repair-validity", failedBodyIndices=[n for n, (s, e) in zip(indices, checks) if not s or not e])
        raise CadValidityError(f"Selected source BRep failed OCCT validity: {invalid}. No cut was run.", evidence)
    by_gmsh = reconcile(formal, records, lambda a, b: same_metrics(a, b, gmsh=True), "Source XDE/Gmsh reconciliation")
    if [by_gmsh[n] for n in indices] != selected_indices:
        raise ValueError("The independent geometry reconciliation did not confirm the selected instance identities.")
    records = [records[n] for n in by_gmsh]
    instances = [instances[n] for n in by_gmsh]
    identities = job.get("sourceLineage")
    if identities is not None and (len(identities) != len(instances) or any(
        row["candidateIndex"] != i or row["candidateName"] != names[i] or row["candidatePath"] != list(instances[i].path)
        or row["candidateFingerprint"] != records[i].fingerprint() for i, row in enumerate(identities))):
        raise ValueError("Saved application instance lineage does not match the current source inventory.")
    ids = [row["instanceId"] for row in identities] if identities is not None else [str(uuid.uuid4()) for _ in instances]

    progress("assembly-repair-cut")
    boolean = LocalBooleans()
    box = BRepPrimAPI_MakeBox(gp_Pnt(*lower), gp_Pnt(*upper)).Shape()
    owner = boolean(BOPAlgo_COMMON, keep, box, "Local ownership clip")
    full = boolean(BOPAlgo_COMMON, keep, trim, "Selected pair overlap")
    removed = solid_mass(full, "Selected pair overlap")
    if removed <= VOLUME_MM3:
        raise ValueError("The selected pair has no resolvable volumetric overlap.")
    extent = bounds(full)
    if any(extent[i] < lower[i] or extent[i + 3] > upper[i] for i in range(3)):
        raise ValueError("The overlap extends outside the supplied repair bounds; no candidate was created.")
    protection = job.get("measuredOverlap")
    originals = [x.shape for x in instances]
    if protection:
        import overlap_protection
        manifest = protection["manifest"]
        progress("assembly-repair-measured-protection")
        prepared = overlap_protection.prepare(manifest, originals, indices, full, removed, boolean)
    cut = boolean(BOPAlgo_CUT, trim, owner, "Local trim")
    solid = subshapes(cut, TopAbs_SOLID)
    if len(solid) != 1 or not all(valid(solid[0])):
        raise ValueError("Local trim did not retain one valid solid; changes that split or consume the body are unsupported.")
    replacement = solid[0]
    measured_replacement = metrics(replacement)
    measured_removed = records[indices[1]].volume - measured_replacement.volume
    if measured_replacement.volume <= 0 or not near(measured_removed, removed, VOLUME_MM3):
        raise ValueError("The cut's signed material balance does not match the selected pair overlap.")
    baselines = tolerance_limit(trim)
    if any(a > b + LENGTH_MM / 10 for a, b in zip(tolerance_limit(replacement), baselines)):
        raise ValueError("The trim increased the source CAD tolerance budget.")
    native_ownership = verify_ownership(trim, replacement, keep, box, boolean, removed)

    progress("assembly-repair-write")
    expected = originals.copy()
    expected[indices[1]] = replacement
    expected_metrics = list(records)
    expected_metrics[indices[1]] = measured_replacement
    replace_instance(tool, instances[indices[1]], replacement)
    output = job["candidateStep"]
    write_step(doc, output)
    if os.stat(output).st_size > 256 * 1024 ** 2:
        raise ValueError("The exported STEP exceeds the project geometry size limit.")
    progress("assembly-repair-readback")
    _, reimported, actual_mode = inventory(read_step(output))
    if actual_mode != mode:
        raise ValueError("The STEP exchange changed the assembly representation.")
    actual_metrics = [metrics(i.shape) for i in reimported]
    revision_order = reconcile(expected_metrics, actual_metrics, same_metrics, "STEP revision reconciliation")
    for i, j in enumerate(revision_order):
        a, b = instances[i], reimported[j]
        if [segment.split(": ", 1)[-1] for segment in a.path] != [segment.split(": ", 1)[-1] for segment in b.path]:
            raise ValueError(f"STEP exchange changed the occurrence hierarchy of '{names[i]}': {a.path} -> {b.path}.")
        if any(abs(x-y) > (LENGTH_MM if k % 4 == 3 else 1e-10)
               for k, (x, y) in enumerate(zip(a.placement, b.placement))):
            raise ValueError(f"STEP exchange changed the occurrence placement of '{names[i]}'.")
        if not same_faces(expected[i], b.shape):
            raise ValueError(f"STEP exchange changed or could not match the faces of '{names[i]}'.")
        if any(x > y + LENGTH_MM / 10 for x, y in zip(tolerance_limit(b.shape), tolerance_limit(expected[i]))):
            raise ValueError(f"STEP exchange increased the CAD tolerance budget of '{names[i]}'.")
        if not BRepCheck_Analyzer(b.shape, True, False, False).IsValid():
            raise ValueError(f"STEP exchange contains an invalid solid for '{names[i]}'.")
        for first, second in ((expected[i], b.shape), (b.shape, expected[i])):
            if solid_mass(boolean(BOPAlgo_CUT, first, second, "STEP exchange material occupancy"), "STEP exchange material occupancy"):
                raise ValueError(f"STEP exchange changed material occupancy for '{names[i]}'.")
    actual = [reimported[j].shape for j in revision_order]
    current_keep, current_trim = [actual[i] for i in indices]
    if not all(all(valid(s)) for s in (current_keep, current_trim)):
        raise ValueError("Selected candidate STEP solids failed post-export BRep validity.")
    readback_ownership = verify_ownership(trim, current_trim, current_keep, box, boolean, removed)
    neighbours = [(i, shape) for i, shape in enumerate(actual)
                  if i not in indices and overlaps_bounds(records[i].box, records[indices[1]].box)]
    # Compare source and revised neighbouring surfaces as well as the actual edited interface.
    # Unchanged neighbour geometry has already been independently reconciled above.
    progress("assembly-repair-protected", neighbours=len(neighbours))
    area, protected, contacts = verify_contacts(current_keep, trim, current_trim, box, neighbours, boolean)
    if protection:
        overlap_protection.verify(manifest, prepared, originals, actual, indices[1], boolean)

    progress("assembly-repair-gmsh")
    candidate_names, formal_candidate = gmsh_inventory(gmsh, output, load)
    exported = source_info(output, length_unit)
    gmsh_order = reconcile([actual_metrics[j] for j in revision_order], formal_candidate,
                           lambda a, b: same_metrics(a, b, gmsh=True), "Candidate Gmsh reconciliation")
    if exported["lengthUnit"] != "mm" or source_info(source_path, length_unit) != source:
        raise ValueError("The STEP source changed or the candidate has unexpected length units.")
    mapping = []
    for i, (j, k) in enumerate(zip(revision_order, gmsh_order)):
        mapping.append({"instanceId": ids[i], "sourceIndex": i, "sourceName": names[i],
                        "candidateIndex": k, "candidateName": candidate_names[k],
                        "beforeVolumeMm3": records[i].volume, "afterVolumeMm3": actual_metrics[j].volume,
                        "sourcePath": instances[i].path, "candidatePath": reimported[j].path,
                        "sourcePlacement": instances[i].placement, "candidatePlacement": reimported[j].placement,
                        "sourceFingerprint": records[i].fingerprint(), "candidateFingerprint": actual_metrics[j].fingerprint()})
    progress("assembly-repair-verified", bodyCount=len(mapping), booleanChecks=boolean.count, contactAreaMm2=area, booleanWarnings=sorted(boolean.warnings))
    return {"schemaVersion": 2, "assembly": mode, "source": source, "outputSha256": exported["sha256"],
            "operation": {"retainBodyIndex": indices[0], "trimBodyIndex": indices[1], "boundsMm": limits},
            "removedVolumeMm3": removed, "residualOverlapMm3": 0, "contactAreaMm2": area, "bodyMapping": mapping,
            "verification": {"lengthToleranceMm": LENGTH_MM, "volumeToleranceMm3": VOLUME_MM3,
                             "protectedContactAreaMm2": protected, "neighbourContacts": contacts, "overlapCheck": "selected-pair",
                             "outsideOwnership": {"native": native_ownership, "readback": readback_ownership},
                             **({"measuredProtectionSha256": protection["sha256"]} if protection else {})},
            "requiresRemapping": ["materials", "boundaries", "interfaces", "heatSources"]}
