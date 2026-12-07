"""Measure a repair proposal that can keep the original solid boundaries."""

from collections import Counter
from contextlib import ExitStack
import math
from pathlib import Path

from OCP.Precision import Precision
from OCP.Standard import Standard_Failure

from assembly_step import inventory, read_step
from cad_validity import MAX_FACES, MAX_ISSUES, MAX_RELATIONS, inspect_body, require_source
from reconstruction_exterior_scope import bind_raw_exterior_edge, exterior_source_edges
from reconstruction_exterior_trims import exterior_trim_binding, reconstruct_exterior_guide_trims
from reconstruction_identity import gui_inventory, reconcile_products, require_reconstruction_evidence
from reconstruction_pcurve_fit import DEFAULT_DIVISOR, PROFILE_VERSION, target_for, validate_policy
from reconstruction_pcurve_trial import (
    permits_pcurve, require_exception, require_exception_rows, trial_native_validity, trial_record, trial_step_readback,
)
from reconstruction_step import StepProducts
from worker_progress import progress


MAX_TRIALS_PER_BODY = 64


def _fit_diagnostic(query, index, edge_index, observed):
    faces = query["faceIndices"]
    sides = []
    for face in faces:
        side = {"faceIndex": face, "fit": "not_run"}
        defect = observed.get(face)
        if defect:
            tolerance = defect["toleranceMm"]
            side.update(toleranceMm=tolerance, defaultTargetMm=target_for({"mode": "default"}, tolerance),
                        targetMm=validate_policy(query["target"], tolerance))
            if deviation := defect.get("deviation"):
                side["original"] = {key: deviation[key] for key in ("maxDeviationMm", "parameter", "pointMm")}
        sides.append(side)
    return {"profileVersion": PROFILE_VERSION, "confusionMm": Precision.Confusion_s(), "defaultDivisor": DEFAULT_DIVISOR,
            "bodyIndex": index, "edgeIndex": edge_index, "phase": "binding", "sides": sides}


def _measure_edge(step, record, name, report, locks, edge_index, candidates, source_edges, exception, fit_query, fit_plan):
    product, instance, _, _ = record
    index = report["bodyIndex"]
    targeted = [(face, observation) for edge, face, observation in candidates if edge == edge_index]
    selected = fit_query["faceIndices"] if fit_query else [row["faceIndex"] for row in fit_plan["targets"]] if fit_plan else None
    report_fit = _fit_diagnostic(fit_query, index, edge_index, dict(targeted)) if fit_query else None
    paired = len(selected) == 2 if selected is not None else True
    reason = ("The saved diagnosis must contain two failing non-seam coedges on the selected edge." if selected is None
              else "The identified face sides must match all failing non-seam relationships on the original edge.")
    rows, fits = [], []
    trial = trial_record(exception, targeted) if exception is not None else None
    if (len(targeted) == 2 if selected is None else [face for face, _ in targeted] == selected):
        try:
            if exception is not None and ([face for face, _ in targeted] != exception["faceIndices"] or
                                          list(instance.path) != exception["instancePath"]):
                raise ValueError("The native edge does not match the two authorized face-side records.")
            bound = []
            for face, observed in targeted:
                if (not fit_query and (edge_index in locks["edgeIndices"] or face in locks["faceIndices"]) and
                        not permits_pcurve(exception, index, edge_index, face)):
                    raise ValueError("The selected relation reaches an earlier protected edge or face.")
                before = observed.get("deviation", {}).get("maxDeviationMm")
                if observed["seam"] or before is None or before <= observed["toleranceMm"]:
                    raise ValueError(reason)
                if trial is None:
                    progress("cad-protection-measure-trim", bodyIndex=index, edgeIndex=edge_index, faceIndex=face)
                row = {"bodyIndex": index, "sourceName": name, "instancePath": list(instance.path),
                       **exterior_trim_binding(instance.shape, edge_index, face)}
                target = bind_raw_exterior_edge(step, instance, name, row, source_edges)
                bound.append(target)
                row["sourceStepEdgeEntity"] = target["sourceStepEdgeEntity"]
                rows.append(row)
            require_exception_rows(exception, rows, list(instance.path))
            if trial is not None:
                trial["sourceStepEdgeEntity"] = rows[0]["sourceStepEdgeEntity"]
            if report_fit:
                if list(instance.path) != fit_query["instancePath"]:
                    raise ValueError("The diagnostic does not identify the measured source occurrence.")
                report_fit.update(sourceStepEdgeEntity=rows[0]["sourceStepEdgeEntity"], phase="fit")
            sides = {side["faceIndex"]: side for side in trial["sides"]} if trial else None
            fit_sides = {side["faceIndex"]: side for side in report_fit["sides"]} if report_fit else None
            private, proof = reconstruct_exterior_guide_trims(
                instance.shape, rows, allow_paired=paired, trial_sides=sides,
                fit_query=fit_query["target"] if fit_query else None, fit_sides=fit_sides, fit_plan=fit_plan)
            for fit, (_, observed) in zip(proof["rows"], targeted, strict=True):
                if (fit["sourceToleranceMm"] != observed["toleranceMm"] or
                        not math.isclose(fit["sourceResidualMm"], observed["deviation"]["maxDeviationMm"], rel_tol=1e-6, abs_tol=1e-12)):
                    raise ValueError("The measured paired defect no longer matches the saved native diagnosis.")
                fits.append({"edgeIndex": edge_index, "faceIndex": fit["targetFaceIndex"],
                             "toleranceMm": fit["sourceToleranceMm"], "beforeMm": fit["sourceResidualMm"],
                             "fittedMm": fit["nativeResidualMm"]})
            if trial is not None:
                trial.update(phase="native_validity", native=trial_native_validity(private))
            if report_fit:
                report_fit.update(phase="native_validity", native=trial_native_validity(private))
                if proof["nativeStandard"]:
                    trial_step_readback(step, product, instance, private, bound, rows, report_fit, allow_paired=paired, fit_evidence=True)
            if not (proof["nativeStandard"] and proof["nativeExact"]):
                if trial is not None and proof["nativeStandard"]:
                    trial_step_readback(step, product, instance, private, bound, rows, trial)
                raise ValueError("The fitted trims do not restore exact validity of the complete native solid.")
            if trial is not None:
                trial["phase"] = "review_ready"
        except (ValueError, RuntimeError, TypeError, Standard_Failure) as error:
            reason = str(error) or type(error).__name__
            rows, fits = [], []
    if trial is not None:
        trial["fitStarted"] = any(side["fit"] != "not_run" for side in trial["sides"])
        if trial["fitStarted"] and trial["phase"] == "binding":
            trial["phase"] = "fit"
        if not fits:
            trial.setdefault("problem", reason[:600])
    if report_fit:
        if not fits:
            report_fit.setdefault("problem", reason[:600])
        # A diagnostic never returns writable rows. A proposal reruns with a bound fit plan and the prior locks.
        rows, fits = [], []
    other_reason = f"Outside the selected original edge {edge_index}."
    deferred = [{"edgeIndex": edge, "faceIndex": face, "reason": (reason if edge == edge_index else other_reason)[:320]}
                for edge, face, _ in candidates if edge != edge_index or not fits]
    before = report["failedFacesObserved"]
    return rows, {"bodyIndex": index, "fits": fits, "deferred": deferred,
                  "failedFacesBefore": before, "failedFacesAfter": 0 if fits else before}, trial, report_fit


