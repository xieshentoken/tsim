"""Run approved native reconstruction and independently verify the STEP revision."""

from collections import defaultdict
from contextlib import ExitStack
import math
import os
from pathlib import Path
import tempfile
import uuid

from OCP.BOPAlgo import BOPAlgo_COMMON, BOPAlgo_CUT
from OCP.BRep import BRep_Tool
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.TopAbs import TopAbs_FACE
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from assembly_repair import LocalBooleanError, LocalBooleans, solid_mass, tolerance_limit, valid
from assembly_step import VOLUME_MM3, bounds, inventory, metrics, overlaps_bounds, read_step, subshapes
from cad_reconstruction import same_support
from cad_validity import MAX_BODIES, require_source
from geometry_diagnostics import source_info
from reconstruction_conic_junction_scope import (
    bind_junction_scope, rebuild_junction_scope, validate_junction_scope, verify_junction_readback,
)
from reconstruction_conic_scope import (
    bind_conic_scope, rebuild_conic_scope, validate_conic_scope, verify_conic_contacts,
)
from reconstruction_identity import (
    gui_inventory, identity, reconcile_products, require_reconstruction_evidence, same_topology, verify_selected_exchange,
)
from reconstruction_natural import apply_natural_interface, verify_natural_interface
from reconstruction_natural_fallback import recover_natural_ribbon
from reconstruction_natural_rays import measure_source_chart, overlap_contains, reference_approach_matches, reference_approach_point
from reconstruction_protection import (
    LocalToleranceError, RAY_ROUNDOFF_MM, TOLERANCE_ROUNDOFF_MM, approved_overlap, contact_patches,
    equivalent_patches, inside_window, required_contact,
    require_unbroken_gaps, trim_overlap, validate, verify_occupancy, verify_trim, window,
)
from reconstruction_reference_gap import junction_samples, measure_reference_source, verify_reference_gap
from reconstruction_step import StepProducts
from reconstruction_planar_contact import require_planar_contact_supports, verify_approved_contact
from reconstruction_stock import qualify_postcut_stock, rebuild_selected_native, rebuild_selected_stock, write_stock_donor
from reconstruction_window import trim_overlap_from_face
from worker_progress import progress


STRATEGY = "edge-surface-reconstruction"
MAX_STEP_BYTES = 256 * 1024 ** 2


class ReconstructionAssemblyError(ValueError):
    def __init__(self, message, evidence, details=None):
        super().__init__(message)
        self.geometry_details = {**(details or {}), "reconstruction": evidence}


def _postcut_protected_faces(staged, before_cuts, body_reports, protected, contours, cuts, windows, contacts, boolean):
    """Bind protected support lineage and ownership footprints to the final cut solids."""
    locks = defaultdict(set)
    support = lambda face: BRep_Tool.Surface_s(face, TopLoc_Location())
    for index, report in body_reports.items():
        before = [TopoDS.Face(face) for face in subshapes(before_cuts[index], TopAbs_FACE)]
        current = [TopoDS.Face(face) for face in subshapes(staged[index], TopAbs_FACE)]
        pinned = set(report.get("effectiveProtectedFaceIndices", protected[index]))
        pinned.update(report.get("effectiveProtectedSupportFaceIndices", ()))
        known = defaultdict(list)
        shapes = [support(face) for face in before]
        for i, value in enumerate(shapes, 1):
            known[id(value)].append(i)
        physical_caps = [TopoDS.Face(patch.face) for row, cut in zip(contours, cuts, strict=True)
                         if index in row["bodyIndices"] for patch in cut.patches]
        window_boxes = [(*row["boundsMm"]["min"], *row["boundsMm"]["max"])
                        for row in windows if index in row["bodyIndices"]]
        for i, face in enumerate(current, 1):
            predecessors = {a for a in known[id(support(face))] if same_support(before[a - 1], face)}
            if (not predecessors or predecessors.intersection(pinned)
                    or any(same_support(face, patch) for patch in physical_caps)
                    or any(overlaps_bounds(bounds(face), box, 0.) for box in window_boxes)):
                locks[index].add(i)
    for row in contacts:
        _, contacted = required_contact(staged, row, boolean)
        for index, faces in zip(row["bodyIndices"], contacted, strict=True):
            if index in body_reports:
                locks[index].update(faces)
    return locks


def _protected_validity(originals, indices, evidence):
    checks = {i: valid(shape) for i, shape in enumerate(originals) if i not in indices}
    evidence["protectedValidityFailures"] = [
        {"bodyIndex": i, "standard": status[0], "exact": status[1]}
        for i, status in checks.items() if not all(status)
    ]
    return checks


