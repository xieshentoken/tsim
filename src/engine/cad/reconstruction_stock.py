"""Use an independent, default STEP receiver to guide a private reconstruction trial."""
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.IFSelect import IFSelect_RetDone
from OCP.Interface import Interface_Static
from OCP.STEPControl import STEPControl_Controller, STEPControl_ManifoldSolidBrep, STEPControl_Writer
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD
from OCP.TopoDS import TopoDS

from assembly_step import inventory, metrics, read_step, subshapes
from cad_reconstruction import ReconstructionError, trial_reconstruction
from cad_validity import analyzer, indexed
from reconstruction_curves import BoundaryError, NATIVE_ERRORS, Trim
from reconstruction_exchange import ExchangeSplitTarget, split_exchange_edges, verify_exchange_splits
from reconstruction_identity import verify_selected_exchange
from reconstruction_stock_inspection import inspect_stock, summarize_unmatched_receiver
from reconstruction_stock_references import apply_reference_edits
from reconstruction_support_domain import continue_support_boundary, has_finite_support_witness
from worker_progress import progress


def write_stock_donor(shape, path):
    """Write the same bounded AP214 solid used by the final shell transplant."""
    STEPControl_Controller.Init_s()
    for key, value in (("write.step.unit", "MM"), ("write.step.schema", "AP214IS")):
        if not Interface_Static.SetCVal_s(key, value):
            raise RuntimeError(f"Cannot configure STEP exchange setting {key}.")
    if not Interface_Static.SetIVal_s("write.surfacecurve.mode", 1):
        raise RuntimeError("Cannot preserve STEP surface trim representations.")
    writer = STEPControl_Writer()
    if (writer.Transfer(shape, STEPControl_ManifoldSolidBrep) != IFSelect_RetDone
            or writer.Write(str(path)) != IFSelect_RetDone):
        raise BoundaryError("Could not write the isolated selected solid.")


def _stock_measurement(candidate, folder, name, protected, prior=(), *, classify_supports=True):
    path = folder / f"{name}.step"
    write_stock_donor(candidate, path)
    _, instances, _ = inventory(read_step(str(path)))
    if len(instances) != 1:
        raise BoundaryError("Stock STEP did not return one independently imported solid.")
    imported = instances[0].shape
    try:
        return inspect_stock(candidate, imported, protected, prior, classify_supports=classify_supports)
    except NATIVE_ERRORS as exc:
        return summarize_unmatched_receiver(candidate, imported, exc)


def _stock_record(snapshot, name):
    return {"pass": name, **snapshot.report, "measuredBoundaries": list(snapshot.failures)}


def qualify_postcut_stock(shape, body_index, protected, directory, *, natural_material_cut=False):
    """Require a fresh transfer while retaining the ownership-cut supports and trim domains."""
    from reconstruction_stock_neighborhood import StockNeighborhood, recover_stock_neighborhoods

    face_count = len(subshapes(shape, TopAbs_FACE))
    protected = set(protected)
    if not protected <= set(range(1, face_count + 1)):
        raise ValueError("Post-cut protected faces do not belong to the current selected solid.")
    if not all(analyzer(shape, exact).IsValid() for exact in (False, True)):
        raise ValueError("The actual ownership-cut solid is not native ordinary and exact valid.")
    progress("reconstruction-postcut-stock", bodyIndex=body_index, protectedFaceCount=len(protected))
    evidence = {"bodyIndex": body_index, "accepted": False, "protectedFaceCount": len(protected), "passes": []}
    try:
        baseline = _stock_measurement(shape, directory, "postcut-initial", protected, classify_supports=False)
    except NATIVE_ERRORS as error:
        evidence["passes"].append({"pass": "postcut-initial", "reason": str(error) or type(error).__name__})
        return None, evidence
    evidence["passes"].append(_stock_record(baseline, "postcut-initial"))
    current = StockNeighborhood(shape, baseline, {i: i for i in range(1, face_count + 1)},
                                set(), set(), protected, protected)
    edits, rejected = [], []
    if not baseline.clear:
        def measure(candidate, name, locks):
            snapshot = _stock_measurement(candidate, directory, name, locks, classify_supports=False)
            snapshot.report["donorTrial"] = name
            return snapshot

        current, edits, rejected = recover_stock_neighborhoods(
            current, body_index, measure, retain_trim_geometry=True)
    qualified, snapshot = current.shape, current.snapshot
    if natural_material_cut and not snapshot.clear:
        from reconstruction_postcut_same_support import recover_postcut_internal_seams
        qualified, snapshot, joined, refused = recover_postcut_internal_seams(
            qualified, snapshot, current.locked, measure, body_index)
        edits.extend(joined)
        rejected.extend(refused)
    evidence["boundaryNeighborhoods"] = {"acceptedEdits": edits, "rejections": rejected}
    evidence["finalReadback"] = _stock_record(snapshot, "postcut-final")
    if not snapshot.clear:
        return None, evidence
    try:
        actual = snapshot.shape
        count, normalized = verify_selected_exchange(qualified, actual, metrics(qualified), metrics(actual),
                                                     f"post-cut selected body {body_index}")
    except NATIVE_ERRORS as error:
        evidence["finalReadback"]["transportIssues"] = [*evidence["finalReadback"]["transportIssues"],
                                                       str(error) or type(error).__name__]
        return None, evidence
    evidence.update(accepted=True, verification={"matchedToleranceEntities": count, "normalizedPointEdges": normalized})
    return qualified, evidence