def _measure_body(step, record, name, report, locks, paired_edge=None, exception=None, fit_query=None, fit_plan=None):
    product, instance, _, _ = record
    index = report["bodyIndex"]
    if not report["standard"] or not report["coverage"]["complete"]:
        raise ValueError(f"Body {index} needs a complete diagnosis and ordinary native validity for a trim proposal.")
    candidates = sorted((edge["edgeIndex"], face["faceIndex"], edge)
                        for face in report["faces"] for edge in face["edges"])
    sides = Counter(edge for edge, _, _ in candidates)
    source_edges = exterior_source_edges(step, product)
    edge = (fit_query or fit_plan or {}).get("edgeIndex", paired_edge)
    if edge is not None:
        return _measure_edge(step, record, name, report, locks, edge, candidates, source_edges, exception, fit_query, fit_plan)
    rows, deferred = [], []
    locked_faces, locked_edges = set(locks["faceIndices"]), set(locks["edgeIndices"])
    trials = 0
    for edge_index, face_index, observed in candidates:
        reason = None
        before = observed.get("deviation", {}).get("maxDeviationMm")
        if face_index in locked_faces or edge_index in locked_edges:
            reason = "Protected by an earlier source-bound review."
        elif sides[edge_index] > 1:
            reason = "Both face sides failed in the saved diagnosis."
        elif observed["seam"] or before is None or before <= observed["toleranceMm"]:
            reason = "No measured one-sided non-seam deviation above the native tolerance."
        elif trials >= MAX_TRIALS_PER_BODY:
            reason = "The one-sided fit measurement limit was reached."
        else:
            trials += 1
            progress("cad-protection-measure-trim", bodyIndex=index, edgeIndex=edge_index, faceIndex=face_index)
            try:
                row = {"bodyIndex": index, "sourceName": name, "instancePath": list(instance.path),
                       **exterior_trim_binding(instance.shape, edge_index, face_index)}
                binding = bind_raw_exterior_edge(step, instance, name, row, source_edges)
                row["sourceStepEdgeEntity"] = binding["sourceStepEdgeEntity"]
                _, trial = reconstruct_exterior_guide_trims(instance.shape, [row])
                fit, = trial["rows"]
                if not (fit["sourceToleranceMm"] == observed["toleranceMm"] and
                        math.isclose(fit["sourceResidualMm"], before, rel_tol=1e-6, abs_tol=1e-12)):
                    raise ValueError("The measured defect no longer matches the saved native diagnosis.")
                rows.append(row)
            except (ValueError, RuntimeError, TypeError, Standard_Failure) as error:
                reason = str(error) or type(error).__name__
        if reason:
            deferred.append({"edgeIndex": edge_index, "faceIndex": face_index, "reason": reason[:320]})

    failure_count = report["failedFacesObserved"]
    measurements = []
    if rows:
        trial_shape, proof = reconstruct_exterior_guide_trims(instance.shape, rows)
        budget = {"faces": MAX_FACES, "relations": MAX_RELATIONS, "issues": MAX_ISSUES}
        trial_report = inspect_body(trial_shape, "geometry", budget)
        failure_count = trial_report["failedFacesObserved"]
        original_failures = {(edge, face) for edge, face, _ in candidates}
        trial_failures = {(edge["edgeIndex"], face["faceIndex"])
                          for face in trial_report["faces"] for edge in face["edges"]}
        selected = {(row["edgeIndex"], row["targetFaceIndex"]) for row in rows}
        if (not trial_report["coverage"]["complete"] or
                trial_failures - original_failures or trial_failures & selected):
            raise ValueError(f"Body {index} could not verify complete local-fit coverage without new validity failures.")
        measurements = [
            {"edgeIndex": fit["edgeIndex"], "faceIndex": fit["targetFaceIndex"],
             "toleranceMm": fit["sourceToleranceMm"], "beforeMm": fit["sourceResidualMm"],
             "fittedMm": fit["nativeResidualMm"]} for fit in proof["rows"]
        ]
    return rows, {"bodyIndex": index, "fits": measurements, "deferred": deferred,
                  "failedFacesBefore": report["failedFacesObserved"], "failedFacesAfter": failure_count}, None, None


