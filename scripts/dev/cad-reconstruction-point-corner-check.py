"""Exercise physical recovery of a false point edge against a fresh STEP reader."""
import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BinTools import BinTools
from OCP.TopoDS import TopoDS_Shape

from reconstruction_stock import _stock_measurement
from reconstruction_stock_neighborhood import _choice_is_improvement
from reconstruction_stock_point_corner import (
    point_corners, rebuild_measured_point_corner, split_point_corner_residual, verify_point_corner_exchange,
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--source-sha256", required=True)
    parser.add_argument("--protected-trim", action="append", type=int, default=[])
    parser.add_argument("--protected-support", action="append", type=int, default=[])
    parser.add_argument("--report", required=True, type=Path)
    opts = parser.parse_args()
    assert hashlib.sha256(opts.source.read_bytes()).hexdigest() == opts.source_sha256
    source = TopoDS_Shape()
    assert BinTools.Read_s(source, str(opts.source))
    protected = set(opts.protected_trim)
    locked = protected | set(opts.protected_support)
    definition, = [corner for corner in point_corners(source, protected) if corner.face not in locked]
    assert definition not in list(point_corners(source, protected | {definition.face}))
    assert definition not in list(point_corners(source, protected | {definition.retained_face}))

    with TemporaryDirectory(prefix="thermal-point-corner-test-") as folder:
        path = Path(folder)
        baseline = _stock_measurement(source, path, "source", locked)
        shape, receipt = rebuild_measured_point_corner(source, definition)

        def inspect(name):
            received = _stock_measurement(shape, path, name, {receipt["faceIndexMap"][i] for i in locked})
            return received, verify_point_corner_exchange(shape, received.shape, receipt)

        trial, edges = inspect("proved-physical-corner")
        if not all(row["localExactAndNoGrowth"] for row in edges):
            shape, receipt = split_point_corner_residual(shape, receipt, edges)
            trial, edges = inspect("exact-representations")
        assert edges and all(row["localExactAndNoGrowth"] for row in edges)
        receipt["freshEdgeProof"] = edges
        assert _choice_is_improvement(baseline, trial, receipt)

    opts.report.write_text(json.dumps({
        "sourceSha256": opts.source_sha256, "sourceFailures": len(baseline.failures),
        "receiverFailures": len(trial.failures), "nativeLineage": receipt,
        "freshShell": {"ordinary": trial.report["standard"], "exact": trial.report["exact"]},
        "auditedReceiverToleranceGrowthCount": len(trial.report["toleranceIncreases"]),
    }, indent=2) + "\n")
    print(f"Fresh reader verified {len(edges)} physical corner edges with no increased budget.")


if __name__ == "__main__":
    main()