def _native_protected(report):
    return (report["nativeTolerancesPreserved"] and report["sourceVerticesPreserved"]
            and report["protectedTrimGeometryPreserved"] and report["protectedSupportGeometryPreserved"]
            and report["signedVolumeMm3"] > 0)


def _final_verification(candidate, snapshot, native, splits=()):
    if not _native_protected(native) or not (native["standard"] and native["exact"]) or not snapshot.clear:
        return None
    try:
        observed = snapshot.shape
        count, normalized = verify_selected_exchange(candidate, observed, metrics(candidate), metrics(observed),
                                                     f"selected body {native['bodyIndex']}")
        split_report = verify_exchange_splits(candidate, observed, splits) if splits else None
    except NATIVE_ERRORS as exc:
        snapshot.report["transportIssues"].append(str(exc) or type(exc).__name__)
        return None
    return {"matchedToleranceEntities": count, "normalizedPointEdges": normalized, "subdivision": split_report}


def _changed_faces(report):
    return ({face for edge in report["reconstructedEdges"] for face in edge["incidentFaceIndices"]}
            | {support["faceIndex"] for support in report["reconstructedSupports"]})


def _reference_changes(report, indices):
    if "referenceFaceIndexMap" not in report:
        return {}
    forward = report["referenceFaceIndexMap"]
    return {"sourceChangedFaceIndices": sorted(set(report["sourceChangedFaceIndices"])
                                               | {i for i, j in forward.items() if j in indices}),
            "candidateChangedFaceIndices": sorted(set(report["candidateChangedFaceIndices"]) | indices)}


def _changes_from_attempt(initial, attempt):
    trials = (initial, attempt)
    return {
        **attempt,
        "sourceStandard": initial["sourceStandard"],
        "sourceExact": initial["sourceExact"],
        "sourceFailedFaceCount": initial["sourceFailedFaceCount"],
        "sourceSignedVolumeMm3": initial["sourceSignedVolumeMm3"],
        "adaptiveSourceSignedVolume": initial["adaptiveSourceSignedVolume"],
        "sourceBoundsMm": initial["sourceBoundsMm"],
        **{key: initial[key] for key in ("referenceStrips", "referenceUnions", "effectiveProtectedFaceIndices",
                                         "effectiveProtectedSupportFaceIndices", "referenceFaceIndexMap",
                                         "referenceGeneratedFaceLineage") if key in initial},
        **_reference_changes(initial, _changed_faces(attempt)),
        "modifiedEdgeIndices": sorted({i for row in trials for i in row["modifiedEdgeIndices"]}),
        "modifiedFaceIndices": sorted({i for row in trials for i in row["modifiedFaceIndices"]}),
        "reconstructedEdges": [i for row in trials for i in row["reconstructedEdges"]],
        "reconstructedSupports": [i for row in trials for i in row["reconstructedSupports"]],
        "updatedTrims": [i for row in trials for i in row["updatedTrims"]],
        "maxEdgeDisplacementMm": max(row["maxEdgeDisplacementMm"] for row in trials),
    }


