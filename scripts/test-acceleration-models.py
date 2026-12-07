"""Numerical/contract regression tests using explicitly synthetic SI field fixtures.

These establish implementation consistency, not industrial CHT prediction accuracy.
Run: python3 scripts/test-acceleration-models.py
"""
from pathlib import Path
import copy
import json
import hashlib
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/acceleration/py"))
from common import np, digest_file, digest_json, load_manifest, write_json
import pod
import neural_field
import cli

POWER = "/heatSources/0/powerW"
FLOW = "/boundaries/0/condition/flow/value"
INLET = "/boundaries/0/condition/temperatureC"
OUTLET = "/boundaries/1/condition/pressurePa"
MESH_PATH = "constant/fluid/polyMesh/points"
MESH_BYTES = b"synthetic geometry; contract fixture only"
MESH_HASH = hashlib.sha256(MESH_PATH.encode() + MESH_BYTES).hexdigest()


def native_evidence(folder, sample):
    root = folder / (sample["id"] + "-native")
    for name in ("system", "constant", "0", "0.orig", ".thermal"):
        (root / name).mkdir(parents=True, exist_ok=True)
    (root / MESH_PATH).parent.mkdir(parents=True, exist_ok=True)
    (root / MESH_PATH).write_bytes(MESH_BYTES)
    # Both regions share a synthetic topology payload; this is not physical mesh evidence.
    (root / "constant/solid/polyMesh").mkdir(parents=True, exist_ok=True)
    spec = {"heatSources": [{"powerW": sample["parameters"][POWER]}], "boundaries": [
        {"condition": {"kind": "inlet", "flow": {"value": sample["parameters"][FLOW]}, "temperatureC": sample["parameters"][INLET]}},
        {"condition": {"kind": "outlet", "pressurePa": sample["parameters"][OUTLET]}}]}
    write_json(root / ".thermal/case.json", {"spec": spec})
    write_json(root / ".thermal/mesh.json", {"synthetic": True})
    write_json(root / ".thermal/run.json", {"runId": sample["provenance"]["runId"], "iterations": 1, "state": "converged"})
    digest = hashlib.sha256()
    for base in ("system", "constant", "0", "0.orig"):
        for file in sorted((root / base).rglob("*")):
            if file.is_file():
                digest.update(json.dumps([file.relative_to(root).as_posix(), file.stat().st_size, digest_file(file)], separators=(",", ":")).encode())
    for name in ("case.json", "mesh.json"):
        digest.update(json.dumps([name, digest_file(root / ".thermal" / name)], separators=(",", ":")).encode())
    sample["provenance"]["caseInputsHash"] = digest.hexdigest()
    write_json(root / ".thermal/run-inputs.json", {"schemaVersion": 1, "runId": sample["provenance"]["runId"], "inputsHash": digest.hexdigest(), "sealedAt": "2026-11-30T00:00:00Z"})
    for region in sample["regions"]:
        directory = root / "1" / region["name"]; directory.mkdir(parents=True)
        for name, field in region["fields"].items():
            vector = name == "U"
            rows = ["(" + " ".join(map(str, field["values"][i:i+3])) + ")" for i in range(0, len(field["values"]), 3)] if vector else list(map(str, field["values"]))
            (directory / name).write_text("FoamFile { format ascii; class vol" + ("Vector" if vector else "Scalar") + "Field; object " + name + "; }\ndimensions " + field["dimensions"] + ";\ninternalField nonuniform List<" + ("vector" if vector else "scalar") + ">\n" + str(region["cellCount"]) + "\n(\n" + "\n".join(rows) + "\n);\n")
    return root.name


def snapshot(name, power, flow, group):
    x, y = np.meshgrid(np.linspace(0.1, 0.9, 5), np.linspace(0.1, 0.9, 5))
    x, y = x.ravel(), y.ravel()
    result = {"schemaVersion": 1, "id": name, "createdAt": "2026-11-30T00:00:00Z",
              "parameters": {POWER: power, FLOW: flow, INLET: 25.0, OUTLET: 0.0},
              "provenance": {"meshHash": MESH_HASH, "physicsSignature": "b" * 64, "geometrySignature": "d" * 64,
                             "specHash": "e" * 64, "caseInputsHash": "f" * 64, "familyId": "synthetic", "trajectoryId": group,
                             "truth": "full-order-openfoam", "caseId": name, "runId": name, "solverVersion": "test-fixture",
                             "timeKind": "steady", "iteration": 1, "physicalTime": 1,
                             "coordinateSystem": "CAD-world-SI", "exchangeVersion": "thermalsim-fields-v1"},
              "quality": {"eligibleForTraining": True, "state": "converged", "grade": "reference", "reasons": [],
                          "checks": [{"name": key, "status": "pass", "detail": "Synthetic contract fixture; not measured CFD evidence."}
                                     for key in ("Converged", "Energy balance", "Mesh quality")]}, "costs": {},
              "regions": []}
    for kind, z in (("solid", 0.001), ("fluid", 0.003)):
        t = 298.15 + power * (0.01 + 0.02 * x) + 0.2 * y
        fields = {"T": {"components": 1, "dimensions": "[0 0 0 1 0 0 0]", "values": t.tolist()}}
        if kind == "fluid":
            u = np.column_stack([flow * (1 - (2 * y - 1) ** 2), np.zeros_like(x), np.zeros_like(x)])
            fields["U"] = {"components": 3, "dimensions": "[0 1 -1 0 0 0 0]", "values": u.ravel().tolist()}
            fields["p"] = {"components": 1, "dimensions": "[1 -1 -2 0 0 0 0]", "values": (101325 + 100 * flow * (1 - x)).tolist()}
        result["regions"].append({"name": kind, "kind": kind, "cellCount": len(x),
                                  "centersM": np.column_stack([x * 0.1, y * 0.05, np.full_like(x, z)]).ravel().tolist(),
                                  "volumesM3": (1e-8 * (1 + x)).tolist(), "fields": fields})
    return result


