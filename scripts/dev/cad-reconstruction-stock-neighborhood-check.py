"""Exercise the normal selected-solid stock repair on a frozen BREP occurrence.

The focused fixture may supply the original selected solid or an authorized
cut's descendant. Use the recorded native face indices for its protections.
The output is isolated evidence and a donor for independent custody checks.
"""
import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.BinTools import BinTools
from OCP.TopAbs import TopAbs_SOLID
from OCP.TopoDS import TopoDS_Shape

from assembly_step import inventory, metrics, read_step, subshapes
from cad_reconstruction import ReconstructionError
from cad_validity import analyzer
from reconstruction_identity import verify_selected_exchange
from reconstruction_stock import rebuild_selected_stock, write_stock_donor


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--source-sha256", required=True)
    parser.add_argument("--body-index", required=True, type=int)
    parser.add_argument("--protected-trim", action="append", type=int, default=[])
    parser.add_argument("--protected-support", action="append", type=int, default=[])
    parser.add_argument("--report", required=True, type=Path)
    opts = parser.parse_args()
    source = TopoDS_Shape()
    assert hashlib.sha256(opts.source.read_bytes()).hexdigest() == opts.source_sha256
    if opts.source.suffix.lower() == ".bin":
        assert BinTools.Read_s(source, str(opts.source))
    else:
        assert BRepTools.Read_s(source, str(opts.source), BRep_Builder())
    source, = subshapes(source, TopAbs_SOLID)
    try:
        shapes, receipt = rebuild_selected_stock(
            {opts.body_index: source}, protection={opts.body_index: set(opts.protected_trim)},
            support_protection={opts.body_index: set(opts.protected_support)})
    except ReconstructionError as error:
        evidence = {"sourceSha256": opts.source_sha256, "status": "blocked",
                    "reason": str(error), "stockReceipt": error.geometry_details["cadReconstruction"]}
        opts.report.write_text(json.dumps(evidence, indent=2) + "\n")
        raise
    candidate = shapes[opts.body_index]
    assert all(analyzer(candidate, exact).IsValid() for exact in (False, True))
    with TemporaryDirectory(prefix="thermal-stock-neighborhood-regression-") as path:
        donor = Path(path) / "private-selected-donor.step"
        write_stock_donor(candidate, donor)
        _, parts, _ = inventory(read_step(str(donor)))
        assert len(parts) == 1
        fresh = parts[0].shape
        assert all(analyzer(fresh, exact).IsValid() for exact in (False, True))
        matched, normalizations = verify_selected_exchange(
            candidate, fresh, metrics(candidate), metrics(fresh), "selected stock regression")
        output_hash = hashlib.sha256(donor.read_bytes()).hexdigest()
    evidence = {"sourceSha256": opts.source_sha256, "privateDonorSha256": output_hash,
                "matchedEntityCount": matched, "normalizedPointEdges": normalizations,
                "stockReceipt": receipt}
    opts.report.write_text(json.dumps(evidence, indent=2) + "\n")
    print(f"Verified one native and fresh exact donor with {matched} individually matched entities.")


if __name__ == "__main__":
    main()