def _receiver_targets(snapshot):
    return {row["edgeIndex"]: row["fitTargetMm"] for row in snapshot.failures
            if row["category"] in {"trim-projection", "common-curve-or-support", "projection-unresolved"}}


def _continue_finite_supports(candidate, snapshot, protected):
    applied, rejected = [], []
    for row in snapshot.failures:
        if (row["category"] not in {"common-curve-or-support", "projection-unresolved"}
                or len(row["incidentFaceIndices"]) != 2 or protected.intersection(row["incidentFaceIndices"])):
            continue
        edges, faces = indexed(candidate, TopAbs_EDGE), indexed(candidate, TopAbs_FACE)
        i = row["edgeIndex"]
        edge = TopoDS.Edge(edges.FindKey(i).Oriented(TopAbs_FORWARD))
        try:
            trims = [Trim.from_face(j, edge, TopoDS.Face(faces.FindKey(j))) for j in row["incidentFaceIndices"]]
            if not has_finite_support_witness(edge, trims):
                continue
            candidate, receipt = continue_support_boundary(candidate, i, sorted(protected),
                                                           fit_mm=min(row["fitTargetMm"], 5e-8))
        except NATIVE_ERRORS as exc:
            rejected.append({"edgeIndex": i, "reason": str(exc) or type(exc).__name__})
            continue
        applied.append(receipt)
    return candidate, applied, rejected


def _with_extensions(native, extensions):
    if not extensions:
        return native
    added_edges = [{"edgeIndex": row["edgeIndex"], "incidentFaceIndices": row["incidentFaceIndices"],
                    "method": "bounded-finite-support-continuation",
                    "sampledDisplacementMm": row["transverse"]["maxPointwiseDisplacementMm"],
                    "maxIncidentDeviationMm": row["transverse"]["maxCurveOnSurfaceMm"]}
                   for row in extensions]
    added_supports = [{"faceIndex": face["faceIndex"], "method": "bounded-finite-support-continuation",
                       "boundaryEdgeIndices": [row["edgeIndex"]]}
                      for row in extensions for face in row["faces"]]
    return {**native, "modifiedEdgeIndices": sorted(set(native["modifiedEdgeIndices"]) |
                                                    {row["edgeIndex"] for row in added_edges}),
            "modifiedFaceIndices": sorted(set(native["modifiedFaceIndices"]) |
                                          {i for row in added_edges for i in row["incidentFaceIndices"]}),
            "reconstructedEdges": native["reconstructedEdges"] + added_edges,
            "reconstructedSupports": native["reconstructedSupports"] + added_supports,
            **_reference_changes(native, {i for row in added_edges for i in row["incidentFaceIndices"]}),
            "maxEdgeDisplacementMm": max(native["maxEdgeDisplacementMm"],
                                         *(row["sampledDisplacementMm"] for row in added_edges))}


def _segment_exchange(candidate, snapshot, protected):
    """Subdivide only an independently located residual with a measured support margin."""
    targets = [ExchangeSplitTarget(row["edgeIndex"], tuple(row["incidentFaceIndices"]), row["fitTargetMm"])
               for row in snapshot.failures if row["category"] == "trim-projection"]
    if not targets:
        return None, [], []
    # Probe each distinct measured edge in the unchanged index space. An
    # unsupported closed edge, seam, or unresolved trim cannot hide others.
    applicable, ignored = [], []
    for target in targets:
        try:
            split_exchange_edges(candidate, (target,), sorted(protected))
            applicable.append(target)
        except NATIVE_ERRORS as exc:
            ignored.append({"edgeIndex": target.edge_index, "reason": str(exc) or type(exc).__name__})
    if not applicable:
        return None, [], ignored
    try:
        replacement, proofs = split_exchange_edges(candidate, applicable, sorted(protected))
    except NATIVE_ERRORS as exc:
        ignored.append({"reason": str(exc) or type(exc).__name__})
        return None, [], ignored
    return replacement, proofs, ignored


