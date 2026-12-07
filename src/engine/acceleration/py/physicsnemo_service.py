#!/usr/bin/env python3
"""Controlled example server for ThermalSim's PhysicsNeMo field-provider protocol.

The numpy backend serves an existing registered POD/DeepONet artifact and tests
transport end to end. The torchscript backend runs explicitly exported, trained
PhysicsNeMo/PyTorch operators; it never downloads a model or runs arbitrary Python.
Each per-region TorchScript callable must implement (branch, trunk)->normalised
fields, using the feature and normalisation order in model.json/weights.npz.
Its exact file hash must be listed in model.json['torchScriptArtifacts'].

Example: python -I -B physicsnemo_service.py --model-dir MODEL --backend numpy
GPU:     ... --backend torchscript --device cuda:0
Non-loopback binding requires --token-env. Production uses a TLS reverse proxy.
"""
from pathlib import Path
import argparse
import hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import np, check_snapshot, digest_file, layout_for, pack_prediction, read_json
from cli import backend, load_model
import neural_field


class Provider:
    def __init__(self, directory, implementation, device, validation=None):
        self.directory = Path(directory).resolve(strict=True)
        self.model, self.arrays, self.sha = load_model(directory)
        self.validation = read_json(Path(validation).resolve(strict=True) if validation else self.directory / "validation.json")
        if (not self.validation.get("passed") or self.validation.get("modelSha256") != self.sha
                or self.validation.get("trainingDatasetHash") != self.model["datasetHash"]):
            raise ValueError("The server requires independently validated, hash-bound model artifacts.")
        self.modules = None
        if implementation == "torchscript":
            import torch
            self.torch, self.device, self.modules = torch, device, {}
            if self.model["kind"] != "neural-field":
                raise ValueError("TorchScript provider expects the trained neural field exchange architecture.")
            specs = self.model.get("torchScriptArtifacts", {})
            for entry in self.model["networks"]:
                spec = specs.get(entry["region"])
                if not spec or Path(spec["file"]).name != spec["file"]:
                    raise ValueError("Each region needs a hash-bound local TorchScript artifact.")
                path = self.directory / spec["file"]
                if path.resolve().parent != self.directory or digest_file(path) != spec["sha256"]:
                    raise ValueError("TorchScript artifact path/hash differs from its validated model manifest.")
                self.modules[entry["region"]] = torch.jit.load(str(path), map_location=device).eval()

    def infer(self, request):
        expected = {"modelId": self.model["modelId"], "modelVersion": self.model["version"], "modelSha256": self.sha,
                    "trainingDatasetHash": self.model["datasetHash"], "validationId": self.validation["id"]}
        if request.get("schemaVersion") != 1 or request.get("operation") != "infer" or request.get("model") != expected:
            raise ValueError("Requested model identity/validation differs from the loaded artifact.")
        target = check_snapshot(request["target"])
        reasons = backend(self.model).reasons(target, self.model)
        if reasons:
            return {"schemaVersion": 1, "accepted": False, "fallback": "standard", "reasons": reasons}
        started = time.perf_counter()
        if self.modules is None:
            prediction = backend(self.model).infer(target, self.model, self.arrays, self.sha)
        else:
            branch = neural_field.branch(target, self.model)
            values = {}
            with self.torch.inference_mode():
                for region, entry in zip(target["regions"], self.model["networks"]):
                    prefix = entry["prefix"]
                    b = (branch - self.arrays[prefix + "branchMean"]) / self.arrays[prefix + "branchScale"]
                    t = (neural_field.trunk(target, region) - self.arrays[prefix + "trunkMean"]) / self.arrays[prefix + "trunkScale"]
                    output = self.modules[region["name"]](self.torch.tensor(b[None, :], dtype=self.torch.float32, device=self.device),
                                                        self.torch.tensor(t, dtype=self.torch.float32, device=self.device)).cpu().numpy()
                    if output.shape != (region["cellCount"], entry["outputs"]):
                        raise ValueError("Exported operator returned the wrong number/order of cell outputs.")
                    output = output * self.arrays[prefix + "targetScale"] + self.arrays[prefix + "targetMean"]
                    start = 0
                    for field in entry["fields"]:
                        count = 3 if field == "U" else 1
                        values[(region["name"], field)] = output[:, start:start + count].ravel()
                        start += count
            layout = layout_for(target, self.model["fieldNames"])
            vector = np.concatenate([values[(block["region"], block["field"])] for block in layout])
            prediction = pack_prediction(target, {**self.model, "layout": layout}, vector, self.sha)
        prediction["provenance"]["validationId"] = self.validation["id"]
        prediction["quality"] = {"validated": True, "requiresFullOrderCorrection": True, "inferenceSeconds": time.perf_counter() - started,
                                 "backend": "torchscript" if self.modules is not None else "numpy-protocol-demo"}
        return prediction


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--backend", choices=("numpy", "torchscript"), required=True)
    parser.add_argument("--validation", help="Current registry validation report; defaults to MODEL/validation.json")
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8788)
    parser.add_argument("--token-env")
    args = parser.parse_args()
    token = os.environ.get(args.token_env) if args.token_env else None
    if (args.token_env and not token) or (args.bind not in ("127.0.0.1", "localhost", "::1") and not token):
        parser.error("A configured authentication token is required for non-loopback service.")
    provider = Provider(args.model_dir, args.backend, args.device, args.validation)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            try:
                if self.path != "/v1/predict":
                    self.send_error(404); return
                if token and not hmac.compare_digest(self.headers.get("authorization", ""), "Bearer " + token):
                    self.send_error(401); return
                length = int(self.headers.get("content-length", "0"))
                if not 0 < length <= 512 * 1024 * 1024:
                    self.send_error(413); return
                payload = provider.infer(json.loads(self.rfile.read(length)))
                body = json.dumps(payload, allow_nan=False).encode()
                self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(body)))
                self.end_headers(); self.wfile.write(body)
            except Exception as error:
                body = json.dumps({"error": str(error)}).encode()
                self.send_response(422); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(body)))
                self.end_headers(); self.wfile.write(body)
        def log_message(self, format, *args):
            # Request metadata only; never write field arrays, credentials or paths.
            print(format % args, file=sys.stderr, flush=True)

    server = HTTPServer((args.bind, args.port), Handler)
    print(json.dumps({"ready": True, "port": server.server_port, "backend": args.backend}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
