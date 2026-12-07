"""Measure inherited material labels against the source CAD at actual child centroids."""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.environ["THERMAL_NUMERIC_PYTHON_DIR"])
import numpy as np


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def audit(case, labels_path, report_path):
    assignment_path = case / "native-region-assignment.json"
    assignment = json.loads(assignment_path.read_text())
    report = json.loads(report_path.read_text())
    inherited_path = case / "inherited-labels.bin"
    volume_path = case / "native-volumes.bin"
    volumes = np.memmap(volume_path, dtype="<f8", mode="r")
    names = [r["name"] for r in assignment["regions"]]
    if (report["method"] != "native-centroid-cad-rays" or report["regionNames"] != names
            or report["sourceHash"] != assignment["sourceHash"]
            or report["bodyOrderSha256"] != assignment["cadClassificationEvidence"]["bodyOrderSha256"]
            or report["geometrySha256"] != assignment["geometrySha256"]
            or digest(case / "native-centres.bin") != report["geometrySha256"]
            or digest(labels_path) != report["labelsSha256"] or digest(inherited_path) != assignment["labelSha256"]
            or not (labels_path.stat().st_size == inherited_path.stat().st_size == len(volumes) == report["cells"] == assignment["cells"])):
        raise ValueError("The child CAD evidence does not match the source, native geometry and material labels.")
    inherited = np.memmap(inherited_path, dtype=np.uint8, mode="r")
    exact = np.memmap(labels_path, dtype=np.uint8, mode="r")
    if max(inherited.max(), exact.max()) >= len(names) or not np.isfinite(volumes).all() or not (volumes > 0).all():
        raise ValueError("Invalid material index or native cell volume.")
    volume_sha = digest(volume_path)
    measured = np.bincount(inherited, weights=volumes, minlength=len(names))*1e9
    if (assignment.get("nativeVolumesSha256", volume_sha) != volume_sha
            or not np.allclose(measured, [row["nativeMm3"] for row in assignment["regions"]], rtol=1e-11, atol=1e-9)):
        raise ValueError("Native child volumes differ from the measured region assignment.")
    mismatch = inherited != exact
    # Per-region disagreements are counted on both sides of a material transfer.
    gained = np.bincount(exact[mismatch], weights=volumes[mismatch], minlength=len(names))
    lost = np.bincount(inherited[mismatch], weights=volumes[mismatch], minlength=len(names))
    result = dict(status="measured", method="source-CAD-at-refined-native-centroids",
                  sourceSha256=report["sourceHash"], geometrySha256=report["geometrySha256"],
                  sourceLabelsSha256=report["labelsSha256"], inheritedLabelsSha256=assignment["labelSha256"],
                  nativeVolumesSha256=volume_sha, cells=len(exact), mismatchedCells=int(mismatch.sum()),
                  mismatchedVolumeMm3=float(volumes[mismatch].sum()*1e9),
                  perRegion=[dict(region=n, gainedMm3=float(g*1e9), lostMm3=float(l*1e9))
                             for n, g, l in zip(names, gained, lost)], physicalAdoption=False)
    assignment["childCentroidOwnershipAudit"] = result
    temporary = assignment_path.with_suffix(".tmp")
    temporary.write_text(json.dumps(assignment, indent=2))
    temporary.replace(assignment_path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", type=Path, required=True)
    parser.add_argument("--cad-labels", type=Path, required=True)
    parser.add_argument("--cad-report", type=Path, required=True)
    args = parser.parse_args()
    audit(args.case, args.cad_labels, args.cad_report)
