"""Versioned SI field exchange. No solver, network, pickle, or implicit training data."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time

# The application-owned numeric runtime is explicit, never discovered through CWD.
numeric = os.environ.get("THERMAL_NUMERIC_PYTHON_DIR")
if numeric:
    root = Path(numeric).resolve(strict=True)
    if not (root / "numpy" / "__init__.py").is_file():
        raise ValueError("The declared numeric runtime has no NumPy.")
    sys.path.insert(0, str(root))

import numpy as np
from native_evidence import verify_native

DIMENSIONS = {"T": "[0 0 0 1 0 0 0]", "U": "[0 1 -1 0 0 0 0]",
              "p": "[1 -1 -2 0 0 0 0]", "p_rgh": "[1 -1 -2 0 0 0 0]"}


def event(phase, **details):
    print("THERMAL_ACCELERATION_PROGRESS " + json.dumps({"phase": phase, "details": details}, allow_nan=False), flush=True)


def read_json(path):
    path = Path(path).resolve(strict=True)
    if not path.is_file() or path.stat().st_size > 1024 ** 3:
        raise ValueError("JSON input must be a regular file below 1 GiB.")
    with path.open(encoding="utf-8") as stream:
        return json.load(stream)


def write_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + ".partial")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False, indent=2)
        stream.write("\n")
    temporary.replace(path)


def digest_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def digest_json(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def finite_array(values, size, label):
    result = np.asarray(values, dtype=np.float64)
    if result.ndim != 1 or result.size != size or not np.all(np.isfinite(result)):
        raise ValueError(f"{label}: expected {size} finite flat values.")
    return result


def check_snapshot(sample, fields=(), training=False):
    if sample.get("schemaVersion") != 1:
        raise ValueError("Unsupported snapshot/target schema.")
    provenance = sample.get("provenance", sample)
    for key in ("meshHash", "physicsSignature", "geometrySignature"):
        if not isinstance(provenance.get(key), str) or not re.fullmatch(r"[a-f0-9]{64}", provenance[key]):
            raise ValueError(f"Missing {key}.")
    if training and sample.get("quality", {}).get("eligibleForTraining") is not True:
        raise ValueError("Training and validation only accept quality-qualified snapshots.")
    if training:
        quality = sample["quality"]
        checks = quality.get("checks", [])
        required = ("Converged", "Energy balance", "Mesh quality")
        physics_pass = all(any(c.get("name") == name and (c.get("status") == "pass" or (name == "Energy balance" and c.get("status") == "notApplicable")) for c in checks) for name in required)
        if (provenance.get("truth") != "full-order-openfoam" or quality.get("state") != "converged"
                or quality.get("grade") != "reference" or not checks or not physics_pass
                or any(c.get("status") not in ("pass", "notApplicable") or not isinstance(c.get("detail"), str) for c in checks)):
            raise ValueError("Only qualified full-order reference labels may train or validate a model.")
        if (provenance.get("timeKind") != "steady" or provenance.get("coordinateSystem") != "CAD-world-SI"
                or provenance.get("exchangeVersion") != "thermalsim-fields-v1"
                or not isinstance(provenance.get("iteration"), (int, float)) or not np.isfinite(provenance["iteration"])
                or provenance["iteration"] <= 0 or provenance.get("physicalTime") != provenance["iteration"]
                or not all(isinstance(provenance.get(key), str) and re.fullmatch(r"[a-f0-9]{64}", provenance[key]) for key in ("specHash", "caseInputsHash"))
                or not all(isinstance(provenance.get(key), str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", provenance[key]) for key in ("familyId", "trajectoryId"))):
            raise ValueError("Incomplete steady numerical snapshot provenance.")
    if not isinstance(sample.get("parameters"), dict):
        raise ValueError("Snapshot parameters are required.")
    for key, value in sample["parameters"].items():
        if not isinstance(value, (float, int)) or isinstance(value, bool) or not np.isfinite(value):
            raise ValueError(f"Parameter {key} is not finite.")
    regions = sample.get("regions")
    if not regions or len({r.get("name") for r in regions}) != len(regions):
        raise ValueError("Named, unique regions are required.")
    for region in regions:
        n = region.get("cellCount")
        if not isinstance(n, int) or n < 1 or region.get("kind") not in ("solid", "fluid"):
            raise ValueError("Invalid region cell count or kind.")
        finite_array(region.get("centersM"), 3 * n, "centersM")
        volumes = finite_array(region.get("volumesM3"), n, "volumesM3")
        if np.any(volumes <= 0):
            raise ValueError("Cell volumes must be positive.")
        for name in fields:
            if name != "T" and region["kind"] == "solid":
                continue
            f = region.get("fields", {}).get(name)
            components = 3 if name == "U" else 1
            if not f or f.get("components") != components or f.get("dimensions") != DIMENSIONS[name]:
                raise ValueError(f"{region['name']}/{name}: missing field or non-SI dimensions.")
            values = finite_array(f.get("values"), n * components, name)
            if name in ("T", "p") and np.any(values <= 0):
                raise ValueError(f"{name} must be positive in SI reference labels.")
    return sample


def identity(sample, key):
    return sample.get("provenance", sample).get(key)


def grid_fingerprint(sample):
    return digest_json([{k: r[k] for k in ("name", "kind", "cellCount", "centersM", "volumesM3")} for r in sample["regions"]])


def parameters(sample, names):
    try:
        return np.asarray([sample["parameters"][n] for n in names], dtype=float)
    except KeyError as error:
        raise ValueError(f"Missing model parameter {error}.") from error


def reference(sample, region, field, config):
    n = region["cellCount"] * (3 if field == "U" else 1)
    value = np.zeros(n)
    if field == "T" and config.get("temperatureParameter"):
        name = config["temperatureParameter"]
        if name not in sample["parameters"]:
            raise ValueError(f"Reference temperature parameter '{name}' is missing.")
        value += sample["parameters"][name] + (273.15 if config.get("temperatureUnit", "K") == "C" else 0)
    if field in config.get("liftingFields", []):
        lifting = region.get("lifting", {}).get(field)
        if lifting is None:
            raise ValueError(f"Explicit boundary lifting missing for {region['name']}/{field}.")
        value += finite_array(lifting, n, "lifting")
    return value


def layout_for(sample, fields):
    layout, offset = [], 0
    for region in sample["regions"]:
        for name in fields:
            if name != "T" and region["kind"] == "solid":
                continue
            components = 3 if name == "U" else 1
            size = components * region["cellCount"]
            layout.append({"region": region["name"], "kind": region["kind"], "field": name,
                           "components": components, "dimensions": DIMENSIONS[name],
                           "start": offset, "stop": offset + size})
            offset += size
    return layout


def vector(sample, layout, ref):
    by_name = {r["name"]: r for r in sample["regions"]}
    return np.concatenate([np.asarray(by_name[b["region"]]["fields"][b["field"]]["values"], dtype=float)
                           - reference(sample, by_name[b["region"]], b["field"], ref) for b in layout])


def pack_prediction(sample, model, values, model_sha):
    regions, flat = [], np.asarray(values)
    by_name = {r["name"]: r for r in sample["regions"]}
    for region in sample["regions"]:
        out = {"name": region["name"], "fields": {}}
        for block in model["layout"]:
            if block["region"] != region["name"]:
                continue
            data = flat[block["start"]:block["stop"]] + reference(sample, by_name[block["region"]], block["field"], model["reference"])
            if not np.all(np.isfinite(data)):
                raise ValueError("Prediction contains a nonfinite field.")
            out["fields"][block["field"]] = {"components": block["components"], "dimensions": block["dimensions"], "values": data.tolist()}
        regions.append(out)
    return {"schemaVersion": 1, "modelId": model["modelId"], "modelVersion": model["version"],
            "meshHash": identity(sample, "meshHash"), "physicsSignature": identity(sample, "physicsSignature"),
            "regions": regions, "provenance": {"modelSha256": model_sha, "trainingDatasetHash": model["datasetHash"]},
            "applicability": {"accepted": True, "reasons": []}}


def load_manifest(path):
    path = Path(path).resolve(strict=True)
    manifest = read_json(path)
    if manifest.get("schemaVersion") != 1 or manifest.get("kind") not in ("pod", "neural-field"):
        raise ValueError("Use a version-1 pod or neural-field training manifest.")
    names = manifest.get("parameterNames", [])
    fields = manifest.get("fieldNames", ["T", "U", "p"])
    if not names or len(set(names)) != len(names) or not fields or len(set(fields)) != len(fields) or any(f not in DIMENSIONS for f in fields):
        raise ValueError("Distinct parameterNames and supported fieldNames are required.")
    ref = manifest.setdefault("reference", {})
    if ref.get("temperatureUnit", "K") not in ("K", "C"):
        raise ValueError("Reference temperature unit must be K or C.")
    samples, signatures, seen = {"train": [], "validation": []}, set(), set()
    seen_runs, seen_fields = set(), set()
    max_bytes = int(manifest.get("options", {}).get("maxDatasetBytes", 512 * 1024 ** 2))
    if not 1024 <= max_bytes <= 16 * 1024 ** 3:
        raise ValueError("maxDatasetBytes must be between 1 KiB and 16 GiB.")
    input_bytes = 0
    group_by = manifest.get("groupBy", "trajectoryId")
    if group_by not in ("trajectoryId", "familyId"):
        raise ValueError("Hold out complete trajectoryId or familyId groups.")
    groups = {"train": set(), "validation": set()}
    entries = []
    for row in manifest.get("samples", []):
        split = row.get("split")
        if split not in samples:
            raise ValueError("Every sample needs explicit train or validation split.")
        file = (path.parent / row["path"]).resolve(strict=True)
        input_bytes += file.stat().st_size
        if input_bytes > max_bytes:
            raise ValueError("Training data exceeds maxDatasetBytes; use a smaller qualified dataset or explicitly raise its budget.")
        sample = check_snapshot(read_json(file), fields, training=True)
        sha = digest_file(file)
        if row.get("sha256") is not None and row["sha256"] != sha:
            raise ValueError("Snapshot hash differs from the training manifest.")
        if sha in seen:
            raise ValueError("Duplicate snapshot bytes are not independent samples.")
        seen.add(sha)
        native_path = row.get("nativePath")
        if not isinstance(native_path, str) or not native_path:
            raise ValueError("Training requires nativePath sealed Case evidence; re-export legacy snapshots without changing their history.")
        native_bytes, content = verify_native(sample, path.parent / native_path, max_bytes - input_bytes)
        input_bytes += native_bytes
        run = identity(sample, "runId")
        if not run or run in seen_runs or content in seen_fields:
            raise ValueError("Duplicate native run or field data cannot be independent training/validation samples.")
        seen_runs.add(run); seen_fields.add(content)
        for key in ("familyId", "trajectoryId"):
            if key in row and row[key] != identity(sample, key):
                raise ValueError("Manifest grouping contradicts immutable snapshot provenance.")
        stored_group = sample.get("provenance", {}).get(group_by)
        if row.get(group_by) and stored_group and row[group_by] != stored_group:
            raise ValueError("Manifest grouping contradicts immutable snapshot provenance.")
        group = stored_group or row.get(group_by)
        if not isinstance(group, str) or not group:
            raise ValueError(f"Every sample needs {group_by} for leakage-free validation.")
        groups[split].add(group)
        signatures.add(identity(sample, "physicsSignature"))
        parameters(sample, names)
        entries.append({"sha256": sha, "split": split, "group": group, "id": sample.get("id", file.name)})
        samples[split].append(sample)
    if len(samples["train"]) < 2 or not samples["validation"]:
        raise ValueError("At least two training snapshots and one independent validation snapshot are required.")
    if groups["train"] & groups["validation"]:
        raise ValueError("A family/trajectory occurs in both train and validation; split entire groups.")
    if len(signatures) != 1:
        raise ValueError("A model must share one physicsSignature; train separate physics families.")
    # The physics signature intentionally excludes numerical boundary values. A parameter
    # omitted from the regressor is therefore only safe when it remains explicitly fixed.
    all_samples = samples["train"] + samples["validation"]
    parameter_schema = sorted(all_samples[0]["parameters"])
    if any(sorted(s["parameters"]) != parameter_schema for s in all_samples):
        raise ValueError("Numerical parameter keys differ between samples; export a consistent physical parameter contract.")
    conditioned = set(names) | ({ref["temperatureParameter"]} if ref.get("temperatureParameter") else set())
    fixed_parameters = {}
    for name in parameter_schema:
        if name in conditioned:
            continue
        values = [s["parameters"][name] for s in all_samples]
        if any(value != values[0] for value in values[1:]):
            raise ValueError(f"Unselected parameter {name} varies; include it in parameterNames or an explicit reference.")
        fixed_parameters[name] = values[0]
    manifest["parameterSchema"] = parameter_schema
    manifest["fixedParameters"] = fixed_parameters
    manifest["fieldNames"] = fields
    manifest["datasetHash"] = digest_json(entries)
    manifest["datasetEntries"] = entries
    manifest["validationGroups"] = sorted(groups["validation"])
    manifest["trainingGroups"] = sorted(groups["train"])
    manifest["familyIds"] = sorted({s.get("provenance", {}).get("familyId", "") for split in samples.values() for s in split})
    return manifest, samples


def base_model(manifest, train):
    p = np.stack([parameters(s, manifest["parameterNames"]) for s in train])
    parameter_bounds = {n: [float(p[:, i].min()), float(p[:, i].max())] for i, n in enumerate(manifest["parameterNames"])}
    ref_parameter = manifest["reference"].get("temperatureParameter")
    if ref_parameter and ref_parameter not in parameter_bounds:
        values = [s["parameters"][ref_parameter] for s in train]
        parameter_bounds[ref_parameter] = [min(values), max(values)]
    parameter_bounds.update({name: [value, value] for name, value in manifest["fixedParameters"].items()})
    return {"schemaVersion": 1, "modelId": manifest["modelId"], "version": manifest.get("version", "1"),
            "kind": manifest["kind"], "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "physicsSignature": identity(train[0], "physicsSignature"), "parameterNames": manifest["parameterNames"],
            "parameterBounds": parameter_bounds, "familyIds": manifest["familyIds"],
            "parameterSchema": manifest["parameterSchema"], "fixedParameters": manifest["fixedParameters"],
            "reference": manifest["reference"], "fieldNames": manifest["fieldNames"],
            "datasetHash": manifest["datasetHash"], "trainingGroups": manifest["trainingGroups"],
            "validationGroups": manifest["validationGroups"], "groupBy": manifest.get("groupBy", "trajectoryId"),
            "validationThresholds": manifest.get("validationThresholds", {"T": {"maxAbs": 1.0}, "U": {"maxAbs": 0.1}, "p": {"maxAbs": 100.0}, "p_rgh": {"maxAbs": 100.0}}),
            "trainingSampleHashes": [r["sha256"] for r in manifest["datasetEntries"] if r["split"] == "train"],
            "validationSampleHashes": [r["sha256"] for r in manifest["datasetEntries"] if r["split"] == "validation"],
            "regionSchema": [{"name": r["name"], "kind": r["kind"]} for r in train[0]["regions"]]}


def applicability(sample, model):
    reasons = []
    family = sample.get("provenance", sample).get("familyId")
    if family not in model.get("familyIds", []):
        reasons.append("Design family is outside the declared training/validation scope.")
    if identity(sample, "physicsSignature") != model["physicsSignature"]:
        reasons.append("Physics signature differs from the trained model.")
    if [{"name": r["name"], "kind": r["kind"]} for r in sample["regions"]] != model["regionSchema"]:
        reasons.append("Region names, kinds or ordering differ from the model.")
    if sorted(sample.get("parameters", {})) != model["parameterSchema"]:
        reasons.append("Numerical parameter keys differ from the trained physical parameter contract.")
    for name, bounds in model["parameterBounds"].items():
        value = sample.get("parameters", {}).get(name)
        tolerance = max(abs(bounds[0]), abs(bounds[1]), 1) * 1e-10
        if value is None or not bounds[0] - tolerance <= value <= bounds[1] + tolerance:
            reasons.append(f"Parameter {name} lies outside the training range {bounds}.")
    return reasons


def metrics(prediction, actual, fields):
    result = {}
    got = {r["name"]: r for r in prediction["regions"]}
    for name in fields:
        errors, weights, truth = [], [], []
        for region in actual["regions"]:
            if name not in region["fields"] or name not in got[region["name"]]["fields"]:
                continue
            a = np.asarray(region["fields"][name]["values"])
            b = np.asarray(got[region["name"]]["fields"][name]["values"])
            errors.append(b - a)
            truth.append(a)
            weights.append(np.repeat(region["volumesM3"], 3 if name == "U" else 1))
        if errors:
            e, w, a = np.concatenate(errors), np.concatenate(weights), np.concatenate(truth)
            result[name] = {"maxAbs": float(np.max(np.abs(e))), "volumeWeightedRmse": float(np.sqrt(np.sum(w * e * e) / np.sum(w))),
                            "relativeL2": float(np.sqrt(np.sum(w * e * e) / max(np.sum(w * a * a), 1e-30)))}
    return result


def threshold_pass(rows, thresholds, fields):
    reasons = []
    for field in fields:
        threshold = thresholds.get(field)
        if not threshold:
            reasons.append(f"No acceptance threshold for {field}.")
            continue
        for key, limit in threshold.items():
            if key not in ("maxAbs", "volumeWeightedRmse", "relativeL2") or not isinstance(limit, (int, float)) or limit <= 0:
                raise ValueError("Validation thresholds must be positive, named error metrics.")
            for row in rows:
                if field not in row["metrics"] or row["metrics"][field][key] > limit:
                    reasons.append(f"{row['id']} {field}.{key} exceeds {limit}.")
    return not reasons, reasons