def _ids(lineage, names, records, properties):
    if lineage is None:
        return [str(uuid.uuid4()) for _ in records]
    if len(lineage) != len(records) or len({row["instanceId"] for row in lineage}) != len(records):
        raise ValueError("Saved instance lineage does not cover the current assembly.")
    for i, (row, (_, instance, _, _), prop) in enumerate(zip(lineage, records, properties)):
        if (row["candidateIndex"] != i or row["candidateName"] != names[i] or
                row["candidatePath"] != list(instance.path) or row["candidateFingerprint"] != prop.fingerprint()):
            raise ValueError(f"Saved lineage does not identify assembly body {i}.")
    return [row["instanceId"] for row in lineage]


def _potential_neighbours(source, reconstruction, kernel, adjacent, windows, contours=()):
    """Use bounding boxes to schedule physical measurements only."""
    source_bounds = [bounds(s) for s in source]
    by_body = defaultdict(list)
    for row in kernel["bodies"]:
        index = row["bodyIndex"]
        for shape, field in ((source[index], "sourceChangedFaceIndices"),
                             (reconstruction[index], "candidateChangedFaceIndices")):
            faces = subshapes(shape, TopAbs_FACE)
            if field in row:
                changed = row[field]
            else:
                changed = {face for edge in row["reconstructedEdges"] for face in edge["incidentFaceIndices"]}
                changed.update(support["faceIndex"] for support in row["reconstructedSupports"])
            if any(type(i) is not int or not 1 <= i <= len(faces) for i in changed):
                raise ValueError(f"Body {index} has an invalid native neighbourhood face mapping ({field}).")
            by_body[index].extend(bounds(faces[i - 1]) for i in changed)
    for row in windows:
        _, trim = row["bodyIndices"]
        lo, hi = window(row["boundsMm"])
        by_body[trim].append((*lo, *hi))
    for row in contours:
        for index, name in zip(row["bodyIndices"], ("retainedFaceIndices", "trimmedFaceIndices"), strict=True):
            faces = subshapes(source[index], TopAbs_FACE)
            by_body[index].extend(bounds(faces[i - 1]) for i in row[name])
    result = set()
    for i, boxes in by_body.items():
        for j, extent in enumerate(source_bounds):
            if j == i or not any(overlaps_bounds(b, extent) for b in boxes):
                continue
            if frozenset((i, j)) not in adjacent:
                result.add(tuple(sorted((i, j))))
    return sorted(result)


def _verify_neighbours(source, candidate, pairs, boolean):
    if len(pairs) > 64:
        raise ValueError("The selected reconstruction exceeds the affected neighbouring pair limit.")
    evidence = []
    for i, j in pairs:
        phases = [(shapes[i], shapes[j]) for shapes in (source, candidate)]
        distances = [BRepExtrema_DistShapeShape(a, b, RAY_ROUNDOFF_MM) for a, b in phases]
        if any(not result.IsDone() for result in distances):
            raise ValueError(f"Could not measure an affected neighbouring boundary ({i}/{j}).")
        before, after = [result.Value() for result in distances]
        if (not all(math.isfinite(v) and v >= 0 for v in (before, after)) or
                abs(before - after) > RAY_ROUNDOFF_MM or (before > 0) != (after > 0)):
            raise ValueError(f"An affected neighbouring clearance changed ({i}/{j}).")
        record = {"bodyIndices": [i, j], "beforeDistanceMm": before, "afterDistanceMm": after}
        if before <= RAY_ROUNDOFF_MM or any(result.InnerSolution() for result in distances):
            patches = [contact_patches(a, b, {}, boolean)[0] for a, b in phases]
            if not equivalent_patches(*patches, boolean):
                raise ValueError(f"An affected neighbouring contact changed ({i}/{j}).")
            stage = f"Neighbouring material intersection ({i}/{j})"
            overlaps = [solid_mass(boolean(BOPAlgo_COMMON, a, b, stage), stage) for a, b in phases]
            if abs(overlaps[0] - overlaps[1]) > VOLUME_MM3 or (overlaps[0] > 0) != (overlaps[1] > 0):
                raise ValueError(f"An affected neighbouring material intersection changed ({i}/{j}).")
            record.update(contactFaceCount=len(patches[1]), beforeOverlapMm3=overlaps[0], afterOverlapMm3=overlaps[1])
        evidence.append(record)
    return evidence


def _reference_operations(rows, observations, guarded, indices):
    strips, unions = defaultdict(list), defaultdict(list)
    for row, source in zip(rows, observations, strict=True):
        authority = row["authorityBodyIndex"]
        opposite, = set(row["bodyIndices"]) - {authority}
        others = [{**ray, "axis": guard["axis"]} for guard in guarded if guard is not row and authority in guard["bodyIndices"]
                  for ray in [*guard["rays"], *junction_samples(guard)]]
        strips[authority].append((row, others))
        seam = source.coincident_other_faces
        if opposite in indices and seam and seam not in unions[opposite]:
            unions[opposite].append(seam)
    return strips, unions