def _regressions(before, after):
    prior_growth = {(item["kind"], item["index"]) for item in before.report["toleranceIncreases"]}
    new_growth = [item for item in after.report["toleranceIncreases"]
                  if (item["kind"], item["index"]) not in prior_growth]
    prior_traces = {row["edgeIndex"] for row in before.report["displacedTraces"]}
    new_drift = [row for row in after.report["displacedTraces"]
                 if row["edgeIndex"] not in prior_traces]
    return {
        "newDisplacedTraces": new_drift,
        "newFailedFaceIndices": sorted(set(after.report["failedFaceIndices"]) - set(before.report["failedFaceIndices"])),
        "newOrdinaryFailure": before.report["standard"] and not after.report["standard"],
        "unmatchedReceiverTopology": "receiverOnlyFailedFaceIndices" in after.report,
        "newTransportIssues": sorted(set(after.report["transportIssues"]) - set(before.report["transportIssues"])),
        "newToleranceIncreases": new_growth,
    }


def _after_initial_native(staged, native, index, protected, locked, folder):
    evidence = {"passes": [], "accepted": False, "target": "default AP214 STEP readback"}
    native["stockExchange"] = evidence
    if not _native_protected(native):
        raise ReconstructionError("The native trial did not retain the source anchors, tolerances or protected faces.",
                                  {"schemaVersion": 1, "lengthUnit": "mm", "bodies": [native]})
    progress("reconstruction-stock-baseline", bodyIndex=index)
    try:
        baseline = _stock_measurement(staged, folder, "initial", locked)
    except NATIVE_ERRORS as exc:
        evidence["passes"].append({"pass": "initial", "reason": str(exc) or type(exc).__name__})
        return None, native
    verified = _final_verification(staged, baseline, native)
    evidence["passes"].append(_stock_record(baseline, "initial"))
    if verified is not None:
        evidence.update(accepted=True, verification=verified)
        return staged, native

    if "receiverOnlyFailedFaceIndices" in baseline.report:
        from reconstruction_stock_chart_recovery import recover_exchange_chart

        reconditioned, indexed_readback, chart_attempts = recover_exchange_chart(
            staged, baseline, protected,
            lambda shape, name: _stock_measurement(shape, folder, name, locked))
        if chart_attempts:
            evidence["chartRecovery"] = chart_attempts
        if reconditioned is not None:
            staged, baseline = reconditioned, indexed_readback
            evidence["passes"].append(_stock_record(baseline, "preserved-stock-chart"))
            verified = _final_verification(staged, baseline, native)
            if verified is not None:
                evidence.update(accepted=True, verification=verified)
                return staged, native

    targets = _receiver_targets(baseline)
    if not targets:
        return _recover_stock_neighborhoods(staged, baseline, native, index, protected, locked, folder)
    final_report = native
    staged_splits, split_snapshot, split_native = staged, baseline, native
    progress("reconstruction-stock-guided-fit", bodyIndex=index, measuredEdges=len(targets),
             failedFaces=len(baseline.report["failedFaceIndices"]))
    try:
        guided, guide_report = trial_reconstruction(staged, protected, index, locked, fit_targets=targets)
        final_report = _changes_from_attempt(native, guide_report)
        final_report["stockExchange"] = evidence
        if not _native_protected(guide_report):
            raise BoundaryError("The guided trial did not retain its native boundaries.")
        refined = _stock_measurement(guided, folder, "guided", locked, baseline.failures)
    except NATIVE_ERRORS as exc:
        evidence["passes"].append({"pass": "guided", "reason": str(exc) or type(exc).__name__})
    else:
        regressions = _regressions(baseline, refined)
        verified = _final_verification(guided, refined, guide_report) if not any(regressions.values()) else None
        evidence["passes"].append({**_stock_record(refined, "guided"), "regressions": regressions})
        if verified is not None:
            evidence.update(accepted=True, verification=verified)
            return guided, final_report
        if not any(regressions.values()):
            staged_splits, split_snapshot, split_native = guided, refined, final_report

    # A failed broader fit stays private. Independently justified edits can
    # still use the last correspondence that did not gain a new failure.
    adjusted, extensions, extent_rejections = _continue_finite_supports(staged_splits, split_snapshot, locked)
    segmented, proofs, ignored = _segment_exchange(adjusted, split_snapshot, locked)
    if segmented is None and not extensions:
        if ignored or extent_rejections:
            evidence["fallbackRejections"] = {"subdivision": ignored, "finiteSupport": extent_rejections}
        return _recover_stock_neighborhoods(staged_splits, split_snapshot, split_native,
                                             index, protected, locked, folder)
    if segmented is None:
        segmented = adjusted
    progress("reconstruction-stock-local-fallbacks", bodyIndex=index,
             supportContinuations=len(extensions), splitEdges=len(proofs))
    try:
        segmented_readback = _stock_measurement(segmented, folder, "local-fallbacks", locked)
    except NATIVE_ERRORS as exc:
        evidence["passes"].append({"pass": "local-fallbacks", "reason": str(exc) or type(exc).__name__,
                                   "supportContinuations": extensions, "splitProofs": proofs})
        return _recover_stock_neighborhoods(staged_splits, split_snapshot, split_native,
                                             index, protected, locked, folder)
    segmented_report = {**_with_extensions(split_native, extensions),
                        "standard": analyzer(segmented, False).IsValid(),
                        "exact": analyzer(segmented, True).IsValid(), "stockExchange": evidence}
    regressions = _regressions(split_snapshot, segmented_readback)
    verified = (_final_verification(segmented, segmented_readback, segmented_report, proofs)
                if not any(regressions.values()) else None)
    evidence["passes"].append({**_stock_record(segmented_readback, "local-fallbacks"), "regressions": regressions,
                               "supportContinuations": extensions, "splitProofs": proofs,
                               "skipped": {"subdivision": ignored, "finiteSupport": extent_rejections}})
    if verified is None:
        if not any(regressions.values()) and segmented_report["standard"] and segmented_report["exact"]:
            recovered, report = _recover_stock_neighborhoods(segmented, segmented_readback, segmented_report,
                                                               index, protected, locked, folder, proofs)
            if recovered is not None:
                return recovered, report
        return _recover_stock_neighborhoods(staged_splits, split_snapshot, split_native,
                                             index, protected, locked, folder)
    evidence.update(accepted=True, verification=verified)
    return segmented, segmented_report