def measure(job, gmsh, load, length_unit):
    path = Path(job["file"])
    indices = job["bodyIndices"]
    locks = {row["bodyIndex"]: row for row in job["locks"]}
    source = require_source(str(path), job["sourceSha256"], length_unit)
    exception = job.get("pcurveException")
    fit_plan, fit_query = job.get("pcurveFit"), job.get("fitDiagnostic")
    if fit_query is not None:
        if (len(indices) != 1 or exception is not None or fit_plan is not None or
                not isinstance(fit_query, dict) or set(fit_query) != {"edgeIndex", "faceIndices", "instancePath", "target"} or
                type(fit_query["edgeIndex"]) is not int or fit_query["edgeIndex"] < 1):
            raise ValueError("Select one measured original edge for a read-only fit diagnostic.")
        faces = fit_query["faceIndices"]
        if (not isinstance(faces, list) or not 1 <= len(faces) <= 2 or
                any(type(face) is not int or face < 1 for face in faces) or faces != sorted(set(faces))):
            raise ValueError("Select one or two distinct original face sides on the measured edge.")
    gmsh.option.setNumber("General.NumThreads", 1)
    progress("cad-protection-source-inventory", bodyIndices=indices)
    reports = {row["bodyIndex"]: row for row in job["cadValidityEvidence"]["bodies"]}
    scope, measurements, trial, fit_diagnostic = [], [], None, None
    with ExitStack() as stack:
        step = StepProducts(stack.enter_context(path.open("rb")), stack)
        names, gui = gui_inventory(gmsh, load, str(path))
        require_exception(exception, source["sha256"], indices, job.get("pairedEdgeIndex"), len(gui))
        _, instances, _ = inventory(read_step(str(path)))
        records = reconcile_products(step.products, instances, gui, names, set(indices))
        require_reconstruction_evidence(job, source, indices, names, gui, records, exterior_scope=True)
        for index in indices:
            rows, measured, trial, fit_diagnostic = _measure_body(
                step, records[index], names[index], reports[index], locks[index], job.get("pairedEdgeIndex"),
                exception, fit_query, fit_plan)
            scope.extend(rows)
            measurements.append(measured)
    if require_source(str(path), job["sourceSha256"], length_unit) != source:
        raise ValueError("The source STEP changed during protection measurement.")
    return {"sourceSha256": source["sha256"], "rows": scope, "bodies": measurements,
            **({"trial": trial} if trial is not None else {}),
            **({"fitDiagnostic": fit_diagnostic} if fit_diagnostic is not None else {})}