def _junction_cut(row, windows, contours=()):
    if "junction" not in row:
        return False
    authority = row["authorityBodyIndex"]
    opposite, = set(row["bodyIndices"]) - {authority}
    coordinate = reference_approach_point(row)
    owners = [opposite, authority]
    return (any(window["bodyIndices"] == owners and inside_window(coordinate, window["boundsMm"]) for window in windows) or
            any(contour["bodyIndices"] == owners and (overlap_contains(contour, coordinate) or
                                                       reference_approach_matches(contour, row)) for contour in contours))


def _natural_lineage(originals, baseline, staged, bodies, row):
    source_maps, generated_maps, effective_faces = {}, {}, {}
    for index, name in zip(row["bodyIndices"], ("retainedFaceIndices", "trimmedFaceIndices"), strict=True):
        source = subshapes(originals[index], TopAbs_FACE)
        before = subshapes(baseline[index], TopAbs_FACE)
        current = subshapes(staged[index], TopAbs_FACE)
        mapping = bodies[index].get("referenceFaceIndexMap")
        if mapping is None and len(source) != len(before):
            raise ValueError(f"Natural contour body {index} lacks verified native face correspondence.")
        approved = set(row[name])
        if any(not 1 <= i <= len(source) for i in approved):
            raise ValueError(f"Natural contour body {index} names an unknown frozen source face.")
        mapped_sources = {i: i if mapping is None else mapping[i] for i in approved}
        generated = {i: sources for i, sources in bodies[index].get("referenceGeneratedFaceLineage", {}).items()
                     if set(sources) <= approved}
        mapped = set(mapped_sources.values()) | generated.keys()
        if any(type(i) is not int or not 1 <= i <= len(before) for i in mapped):
            raise ValueError("The natural contour cannot identify its native or reconstructed source face.")
        moved = {}
        for i in mapped:
            matches = [j for j, face in enumerate(current, 1) if face.IsSame(before[i - 1])]
            if len(matches) != 1:
                raise ValueError("A prior ownership cut changed a face required by the next natural contour.")
            moved[i] = matches[0]
        source_maps[index] = {key: moved[value] for key, value in mapped_sources.items()}
        generated_maps[index] = {moved[key]: value for key, value in generated.items()}
        effective_faces[index] = set(moved.values())
    return source_maps, generated_maps, effective_faces


def repair(job, gmsh, load, length_unit):
    indices = job["bodyIndices"]
    if (not isinstance(indices, list) or not 1 <= len(indices) <= MAX_BODIES or
            any(type(i) is not int or i < 0 for i in indices) or len(set(indices)) != len(indices)):
        raise ValueError(f"Select 1–{MAX_BODIES} distinct body indices for reconstruction.")
    operation = {key: job[key] for key in ("bodyIndices", "cadValidityEvidenceId", "geometryProbeEvidenceId")}
    if "protection" in job:
        operation["protection"] = job["protection"]
    for key in ("pcurveException", "pcurveFit"):
        if key in job:
            operation[key] = job[key]
    evidence = {"schemaVersion": 4, "strategy": STRATEGY, "operation": operation, "stage": "source", "candidatePublished": False}
    try:
        return _repair(job, gmsh, load, length_unit, evidence)
    except (ValueError, OSError, RuntimeError, KeyError, TypeError, IndexError) as error:
        raise ReconstructionAssemblyError(str(error), evidence, getattr(error, "geometry_details", None)) from error