def _recover_stock_neighborhoods(staged, snapshot, native, index, protected, locked, folder, splits=()):
    from reconstruction_stock_neighborhood import StockNeighborhood, recover_stock_neighborhoods

    evidence = native["stockExchange"]
    source_faces = native.get("referenceFaceIndexMap", {
        i: i for i in range(1, len(subshapes(staged, TopAbs_FACE)) + 1)})
    changed_source = set(native["sourceChangedFaceIndices"] if "sourceChangedFaceIndices" in native else _changed_faces(native))
    changed_current = set(native["candidateChangedFaceIndices"] if "candidateChangedFaceIndices" in native else _changed_faces(native))
    current = StockNeighborhood(staged, snapshot, source_faces, changed_source, changed_current, protected, locked,
                                native.get("referenceGeneratedFaceLineage", {}))
    result, accepted, rejected = recover_stock_neighborhoods(
        current, index, lambda shape, name, locked: _stock_measurement(shape, folder, name, locked))
    evidence.setdefault("boundaryNeighborhoods", []).append({"acceptedEdits": accepted,
                                                              "rejections": rejected,
                                                              "finalReadback": result.snapshot.report})
    if not accepted:
        return None, native

    shape = result.shape
    values = metrics(shape)
    changed_edges = [e["edit"] for e in accepted]
    report = {**native, "standard": analyzer(shape, False).IsValid(), "exact": analyzer(shape, True).IsValid(),
              "referenceFaceIndexMap": result.source_faces, "sourceChangedFaceIndices": sorted(result.changed_source),
              "candidateChangedFaceIndices": sorted(result.changed_current),
              "referenceGeneratedFaceLineage": result.generated_faces,
              "effectiveProtectedFaceIndices": sorted(result.protected),
              "effectiveProtectedSupportFaceIndices": sorted(result.locked),
              "signedVolumeMm3": values.volume, "boundsMm": values.box,
              "reconstructedEdges": [*native["reconstructedEdges"], *changed_edges],
              "reconstructedSupports": [*native["reconstructedSupports"],
                                        *(edit for edit in changed_edges if "newFaceIndex" in edit)],
              "maxEdgeDisplacementMm": max(native["maxEdgeDisplacementMm"],
                                           *(edit.get("physicalEdgeDriftMm", 0.) for edit in changed_edges))}
    verified = _final_verification(shape, result.snapshot, report, splits)
    if verified is None:
        return None, report
    evidence.update(accepted=True, verification=verified)
    return shape, report


