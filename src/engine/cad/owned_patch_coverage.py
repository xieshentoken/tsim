"""Stop open finite ownership components before expensive assembly repair.

Only reports returned by the current source-bound graft belong here. This is
not a cache reader and never upgrades a finite patch to engineering acceptance.
"""
import json
from pathlib import Path


REASON = ("A strictly negative overlap extending through a finite patch side has unverified continuation "
          "outside that patch. Samples and native centroids do not close that CAD component.")


def diagnostic_mode(job):
    mode = job.get("ownedPatchDiagnostics", "early")
    if mode not in ("early", "full"):
        raise ValueError("ownedPatchDiagnostics must be 'early' or 'full'.")
    return mode


def remaining_coverage(reports):
    open_reports = [report for report in reports
                    if report.get("contract") == "two-solid-source-ownership"
                    and report.get("componentEnclosed") is not True]
    return {
        "status": "open-components-remain" if open_reports else "proved-complete-within-selected-components",
        "openPatchReceipts": [report["receiptSha256"] for report in open_reports],
        "reason": REASON,
        "locators": [{"receiptSha256": report["receiptSha256"],
                      "sourceBodyIndices": report["sourceBodyIndices"],
                      "boundsMm": report["boundsMm"], "precision": "box",
                      "reason": "continuation-unverified-outside-finite-patch"}
                     for report in open_reports],
    }


def stop_before_assembly_repair(job, reports, source_sha, original, region_of_index, folder, progress):
    """Raise the existing structured worker failure, leaving full diagnosis explicit.

    The legacy seam failure count remains the number of observed final failures
    (zero here). diagnosticChecks marks that no final assembly seam check ran;
    neither that count nor the finite local checks imply a final seam pass.
    """
    mode = diagnostic_mode(job)
    coverage = remaining_coverage(reports)
    if mode == "full" or not coverage["openPatchReceipts"]:
        return
    from cad_two_solid_graft import OwnedPatchGraftError

    reason = "Skipped because finite ownership overlap coverage is already open. Request full diagnostics explicitly to run the assembly checks."
    not_run = lambda: {"status": "not-run", "reason": reason}
    path = Path(folder) / "owned-patches-coverage-blocked.json"
    summary = {
        "schemaVersion": 1, "contract": "two-solid-source-ownership", "sourceSha256": source_sha,
        "sourceBrepSha256": original["brepSha256"], "patches": reports,
        "bodyBindings": [{"sourceIndex": index, "region": name} for index, name in region_of_index.items()],
        "engineeringAccepted": False, "nativeBrep": not_run(), "originalNativeBrep": not_run(),
        "finalSeamFailureCount": 0, "finalSeamFailures": [],
        "remainingOverlapCoverage": coverage, "diagnosticStage": "finite-patch-coverage",
        "diagnosticMode": mode, "blockedBefore": "owned-assembly-native-repair",
        "diagnosticChecks": {name: not_run() for name in
                             ("finalSeams", "outsideMaterials", "fullSourceExact", "nativeSolidRepair")},
        "diagnosticFile": str(path),
    }
    path.write_text(json.dumps(summary, indent=2))
    progress("owned-patch-graft", status="blocked-open-components", patches=len(reports),
             openPatchReceipts=coverage["openPatchReceipts"], diagnosticFile=str(path),
             blockedBefore=summary["blockedBefore"])
    raise OwnedPatchGraftError(
        "Finite ownership overlap is not enclosed by the selected patches; assembly repair and engineering meshing were not started. "
        "Review the located patch boundaries or request full source diagnostics.", summary)
