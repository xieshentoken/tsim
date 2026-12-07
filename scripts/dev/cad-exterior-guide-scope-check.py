"""Bind actual exterior trim approvals to measured native and original STEP data."""

import argparse
from contextlib import ExitStack
import hashlib
import json
import math
import os
from pathlib import Path
import sys

app = Path(__file__).resolve().parents[2]
sys.path[:0] = [os.environ["THERMAL_OCP_PYTHON_DIR"], str(app / "src" / "engine" / "cad")]

from OCP.TopLoc import TopLoc_Location
from OCP.gp import gp_Trsf, gp_Vec

from assembly_step import Instance, inventory, read_step
from reconstruction_exterior_scope import bind_raw_exterior_edges, validate_exterior_scope
from reconstruction_exterior_trims import exterior_trim_binding
from reconstruction_step import StepProducts


def no(action):
    try:
        action()
    except ValueError:
        return
    raise AssertionError("A forged outside or ambiguous trim scope should not bind.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("raw_evidence", type=Path)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("bindings", type=Path, nargs="+")
    args = parser.parse_args()
    evidence = json.loads(args.raw_evidence.read_text())
    with args.source.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    assert digest == evidence["sourceSha256"] and args.source.stat().st_size == evidence["sourceBytes"]
    selected = [int(i) for i in evidence["parts"]]
    assert len(selected) == len(args.bindings)
    measured = [json.loads(p.read_text())["binding"] for p in args.bindings]
    rows, records, names = [], {}, {}
    with ExitStack() as stack:
        step = StepProducts(stack.enter_context(args.source.open("rb")), stack)
        _, instances, _ = inventory(read_step(str(args.source)))
        assert len(instances) == len(step.products) == evidence["occurrences"]
        for index, bindings in zip(selected, measured, strict=True):
            part = evidence["parts"][str(index)]
            product, = (p for p in step.products if p.solid == part["namedSolidRecord"])
            instance, = (x for x in instances if x.path[-1].split(": ", 1)[-1] == product.name)
            records[index] = product, instance, None, None
            names[index] = product.name
            for measured_binding in bindings:
                native = exterior_trim_binding(instance.shape, measured_binding["edgeIndex"], measured_binding["targetFaceIndex"])
                for key in ("edgeIndex", "targetFaceIndex", "incidentFaceIndices"):
                    assert native[key] == measured_binding[key], (key, native, measured_binding)
                assert all(math.dist(a, b) <= 1e-9 for a, b in zip(native["endpointAnchorsMm"],
                                                                 measured_binding["endpointAnchorsMm"], strict=True))
                # The approval hashes the original direct STEP import, not a private
                # intermediate BinTools round trip of this mathematically same guide.
                original = part["edges"][str(native["edgeIndex"])]
                rows.append({"bodyIndex": index, "sourceName": product.name, "instancePath": list(instance.path),
                             "sourceStepEdgeEntity": original["edgeCurve"], **native})
        scope = {"schemaVersion": 1, "sourceSha256": digest, "rows": rows}
        protection = {"exteriorGuideTrims": scope}
        validate_exterior_scope(scope, digest, selected, protection)
        bound = bind_raw_exterior_edges(step, records, names, rows)
        assert len(bound) == 4
        wrong = {**rows[0], "sourceStepEdgeEntity": rows[1]["sourceStepEdgeEntity"]}
        no(lambda: bind_raw_exterior_edges(step, records, names, [wrong]))
        wrong = {**rows[0], "instancePath": rows[-1]["instancePath"]}
        no(lambda: bind_raw_exterior_edges(step, records, names, [wrong]))
        selected_row = rows[0]
        product, instance, *_ = records[selected_row["bodyIndex"]]
        placed = gp_Trsf()
        placed.SetTranslation(gp_Vec(10., 0., 0.))
        loc = TopLoc_Location(placed)
        displaced = Instance(instance.shape.Moved(loc), instance.path, instance.occurrences, loc)
        moved = {**records, selected_row["bodyIndex"]: (product, displaced, None, None)}
        no(lambda: bind_raw_exterior_edges(step, moved, names, [selected_row]))
        no(lambda: validate_exterior_scope(scope, "0" * 64, selected, protection))
        no(lambda: validate_exterior_scope(scope, digest, [*selected, max(selected) + 1], protection))
        ambiguous = {**scope, "rows": [{**rows[0], "targetFaceIndex": 100_000}, *rows[1:]]}
        no(lambda: validate_exterior_scope(ambiguous, digest, selected, protection))
    manifest = {"schemaVersion": 1, "sourceSha256": digest, "bodyIndices": selected, "protection": protection}
    with args.manifest.open("x") as out:
        json.dump(manifest, out, indent=2)
        out.write("\n")
    print("PASS all four frozen exterior edges matched their actual STEP products, known guide anchors, and both finite incident supports.")
    print("PASS mismatched source revision, occurrence, raw edge, unapproved bodies, differently placed products and wrong target face refused.")


if __name__ == "__main__":
    main()