def fixture(folder, kind="pod"):
    rows = []
    for i, (power, flow) in enumerate(( (p, f) for p in (30, 50, 70) for f in (0.8, 1.2, 1.6) )):
        path = folder / f"train-{i}.json"
        sample = snapshot(f"train-{i}", power, flow, f"trajectory-{i}")
        native_path = native_evidence(folder, sample)
        write_json(path, sample)
        rows.append({"path": path.name, "split": "train", "nativePath": native_path})
    heldout = snapshot("heldout", 40, 1.0, "independent-trajectory")
    native_path = native_evidence(folder, heldout)
    write_json(folder / "heldout.json", heldout)
    rows.append({"path": "heldout.json", "split": "validation", "nativePath": native_path})
    manifest = {"schemaVersion": 1, "modelId": "fixture-model", "kind": kind, "samples": rows,
                "fieldNames": ["T", "U", "p"], "parameterNames": [POWER, FLOW],
                "reference": {"temperatureParameter": INLET, "temperatureUnit": "C"},
                "validationThresholds": {"T": {"maxAbs": 0.2}, "U": {"maxAbs": 0.09}, "p": {"maxAbs": 12}},
                "options": {"epochs": 650, "hiddenWidth": 24, "latentWidth": 12, "batchSize": 512,
                            "maxCellsPerSample": 64, "seed": 52}}
    write_json(folder / "manifest.json", manifest)
    return folder / "manifest.json"


