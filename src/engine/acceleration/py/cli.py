#!/usr/bin/env python3
"""Offline train / validate / infer CLI; invoked outside Electron's main thread.

python -I -B cli.py train --manifest training.json --model-dir output --output result.json
python -I -B cli.py validate --manifest heldout.json --model-dir output --output result.json
python -I -B cli.py infer --target target.json --model-dir output --output prediction.json
"""
from pathlib import Path
import argparse
import json
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import (np, check_snapshot, digest_file, event, identity, load_manifest, metrics, read_json,
                    threshold_pass, write_json)
import neural_field
import pod


def load_model(directory):
    directory = Path(directory).resolve(strict=True)
    model_file, weight_file = directory / "model.json", directory / "weights.npz"
    model = read_json(model_file)
    if model.get("schemaVersion") != 1 or model.get("kind") not in ("pod", "neural-field"):
        raise ValueError("Unsupported model artifact.")
    if digest_file(weight_file) != model.get("weightsSha256"):
        raise ValueError("Model weights hash mismatch; refusing altered model.")
    with np.load(weight_file, allow_pickle=False) as archive:
        arrays = {key: archive[key] for key in archive.files}
    if any(not np.all(np.isfinite(a)) for a in arrays.values()):
        raise ValueError("Model weights contain nonfinite values.")
    return model, arrays, digest_file(model_file)


def backend(model):
    return pod if model["kind"] == "pod" else neural_field


def evaluate(model, arrays, sha, samples, manifest):
    rows = []
    training_hashes = set(model["trainingSampleHashes"])
    training_groups = set(model["trainingGroups"])
    if manifest.get("groupBy", "trajectoryId") != model["groupBy"]:
        raise ValueError("Validation grouping cannot change after training.")
    if training_groups & set(manifest["validationGroups"]):
        raise ValueError("Validation trajectory/family overlaps the model's training groups.")
    if training_hashes & {r["sha256"] for r in manifest["datasetEntries"] if r["split"] == "validation"}:
        raise ValueError("A validation sample was used to train this model.")
    for sample in samples:
        event("validation-sample", sample=sample.get("id", "unknown"))
        out_of_domain = backend(model).reasons(sample, model)
        # A mismatched POD grid is not a well-defined field comparison.
        if model["kind"] == "pod" and any("mesh" in reason.lower() for reason in out_of_domain):
            rows.append({"id": sample.get("id", "unknown"), "metrics": {}, "outOfDomain": out_of_domain})
            continue
        prediction = backend(model).infer(sample, model, arrays, sha)
        rows.append({"id": sample.get("id", "unknown"), "metrics": metrics(prediction, sample, model["fieldNames"]), "outOfDomain": out_of_domain})
    passed, reasons = threshold_pass(rows, model["validationThresholds"], model["fieldNames"])
    for row in rows:
        if row["outOfDomain"]:
            reasons.append(f"{row['id']}: validation query lies outside declared model applicability.")
            passed = False
    return {"schemaVersion": 1, "id": "validation-" + manifest["datasetHash"][:16], "modelSha256": sha,
            "datasetHash": manifest["datasetHash"], "trainingDatasetHash": model["datasetHash"],
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "passed": passed,
            "reasons": reasons, "thresholds": model["validationThresholds"], "samples": rows,
            "groupBy": model["groupBy"], "trainingGroups": model["trainingGroups"], "validationGroups": manifest["validationGroups"],
            "scope": "Held-out field errors only; subsequent CFD conservation and terminal metrics are required."}


def train(args):
    manifest, samples = load_manifest(args.manifest)
    directory = Path(args.model_dir).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    if any(directory.iterdir()):
        raise ValueError("Training output must be a new empty directory; published versions are immutable.")
    event("training-start", kind=manifest["kind"], train=len(samples["train"]), validation=len(samples["validation"]))
    started = time.perf_counter()
    model, arrays = backend(manifest).train(manifest, samples["train"])
    np.savez_compressed(directory / "weights.npz", **arrays)
    model["weightsSha256"] = digest_file(directory / "weights.npz")
    model["trainingSeconds"] = time.perf_counter() - started
    write_json(directory / "model.json", model)
    sha = digest_file(directory / "model.json")
    validation = evaluate(model, arrays, sha, samples["validation"], manifest)
    write_json(directory / "validation.json", validation)
    write_json(directory / "dataset-provenance.json", {"schemaVersion": 1, "datasetHash": manifest["datasetHash"], "samples": manifest["datasetEntries"]})
    result = {"schemaVersion": 1, "modelId": model["modelId"], "version": model["version"], "kind": model["kind"],
              "status": "validated" if validation["passed"] else "trained", "modelSha256": sha, "weightsSha256": model["weightsSha256"],
              "datasetHash": model["datasetHash"], "validation": validation, "trainingSeconds": model["trainingSeconds"]}
    write_json(args.output, result)
    event("training-finished", status=result["status"], seconds=result["trainingSeconds"])


def validate(args):
    model, arrays, sha = load_model(args.model_dir)
    manifest, samples = load_manifest(args.manifest)
    if manifest["fieldNames"] != model["fieldNames"] or manifest["parameterNames"] != model["parameterNames"]:
        raise ValueError("Validation fields/parameters must match the trained model.")
    result = evaluate(model, arrays, sha, samples["validation"], manifest)
    write_json(args.output, result)
    event("validation-finished", passed=result["passed"], samples=len(result["samples"]))


def infer(args):
    model, arrays, sha = load_model(args.model_dir)
    validation = read_json(args.validation or Path(args.model_dir) / "validation.json")
    if validation.get("passed") is not True or validation.get("modelSha256") != sha or validation.get("trainingDatasetHash") != model["datasetHash"]:
        raise ValueError("Model has no passing independent validation bound to these weights; use standard initialization.")
    sample = check_snapshot(read_json(args.target))
    reasons = backend(model).reasons(sample, model)
    if reasons:
        write_json(args.output, {"schemaVersion": 1, "accepted": False, "fallback": "standard", "reasons": reasons})
        event("inference-rejected", reasons=reasons)
        return
    started = time.perf_counter()
    prediction = backend(model).infer(sample, model, arrays, sha)
    prediction["provenance"]["validationId"] = validation["id"]
    prediction["quality"] = {"validated": True, "validationId": validation["id"], "inferenceSeconds": time.perf_counter() - started,
                             "requiresFullOrderCorrection": True, "architecture": model["architecture"]}
    write_json(args.output, prediction)
    event("inference-finished", seconds=prediction["quality"]["inferenceSeconds"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("train", "validate", "infer"))
    parser.add_argument("--manifest")
    parser.add_argument("--target")
    parser.add_argument("--validation")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    if args.operation in ("train", "validate") and not args.manifest:
        parser.error("--manifest is required")
    if args.operation == "infer" and not args.target:
        parser.error("--target is required")
    try:
        {"train": train, "validate": validate, "infer": infer}[args.operation](args)
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
        raise SystemExit(2) from error


if __name__ == "__main__":
    main()
