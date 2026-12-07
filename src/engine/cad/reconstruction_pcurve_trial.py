"""Verify an exact paired trim scope and record measurements from a private STEP exchange."""

from contextlib import ExitStack
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from OCP.TopAbs import TopAbs_FACE

from assembly_step import inventory, read_step, subshapes
from cad_validity import analyzer
from reconstruction_curves import NATIVE_ERRORS
from reconstruction_exterior_step import verify_exterior_trim_revision, write_exterior_trim_revision
from reconstruction_exterior_trims import verify_exterior_guide_readback
from reconstruction_step import StepProducts
from reconstruction_stock import write_stock_donor
from worker_progress import progress


def require_exception(guard, source_sha, indices, edge_index, body_count):
    if guard is None:
        return
    keys = {"sourceSha256", "bodyIndex", "instancePath", "edgeIndex", "faceIndices", "authorizationSha256", "protectedBodyPairs"}
    if (not isinstance(guard, dict) or set(guard) != keys or source_sha != guard["sourceSha256"] or
            type(guard["bodyIndex"]) is not int or indices != [guard["bodyIndex"]] or
            type(guard["edgeIndex"]) is not int or guard["edgeIndex"] != edge_index or edge_index < 1 or
            not isinstance(guard["authorizationSha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", guard["authorizationSha256"])):
        raise ValueError("The exception does not authorize the selected original edge and occurrence.")
    faces, path, pairs = (guard[k] for k in ("faceIndices", "instancePath", "protectedBodyPairs"))
    if (not isinstance(faces, list) or len(faces) != 2 or any(type(i) is not int or i < 1 for i in faces) or faces[0] >= faces[1] or
            not isinstance(path, list) or not path or any(not isinstance(p, str) or not p for p in path) or
            not isinstance(pairs, list) or len(pairs) > 64 or any(not isinstance(p, list) or len(p) != 2 or
                any(type(i) is not int or not 0 <= i < body_count for i in p) or p[0] >= p[1] or guard["bodyIndex"] not in p for p in pairs) or
            len(set(map(tuple, pairs))) != len(pairs)):
        raise ValueError("The parameter-curve exception or its protected neighbouring occurrences are invalid.")


def permits_pcurve(guard, body, edge, face):
    return guard is not None and (body, edge) == (guard["bodyIndex"], guard["edgeIndex"]) and face in guard["faceIndices"]


def require_exception_rows(guard, rows, instance_path):
    if guard is not None and (instance_path != guard["instancePath"] or len(rows) != 2 or
            sorted(row["targetFaceIndex"] for row in rows) != guard["faceIndices"] or
            any(row["instancePath"] != instance_path or not permits_pcurve(guard, row["bodyIndex"], row["edgeIndex"], row["targetFaceIndex"]) for row in rows)):
        raise ValueError("The native trim rows do not match the two authorized face-side writes.")


def trial_record(guard, targeted):
    issues = dict(targeted)
    sides = []
    for face in guard["faceIndices"]:
        side = {"faceIndex": face, "fit": "not_run"}
        issue = issues.get(face)
        if issue:
            side["toleranceMm"] = issue["toleranceMm"]
            if issue.get("deviation"):
                side.update(beforeMm=issue["deviation"]["maxDeviationMm"], witnessMm=issue["deviation"]["pointMm"])
        sides.append(side)
    return {"authorizationSha256": guard["authorizationSha256"], "phase": "binding", "fitStarted": False, "sides": sides}


def trial_native_validity(private):
    standard, exact = (analyzer(private, mode) for mode in (False, True))
    return {"standard": standard.IsValid(), "exact": exact.IsValid(), "failedFaceIndices": [
        i for i, face in enumerate(subshapes(private, TopAbs_FACE), 1) if not exact.IsValid(face)]}


def trial_step_readback(step, product, instance, private, bound, rows, trial, *, allow_paired=True, fit_evidence=False):
    """Keep locally fitted evidence even when the complete solid cannot be published."""
    trial["phase"] = "step_readback"
    progress("reconstruction-exterior-trim-readback", bodyIndex=rows[0]["bodyIndex"], selectedTrimCount=len(rows))
    try:
        with TemporaryDirectory(prefix="thermal-pcurve-trial-") as directory, ExitStack() as stack:
            donor_file, candidate = Path(directory) / "trim.step", Path(directory) / "diagnostic.step"
            write_stock_donor(private, donor_file)
            donor = StepProducts(stack.enter_context(donor_file.open("rb")), stack)
            with candidate.open("xb") as output:
                raw = write_exterior_trim_revision(step, output, [
                    (product, row, target["sourceStepTargetFaceEntity"], donor)
                    for row, target in zip(rows, bound, strict=True)], allow_paired=allow_paired)
            fresh_step = StepProducts(stack.enter_context(candidate.open("rb")), stack)
            verify_exterior_trim_revision(step, fresh_step, raw)
            _, fresh, _ = inventory(read_step(str(candidate)))
            matching = [item for item in fresh if item.path == instance.path and item.placement == instance.placement]
            if len(matching) != 1 or len(fresh) != len(step.products):
                raise ValueError("The diagnostic STEP could not identify the frozen occurrence uniquely.")
            shape = matching[0].shape
            proof = verify_exterior_guide_readback(instance.shape, private, shape, rows, allow_paired=allow_paired)
            validity = trial_native_validity(shape)
            trial["readback"] = {**{key: validity[key] for key in ("standard", "exact")},
                                 "transportPassed": proof["transportPassed"]}
            if fit_evidence:
                stock = proof["stock"]
                outside = proof["outsideTrimDrift"]
                trial["readback"].update(
                    failedFaceIndices=stock["failedFaceIndices"],
                    transportIssues=[description[:300] for description in stock["transportIssues"][:16]],
                    toleranceIncreaseCount=len(stock["toleranceIncreases"]),
                    outsideTrimDriftCount=len(outside), outsideTrimDrift=outside[:16],
                )
            by_face = {item["targetFaceIndex"]: item for item in proof["rows"]}
            for side in trial["sides"]:
                item = by_face[side["faceIndex"]]
                side["readback"] = {"residualMm": item["readbackResidualMm"], "receiverToleranceMm": item["readbackToleranceMm"],
                                    "passed": item["readbackTrimPassed"]}
                if fit_evidence and "readbackWitness" in item:
                    side["readback"]["witness"] = {
                        **item["readbackWitness"], "receiverEdgeIndex": item["receiverEdgeIndex"],
                        "receiverFaceIndex": item["receiverFaceIndex"],
                    }
    except (*NATIVE_ERRORS, OSError) as error:
        trial["problem"] = (str(error) or type(error).__name__)[:600]