class AccelerationModels(unittest.TestCase):
    def test_weighted_pod_independent_holdout_and_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest, data = load_manifest(fixture(Path(tmp)))
            model, arrays = pod.train(manifest, data["train"])
            weighted = arrays["basis"] * arrays["volumeWeights"][:, None]
            np.testing.assert_allclose(weighted.T @ weighted, np.eye(model["modes"]), atol=1e-10)
            prediction = pod.infer(data["validation"][0], model, arrays, "c" * 64)
            for got, actual in zip(prediction["regions"], data["validation"][0]["regions"]):
                for name, field in got["fields"].items():
                    np.testing.assert_allclose(field["values"], actual["fields"][name]["values"], atol=1e-7)
            self.assertFalse(pod.reasons(data["validation"][0], model))
            altered = copy.deepcopy(data["validation"][0]); altered["regions"][0]["centersM"].reverse()
            self.assertTrue(pod.reasons(altered, model))
            altered = copy.deepcopy(data["validation"][0]); altered["parameters"][POWER] = 1e6
            self.assertTrue(pod.reasons(altered, model))
            altered = copy.deepcopy(data["validation"][0]); altered["parameters"][OUTLET] = 20.0
            self.assertTrue(pod.reasons(altered, model), "A fixed boundary cannot escape OOD by being omitted from regression features.")
            altered = copy.deepcopy(data["validation"][0]); altered["parameters"]["extraBoundaryValue"] = 1.0
            self.assertTrue(pod.reasons(altered, model))

    def test_group_leakage_and_unqualified_labels_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = fixture(Path(tmp)); manifest = json.loads(path.read_text())
            heldout = json.loads((Path(tmp) / "heldout.json").read_text())
            heldout["provenance"]["trajectoryId"] = "trajectory-0"
            write_json(Path(tmp) / "heldout.json", heldout)
            with self.assertRaisesRegex(ValueError, "both train and validation"):
                load_manifest(path)
            heldout["provenance"]["trajectoryId"] = "independent-trajectory"
            heldout["quality"]["eligibleForTraining"] = False
            write_json(Path(tmp) / "heldout.json", heldout)
            with self.assertRaisesRegex(ValueError, "quality-qualified"):
                load_manifest(path)
            heldout["quality"]["eligibleForTraining"] = True
            write_json(Path(tmp) / "heldout.json", heldout)
            manifest["samples"][-1]["sha256"] = digest_file(Path(tmp) / "heldout.json")
            write_json(path, manifest)
            heldout["regions"][0]["fields"]["T"]["values"][0] += 0.01
            write_json(Path(tmp) / "heldout.json", heldout)
            with self.assertRaisesRegex(ValueError, "hash differs"):
                load_manifest(path)
            manifest["samples"][-1].pop("sha256")
            heldout["regions"][0]["fields"]["T"]["values"][0] -= 0.01
            write_json(Path(tmp) / "heldout.json", heldout)
            manifest["parameterNames"] = [POWER]
            write_json(path, manifest)
            with self.assertRaisesRegex(ValueError, "Unselected parameter " + FLOW + " varies"):
                load_manifest(path)

    def test_external_native_contract_rejects_relabels_and_legacy_manifests(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp); path = fixture(folder)
            manifest = json.loads(path.read_text())
            heldout_path = folder / "heldout.json"
            original = json.loads(heldout_path.read_text())
            altered = copy.deepcopy(original); altered["parameters"][POWER] += 1
            write_json(heldout_path, altered)
            with self.assertRaisesRegex(ValueError, "sealed native Case physical parameters"):
                load_manifest(path)
            altered = copy.deepcopy(original); altered["regions"][0]["fields"]["T"]["values"][0] += 1
            write_json(heldout_path, altered)
            with self.assertRaisesRegex(ValueError, "labels differ"):
                load_manifest(path)
            write_json(heldout_path, original)
            manifest["samples"][-1]["familyId"] = "invented-family"
            write_json(path, manifest)
            with self.assertRaisesRegex(ValueError, "grouping contradicts"):
                load_manifest(path)
            manifest["samples"][-1].pop("familyId")
            manifest["samples"][-1].pop("nativePath")
            write_json(path, manifest)
            with self.assertRaisesRegex(ValueError, "re-export legacy"):
                load_manifest(path)
            result = subprocess.run([sys.executable, "-I", "-B", str(Path(cli.__file__)), "train", "--manifest", str(path), "--model-dir", str(folder / "rejected-model"), "--output", str(folder / "rejected.json")], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("re-export legacy", result.stderr)

    def test_same_native_run_and_fields_ignore_snapshot_annotations(self):
        for field_copy in (False, True):
            with self.subTest(field_copy=field_copy), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp); path = fixture(folder)
                manifest = json.loads(path.read_text())
                duplicate = json.loads((folder / "train-0.json").read_text())
                if field_copy:
                    duplicate["provenance"]["runId"] = "another-run"
                duplicate["id"] = "renamed-copy"
                duplicate["provenance"]["familyId"] = "renamed-family"
                duplicate["provenance"]["trajectoryId"] = "independent-looking-trajectory"
                duplicate["createdAt"] = "2026-12-01T00:00:00Z"
                duplicate["costs"] = {"solverMs": 999}
                native_path = native_evidence(folder, duplicate)
                write_json(folder / "heldout.json", duplicate)
                manifest["samples"][-1]["nativePath"] = native_path
                write_json(path, manifest)
                with self.assertRaisesRegex(ValueError, "Duplicate native run or field data"):
                    load_manifest(path)

    def test_deeponet_trains_both_branches_and_predicts_heldout_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest, data = load_manifest(fixture(Path(tmp), "neural-field"))
            model, arrays = neural_field.train(manifest, data["train"])
            self.assertEqual(model["architecture"], "geometry-conditioned-deeponet-v1")
            validation = cli.evaluate(model, arrays, "c" * 64, data["validation"], manifest)
            self.assertTrue(validation["passed"], validation)
            for history in model["trainingHistory"].values():
                self.assertLess(history[-1]["trainingLoss"], history[0]["trainingLoss"] * 0.1)
            print("HELDOUT_DEEPONET", json.dumps(validation["samples"], sort_keys=True))

    def test_cli_refuses_changed_weights_and_ood(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp); manifest = fixture(folder); artifact = folder / "artifacts"
            script = Path(cli.__file__)
            def run(*args):
                return subprocess.run([sys.executable, "-I", "-B", str(script), *args], capture_output=True, text=True)
            result = run("train", "--manifest", str(manifest), "--model-dir", str(artifact), "--output", str(folder / "train-result.json"))
            self.assertEqual(result.returncode, 0, result.stderr)
            target = snapshot("target", 500, 1, "new")
            write_json(folder / "target.json", target)
            result = run("infer", "--target", str(folder / "target.json"), "--model-dir", str(artifact), "--output", str(folder / "prediction.json"))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(json.loads((folder / "prediction.json").read_text())["accepted"])
            with (artifact / "weights.npz").open("ab") as stream: stream.write(b"tampered")
            result = run("infer", "--target", str(folder / "target.json"), "--model-dir", str(artifact), "--output", str(folder / "prediction.json"))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("hash mismatch", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