def _repair(job, gmsh, load, length_unit, evidence):
    path, output = Path(job["file"]), Path(job["candidateStep"])
    if (not path.is_absolute() or not output.is_absolute() or path.is_symlink() or
            output.suffix.lower() not in (".step", ".stp") or os.path.lexists(output)):
        raise ValueError("Reconstruction requires an existing frozen source and a new absolute STEP candidate path.")
    indices = job["bodyIndices"]
    approved = job.get("protection", {})
    if not isinstance(approved, dict):
        raise ValueError("The CAD protection must be a source-bound object.")
    is_conic = "pairedConicTrims" in approved
    is_junction = "pairedConicJunction" in approved
    is_exterior = "exteriorGuideTrims" in approved
    exception = job.get("pcurveException")
    fit_plan = job.get("pcurveFit")
    if is_exterior:
        from reconstruction_exterior_scope import (
            bind_raw_exterior_edges, exterior_verification, rebuild_exterior_scope, validate_exterior_scope,
            verify_exterior_source_material,
        )
        from reconstruction_exterior_step import write_exterior_trim_revision, verify_exterior_trim_revision
    source = require_source(str(path), job["sourceSha256"], length_unit)
    evidence["source"] = source
    if is_exterior:
        exterior = approved["exteriorGuideTrims"]
        validate_exterior_scope(exterior, source["sha256"], indices, approved)
    if fit_plan is not None:
        from reconstruction_pcurve_fit import validate_fit_plan
        if not is_exterior or len(indices) != 1:
            raise ValueError("Measured search goals only apply to the approved sides of one original exterior guide.")
        validate_fit_plan(fit_plan, exterior["rows"])
    if exception is not None and (not is_exterior or exterior["schemaVersion"] != 2):
        raise ValueError("A parameter-curve exception only permits a paired trim on its original guide.")
    if is_junction:
        junction = approved["pairedConicJunction"]
        validate_junction_scope(junction, source["sha256"], indices, approved)
    if source["sizeBytes"] > MAX_STEP_BYTES:
        raise ValueError("The source STEP exceeds the native reconstruction size limit.")
    gmsh.option.setNumber("General.NumThreads", 1)
    evidence["stage"] = "source-inventory"
    progress("reconstruction-source-inventory", bodyIndices=indices)
    with ExitStack() as stack:
        step = StepProducts(stack.enter_context(path.open("rb")), stack)
        names, gui = gui_inventory(gmsh, load, str(path))
        _, instances, assembly = inventory(read_step(str(path)))
        records = reconcile_products(step.products, instances, gui, names, set(indices))
        if exception is not None:
            from reconstruction_pcurve_trial import require_exception, require_exception_rows
            require_exception(exception, source["sha256"], indices, exterior["rows"][0]["edgeIndex"], len(records))
            require_exception_rows(exception, exterior["rows"], list(records[indices[0]][1].path))
        originals = [x.shape for _, x, _, _ in records]
        properties = [metrics(x) for x in originals]
        if max(indices) >= len(records) or any(p.volume <= 0 for p in properties):
            raise ValueError("The selected indices or signed assembly material volumes are invalid.")
        evidence["identity"] = {"method": "step-product-and-independent-world-topology", "bodyCount": len(records),
                                "selected": [{"bodyIndex": i, "productId": records[i][0].root,
                                              "solidId": records[i][0].solid, "shellId": records[i][0].shell,
                                              "topologyCounts": gui[i].count} for i in indices],
                                "protectedTopologyNormalizations": [{"bodyIndex": i, "nativeCounts": count,
                                                                     "applicationCounts": gui[i].count,
                                                                     "commonWorldVertices": landmarks}
                                                                    for i, (_, _, count, landmarks) in enumerate(records)
                                                                    if count != gui[i].count or landmarks != count[2]]}
        require_reconstruction_evidence(job, source, indices, names, gui, records,
                                        conic_scope=is_conic or is_junction, exterior_scope=is_exterior)
        ids = _ids(job.get("sourceLineage"), names, records, properties)
        if not (is_conic or is_junction):
            protected_validity = _protected_validity(originals, indices, evidence)
        observations = {key: row for key, row in approved.items()
                        if key not in ("pairedConicTrims", "pairedConicJunction", "exteriorGuideTrims")}
        adjacent = validate(observations, len(records), indices)
        contacts = approved.get("contacts", [])
        gaps = approved.get("gaps", [])
        reference_gaps = approved.get("referenceGaps", [])
        points = approved.get("occupancy", [])
        windows = approved.get("overlapWindows", [])
        contours = approved.get("naturalInterfaces", [])
        protected, gap_supports, patches = defaultdict(set), defaultdict(set), []
        boolean = LocalBooleans(limit=2048)
        evidence["stage"] = "source-protection"
        progress("reconstruction-source-protection", bodyCount=len(records), contacts=len(contacts),
                 gaps=len(gaps), referenceGaps=len(reference_gaps), occupancy=len(points), overlapWindows=len(windows),
                 naturalInterfaces=len(contours))
        if is_conic:
            conic = approved["pairedConicTrims"]
            validate_conic_scope(conic, source["sha256"], indices, observations)
            bindings, conic_contacts = bind_conic_scope(originals, conic, [item[1].path for item in records], boolean)
            adjacent.add(frozenset(conic["bodyIndices"]))
        if is_junction:
            bound_junction = bind_junction_scope(originals, [item[1].path for item in records], junction)
        for row in contacts:
            faces, contact_faces = required_contact(originals, row, boolean)
            require_planar_contact_supports(originals, row, contact_faces)
            patches.append(faces)
            for index, ids_for_body in zip(row["bodyIndices"], contact_faces):
                if index in indices:
                    protected[index].update(ids_for_body)
        source_clearance = [require_unbroken_gaps(originals, originals, row, gap_supports) for row in gaps]
        reference_sources = [measure_reference_source(originals, row, gap_supports) for row in reference_gaps]
        natural_sources = [[measure_source_chart(originals, row, chart) for chart in row["charts"]] for row in contours]
        source_penetration = []
        for row in windows:
            before = approved_overlap(originals, row)
            source_penetration.append({"bodyIndices": row["bodyIndices"], "sampleCount": len(before),
                                       "minPenetrationMm": min(-r[0] for r in before),
                                       "maxPenetrationMm": max(-r[0] for r in before)})
        verify_occupancy(originals, originals, points)
        evidence["sourceProtection"] = {"contactFaceCounts": [len(p) for p in patches],
                                        "contactAreasMm2": [math.fsum(row.area for row in p) for p in patches],
                                        "gaps": source_clearance, "overlapWindows": source_penetration,
                                        "occupancyPointCount": len(points)}
        if reference_sources:
            evidence["sourceProtection"]["referenceGaps"] = [
                {**row.measurements, "coincidentOtherFaceIndices": row.coincident_other_faces} for row in reference_sources]
        if contours:
            evidence["sourceProtection"]["naturalInterfaces"] = [
                {"bodyIndices": row["bodyIndices"], "charts": [chart.measurements for chart in receipts]}
                for row, receipts in zip(contours, natural_sources, strict=True)]
        if is_conic:
            evidence["sourceProtection"]["pairedConicTrims"] = {
                "bodyIndices": conic["bodyIndices"], "contacts": conic_contacts,
                "boundaryPairs": conic["boundaryPairs"],
            }

        if is_junction:
            evidence["sourceProtection"]["pairedConicJunction"] = bound_junction.evidence

        if is_exterior:
            evidence["exteriorGuideTrims"] = {"approvedSourceRows": bind_raw_exterior_edges(step, records, names, exterior["rows"])}
        evidence["stage"] = "native-reconstruction"
        progress("reconstruction-native", bodyIndices=indices)
        natural_clearance = [{**chart, "bodyIndices": row["bodyIndices"],
                              "rays": [ray for ray in chart["rays"] if ray["sign"] == "clearance"]}
                             for row in contours for chart in row["charts"]]
        reference_strips, reference_unions = _reference_operations(reference_gaps, reference_sources,
                                                                  [*gaps, *windows, *reference_gaps, *natural_clearance], indices)
        # Ownership cuts can replace faces whose pretrim exchange fails. Require
        # exact native shapes before every cut and standard STEP acceptance on the final composition.
        if is_conic:
            replacements, kernel = rebuild_conic_scope(originals, conic, bindings, conic_contacts, boolean)
            by_occurrence = {row["bodyIndex"]: row for row in kernel["bodies"]}
            kernel["bodies"] = [by_occurrence[i] for i in indices]
        elif is_junction:
            replacements, kernel = rebuild_junction_scope(originals[bound_junction.moving_index], junction, bound_junction)
        elif is_exterior:
            replacements, kernel = rebuild_exterior_scope(originals, exterior, indices, evidence, fit_plan)
        else:
            rebuild = rebuild_selected_native if windows or contours else rebuild_selected_stock
            replacements, kernel = rebuild({i: originals[i] for i in indices}, protection=protected,
                                           support_protection={i: gap_supports[i] for i in indices},
                                           reference_gaps=reference_strips, reference_unions=reference_unions)
        if replacements.keys() != set(indices):
            raise ValueError("The kernel did not reconstruct every selected occurrence.")
        selected = {}
        for row in kernel["bodies"]:
            index = row["bodyIndex"]
            if (not row["nativeTolerancesPreserved"] or row["sourceVerticesPreserved"] != (not is_junction) or
                    row["sourceExact"] or not row["reconstructedEdges"] and not row["reconstructedSupports"] or
                    not is_exterior and (not row["exact"] or not all(valid(replacements[index])))):
                raise ValueError(f"Body {index} has no verified common-edge or support-surface reconstruction.")
            selected[index] = {"bodyIndex": index, "nativeExact": row["exact"], "stepReadbackExact": False,
                               "modifiedEdgeCount": len(row["modifiedEdgeIndices"]),
                               "modifiedSupportCount": len(row["reconstructedSupports"]),
                               "nativeTolerancesPreserved": True, "sourceVerticesPreserved": row["sourceVerticesPreserved"],
                               "maxEdgeDisplacementMm": row["maxEdgeDisplacementMm"]}
            if "stockExchange" in row:
                selected[index]["stockExchange"] = row["stockExchange"]["verification"]
        evidence["selected"] = list(selected.values())
        if is_conic or is_junction:
            protected_validity = _protected_validity(originals, indices, evidence)
        potential_neighbours = _potential_neighbours(originals, replacements, kernel, adjacent, windows, contours)
        if exception is not None:
            potential_neighbours = sorted(set(potential_neighbours) | {tuple(pair) for pair in exception["protectedBodyPairs"]})
        staged = [replacements.get(i, s) for i, s in enumerate(originals)]
        if reference_gaps and (windows or contours):
            evidence["stage"] = "native-clearance-before-ownership"
            evidence["nativeReferenceGapsBeforeOwnership"] = [
                verify_reference_gap(staged, row, source_row) for row, source_row in zip(reference_gaps, reference_sources)]
        baseline = staged.copy()
        body_evidence = {row["bodyIndex"]: row for row in kernel["bodies"]}
        natural_cuts = []
        for row, receipts in zip(contours, natural_sources, strict=True):
            evidence["stage"] = "approved-natural-interface"
            progress("reconstruction-natural-interface", bodyIndices=row["bodyIndices"])
            lineage = _natural_lineage(originals, baseline, staged, body_evidence, row)
            approaches = [reference_approach_point(ref) for ref in reference_gaps if reference_approach_matches(row, ref)]
            keep, trim = row["bodyIndices"]
            try:
                result, cut = apply_natural_interface(staged, row, receipts, lineage[2], boolean, approaches=approaches)
            except ValueError as initial:
                if "atlas" not in row:
                    raise
                attempt = {"bodyIndices": row["bodyIndices"], "wholeSolidDiagnostic": str(initial)}
                if hasattr(initial, "geometry_details"):
                    attempt["wholeSolidDetails"] = initial.geometry_details
                evidence.setdefault("naturalAttempts", []).append(attempt)
                progress("reconstruction-natural-interface", bodyIndices=row["bodyIndices"], method="signed-native-ribbon")
                locked = set(body_evidence[keep].get("effectiveProtectedFaceIndices", protected[keep]))
                kept, result, cut, summary = recover_natural_ribbon(originals, staged, row, receipts, lineage, locked)
                staged[keep] = kept
                attempt["signedNativeRibbon"] = summary
            staged[trim] = result
            natural_cuts.append(cut)
        trims = []
        for row in windows:
            evidence["stage"] = "approved-local-overlap"
            progress("reconstruction-local-overlap", bodyIndices=row["bodyIndices"], boundsMm=row["boundsMm"])
            owner = row["bodyIndices"][1]
            try:
                staged[owner], measurements = trim_overlap(staged, row, boolean)
            except (LocalBooleanError, LocalToleranceError) as initial:
                progress("reconstruction-face-overlap", bodyIndices=row["bodyIndices"], boundsMm=row["boundsMm"])
                try:
                    staged[owner], measurements = trim_overlap_from_face(staged, row, boolean)
                except ValueError as fallback:
                    raise ValueError(f"Whole solid and retained-face ownership checks both failed: {initial}; {fallback}") from fallback
            trims.append(measurements)

        if (windows or contours) and any(not all(valid(staged[index])) for index in indices):
            raise ValueError("Approved ownership cuts did not leave exact-valid native solids.")
        if reference_gaps:
            evidence["stage"] = "native-referenced-clearance"
            evidence["nativeReferenceGaps"] = [
                verify_reference_gap(staged, row, source_row, approach_cut=_junction_cut(row, windows, contours))
                for row, source_row in zip(reference_gaps, reference_sources)]

        temporary = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix=".reconstruction-", dir=output.parent)))
        if windows or contours:
            evidence["stage"] = "postcut-stock-qualification"
            reports = evidence["postCutStock"] = []
            locked_after_cut = _postcut_protected_faces(staged, baseline, body_evidence, protected,
                                                       contours, natural_cuts, windows, contacts, boolean)
            unresolved = []
            from reconstruction_postcut_same_support import natural_cut_occurrences
            cut_occurrences = natural_cut_occurrences(contours)
            for i in indices:
                workspace = temporary / f"postcut-{i}"
                workspace.mkdir()
                candidate, proof = qualify_postcut_stock(
                    staged[i], i, locked_after_cut[i], workspace, natural_material_cut=i in cut_occurrences)
                reports.append(proof)
                if candidate is None:
                    unresolved.append(i)
                    continue
                staged[i] = candidate
                selected[i]["stockExchange"] = proof["verification"]
            if unresolved:
                raise ValueError(f"Post-cut default STEP qualification failed for selected bodies {unresolved}.")
            if reference_gaps:
                evidence["nativeReferenceGapsAfterStock"] = [
                    verify_reference_gap(staged, row, source_row, approach_cut=_junction_cut(row, windows, contours))
                    for row, source_row in zip(reference_gaps, reference_sources)]

        evidence["stage"] = "isolated-step-write"
        progress("reconstruction-step-write", bodyCount=len(records), selectedBodyCount=len(indices))
        task = []
        for i in indices:
            donor_path = temporary / f"solid-{i}.step"
            write_stock_donor(staged[i], donor_path)
            donor = StepProducts(stack.enter_context(donor_path.open("rb")), stack)
            if len(donor.products) != 1:
                raise ValueError("One selected replacement did not produce exactly one STEP solid.")
            task.append((records[i][0], (donor, donor.products[0])))
        candidate = temporary / "candidate.step"
        with candidate.open("xb") as file:
            if is_exterior:
                donor_by_index = {i: entry[1][0] for i, entry in zip(indices, task, strict=True)}
                bound = evidence["exteriorGuideTrims"]["approvedSourceRows"]
                exterior_revision = write_exterior_trim_revision(step, file, [
                    (records[row["bodyIndex"]][0], row, source_row["sourceStepTargetFaceEntity"],
                     donor_by_index[row["bodyIndex"]])
                    for row, source_row in zip(exterior["rows"], bound, strict=True)], allow_paired=exterior["schemaVersion"] == 2)
                evidence["exteriorGuideTrims"]["rawRevision"] = exterior_revision
                immutable = {"protectedBytesSha256": exterior_revision["protectedBytesSha256"],
                             "protectedRecordCount": exterior_revision["unchangedSourceRecordCount"],
                             "removedRecordCount": len(exterior_revision["rows"]),
                             "addedRecordCount": len(exterior_revision["rows"]) + exterior_revision["appended2dPointCount"]}
            else:
                immutable = step.write(file, task)
            file.flush()
            os.fsync(file.fileno())
        evidence["stepPreservation"] = immutable
        if candidate.stat().st_size > MAX_STEP_BYTES:
            raise ValueError("The revised STEP exceeds the native reconstruction size limit.")
        exported = source_info(str(candidate), length_unit)
        if exported["lengthUnit"] != "mm" or exported["sha256"] == source["sha256"]:
            raise ValueError("The STEP candidate has invalid length units or identical bytes.")

        evidence["stage"] = "independent-step-readback"
        progress("reconstruction-step-readback", bodyCount=len(records))
        current_step = StepProducts(stack.enter_context(candidate.open("rb")), stack)
        protected_shells = {records[i][0].root for i in indices}
        if is_exterior:
            evidence["exteriorGuideTrims"]["rawReadback"] = verify_exterior_trim_revision(step, current_step, exterior_revision)
        elif current_step.protected_bytes(protected_shells) != (immutable["protectedBytesSha256"], immutable["protectedRecordCount"]):
            raise ValueError("STEP readback changed bytes beyond the selected private shell records.")
        current_names, current_gui = gui_inventory(gmsh, load, str(candidate))
        _, current_instances, current_assembly = inventory(read_step(str(candidate)))
        if assembly != current_assembly:
            raise ValueError("The STEP candidate changed the assembly representation.")
        current_records = reconcile_products(current_step.products, current_instances, current_gui, current_names, set())
        by_root = {product.root: i for i, (product, _, _, _) in enumerate(current_records)}
        if by_root.keys() != {product.root for product, _, _, _ in records}:
            raise ValueError("The STEP candidate changed the set of assembly product identities.")
        order = [by_root[product.root] for product, _, _, _ in records]
        current = [current_records[i][1].shape for i in order]
        if is_exterior:
            evidence["stage"] = "exterior-trim-default-step"
            exterior_certificate = exterior_verification(originals, staged, current, exterior, evidence)
            verify_exterior_source_material(originals, staged, indices, boolean)
        current_properties = [metrics(s) for s in current]
        mapping = []
        exchange_checks = 0
        for i, candidate_index in enumerate(order):
            old_product, before, old_count, old_landmarks = records[i]
            new_product, after, new_count, new_landmarks = current_records[candidate_index]
            a, b = properties[i], current_properties[i]
            if (before.path != after.path or before.placement != after.placement or old_product.name != new_product.name or
                    old_product.solid != new_product.solid or old_product.representation != new_product.representation):
                raise ValueError(f"STEP readback changed a product path, label, placement or definition for body {i}.")
            checks = valid(after.shape)
            if i in selected:
                if (new_count != current_gui[candidate_index].count and
                        identity(after.shape).nonzero_edges != current_gui[candidate_index].nonzero_edges):
                    raise ValueError(f"The application changed selected 3D boundary topology for body {i}.")
                if not all(checks):
                    raise ValueError(f"STEP readback failed native exact validity for selected body {i}.")
                expected_properties = metrics(staged[i])
                matched, normalizations = verify_selected_exchange(staged[i], current[i], expected_properties, b, names[i])
                if any(n > o + TOLERANCE_ROUNDOFF_MM for o, n in zip(tolerance_limit(originals[i]), tolerance_limit(current[i]))):
                    raise ValueError(f"STEP readback increased the selected source tolerance budget for body {i}.")
                for x, y in ((staged[i], current[i]), (current[i], staged[i])):
                    if solid_mass(boolean(BOPAlgo_CUT, x, y, "STEP readback material occupancy"), "STEP readback material occupancy"):
                        raise ValueError(f"The selected STEP boundary exchange changed material occupancy for body {i}.")
                    exchange_checks += 1
                selected[i]["stepReadbackExact"] = True
                selected[i]["matchedToleranceEntities"] = matched
                selected[i]["normalizedPointEdges"] = normalizations
            elif (a.fingerprint() != b.fingerprint() or old_count != new_count or
                  old_landmarks != new_landmarks or not same_topology(gui[i], current_gui[candidate_index]) or
                  checks != protected_validity[i] or old_product.shell != new_product.shell):
                raise ValueError(f"STEP readback changed protected assembly body {i}.")
            mapping.append({"instanceId": ids[i], "sourceIndex": i, "sourceName": names[i],
                            "candidateIndex": candidate_index, "candidateName": current_names[candidate_index],
                            "sourcePath": before.path, "candidatePath": after.path,
                            "sourcePlacement": before.placement, "candidatePlacement": after.placement,
                            "beforeVolumeMm3": a.volume, "afterVolumeMm3": b.volume,
                            "sourceFingerprint": a.fingerprint(), "candidateFingerprint": b.fingerprint()})

        evidence["stage"] = "contact-gap-and-material-readback"
        progress("reconstruction-protection-readback", protectedBodyCount=len(records) - len(indices))
        protected_contacts = [verify_approved_contact(current, row, before, boolean)
                              for row, before in zip(contacts, patches, strict=True)]
        protected_gaps = [require_unbroken_gaps(originals, current, row) for row in gaps]
        point_checks = verify_occupancy(originals, current, points)
        overlap_windows = [verify_trim(originals, current, row, trim, boolean) for row, trim in zip(windows, trims)]
        neighbours = _verify_neighbours(originals, current, potential_neighbours, boolean)
        verification = {"nativeExact": True, "stepReadbackExact": True, "toleranceIncrease": False,
                        "protectedOccurrenceCount": len(records) - len(indices), "assemblyIdentity": evidence["identity"],
                        "protectedValidityFailures": evidence["protectedValidityFailures"],
                        "stepPreservation": immutable, "selected": list(selected.values()),
                        "contacts": protected_contacts, "gaps": protected_gaps, "overlapWindows": overlap_windows,
                        "neighbouringGeometry": neighbours,
                        "occupancy": {"volumeAndBoundaryChecks": exchange_checks, "pointChecks": point_checks}}
        if reference_gaps:
            verification["referenceGaps"] = [
                verify_reference_gap(current, row, source_row, approach_cut=_junction_cut(row, windows, contours))
                for row, source_row in zip(reference_gaps, reference_sources)]
        if contours:
            verification["naturalInterfaces"] = [verify_natural_interface(current, row, receipts, cut, boolean)
                                                  for row, receipts, cut in zip(contours, natural_sources, natural_cuts, strict=True)]
        if is_conic:
            verification["pairedConicTrims"] = {
                "sourceSha256": source["sha256"], "bodyIndices": conic["bodyIndices"],
                "boundaryPairs": conic["boundaryPairs"],
                "contacts": verify_conic_contacts(current, conic, conic_contacts, boolean),
            }
        if is_junction:
            verification["pairedConicJunction"] = verify_junction_readback(current, junction, bound_junction, kernel["nativeJunction"])
        if is_exterior:
            verification["exteriorGuideTrims"] = exterior_certificate
        if require_source(str(path), source["sha256"], length_unit) != source or source_info(str(candidate), length_unit) != exported:
            raise ValueError("The source or candidate changed during independent verification.")
        evidence["stage"] = "publication"
        # Link the sealed verified bytes without overwriting a concurrently created target.
        os.link(candidate, output, follow_symlinks=False)
        return {"schemaVersion": 4, "strategy": STRATEGY, "assembly": assembly, "source": source,
                "outputSha256": exported["sha256"], "operation": evidence["operation"], "bodyMapping": mapping,
                "verification": verification, "requiresRemapping": ["materials", "boundaries", "interfaces", "heatSources"]}