def _prepare_native(source, index, protected, locked, rows, unions):
    locked = set(locked) | protected
    staged, native = trial_reconstruction(source, protected, index, locked)
    if rows or unions:
        try:
            if not native["nativeAccepted"] or not _native_protected(native):
                raise BoundaryError("An approved reference edit requires a verified native solid before exchange.")
            return apply_reference_edits(staged, native, source, protected, locked, rows, unions, _changed_faces(native))
        except NATIVE_ERRORS as exc:
            native["referenceEditRejection"] = str(exc) or type(exc).__name__
            return None, native, protected, locked
    return staged, native, protected, locked


def _rebuild_selected(shapes, protection, support_protection, reference_gaps, reference_unions, *, stock):
    if not shapes:
        raise ValueError("Select native solid occurrences for reconstruction.")
    protection, support_protection = protection or {}, support_protection or {}
    reference_gaps, reference_unions = reference_gaps or {}, reference_unions or {}
    if (protection.keys() | support_protection.keys() | reference_gaps.keys() | reference_unions.keys()) - shapes.keys():
        raise ValueError("Protect faces only on selected occurrences.")
    evidence = {"schemaVersion": 1, "lengthUnit": "mm", "reference": "xde-occurrence-face-edge-1-based", "bodies": []}
    candidates = {}
    for index, source in shapes.items():
        progress("cad-reconstruction-body", bodyIndex=index)
        try:
            candidate, report, protected, locked = _prepare_native(
                source, index, set(protection.get(index, ())), support_protection.get(index, ()),
                reference_gaps.get(index, ()), reference_unions.get(index, ()),
            )
            if candidate is not None:
                if stock:
                    with TemporaryDirectory(prefix=f"thermal-stock-{index}-") as directory:
                        candidate, report = _after_initial_native(candidate, report, index, protected, locked, Path(directory))
                elif not report["nativeAccepted"] or not _native_protected(report):
                    candidate = None
        except ReconstructionError as exc:
            evidence["bodies"].extend(exc.geometry_details["cadReconstruction"]["bodies"])
            continue
        except NATIVE_ERRORS as exc:
            evidence["bodies"].append({"bodyIndex": index, "reason": str(exc) or type(exc).__name__})
            continue
        evidence["bodies"].append(report)
        if candidate is not None:
            candidates[index] = candidate
    if len(candidates) != len(shapes):
        reason = ("The selected native geometry could not be verified by independent default STEP readback." if stock
                  else "The selected geometry did not pass ordinary and exact native reconstruction.")
        raise ReconstructionError(reason, evidence)
    return candidates, evidence


def rebuild_selected_native(shapes, *, protection=None, support_protection=None, reference_gaps=None, reference_unions=None):
    """Prepare private exact native solids for authorized material edits before export."""
    return _rebuild_selected(shapes, protection, support_protection, reference_gaps, reference_unions, stock=False)


def rebuild_selected_stock(shapes, *, protection=None, support_protection=None, reference_gaps=None, reference_unions=None):
    """Return only occurrences whose fresh donor passed every independent STEP gate."""
    return _rebuild_selected(shapes, protection, support_protection, reference_gaps, reference_unions, stock=True)
