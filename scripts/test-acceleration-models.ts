/** Real subprocess + registry + cancellation + external-provider tests; synthetic fields only. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { artifactDirectory, createAccelerationModel, listAccelerationModels, readAccelerationModel, validatedModel } from "../src/engine/acceleration/model-registry.ts";
import { configurePhysicsNeMoProvider, predictAccelerationModel, predictPhysicsNeMoEndpoint, trainAccelerationModel, tryPredictAccelerationModel,
	validateAccelerationModel } from "../src/engine/acceleration/model-client.ts";
import { validateSnapshot, type DatasetSnapshot, type InferenceTarget } from "../src/engine/acceleration/contracts.ts";

const root = resolve(import.meta.dirname, ".."), project = mkdtempSync(join(tmpdir(), "thermal-model-tests-"));
const python = process.env.THERMAL_ACCELERATION_PYTHON ?? "python3";
const options = { python, sourceRoot: root, homeRoot: join(project, "runtime-home") };
let service: ReturnType<typeof spawn> | undefined;
try {
	execFileSync(python, ["-I", "-B", "-c", "import importlib.util,sys,pathlib; s=importlib.util.spec_from_file_location('fixtures',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.fixture(pathlib.Path(sys.argv[2]))", join(root, "scripts/test-acceleration-models.py"), project]);
	assert.equal(listAccelerationModels(project).length, 0);
	const empty = createAccelerationModel(project, { id: "untrained", kind: "neural-field" }); assert.equal(empty.status, "untrained");
	const snapshot = JSON.parse(readFileSync(join(project, "heldout.json"), "utf8")) as DatasetSnapshot;
	validateSnapshot(snapshot);
	const target: InferenceTarget = { schemaVersion: 1, meshHash: snapshot.provenance.meshHash, physicsSignature: snapshot.provenance.physicsSignature,
		geometrySignature: "d".repeat(64), familyId: snapshot.provenance.familyId, parameters: snapshot.parameters,
		regions: snapshot.regions.map(({ fields: _fields, ...region }) => region) };
	const untrained = await tryPredictAccelerationModel(project, "untrained", target, options);
	assert.equal(untrained.accepted, false);
	let progress = 0;
	const trained = await trainAccelerationModel(project, { ...options, manifestFile: join(project, "manifest.json"),
		settings: { validationThresholds: { T: { maxAbs: 0.1 } } }, onProgress: () => progress++ });
	assert.equal(trained.model.status, "validated"); assert.ok(progress > 2); assert.ok(trained.validation.passed);
	assert.equal(trained.validation.thresholds?.T.maxAbs, 0.1);
	assert.equal(trained.validation.thresholds?.U.maxAbs, 0.09, "A partial temperature override preserves the manifest's velocity gate.");
	assert.equal(trained.validation.thresholds?.p.maxAbs, 12, "A partial temperature override preserves the manifest's pressure gate.");
	assert.equal(trained.validation.thresholds?.p_rgh.maxAbs, 100, "An omitted field tolerance receives the documented default.");
	const prediction = await predictAccelerationModel(project, "fixture-model", target, options);
	assert.equal(prediction.meshHash, target.meshHash); assert.ok(prediction.regions[1].fields.U); assert.ok(prediction.regions[1].fields.p);
	assert.ok(Math.abs(prediction.regions[0].fields.T!.values[0] - snapshot.regions[0].fields.T!.values[0]) < 1e-7);
	const outside = await tryPredictAccelerationModel(project, "fixture-model", { ...target, parameters: { ...target.parameters, "/heatSources/0/powerW": 1e6 } }, options);
	assert.equal(outside.accepted, false);
	if (!outside.accepted) assert.ok(outside.reasons.some(r => r.includes("outside")));
	const verified = await validateAccelerationModel(project, { ...options, modelId: "fixture-model", manifestFile: join(project, "manifest.json") });
	assert.equal(verified.model.status, "validated");
	await predictAccelerationModel(project, "fixture-model", target, options); // appended validation evidence is selected

	// Real protocol service, with the identical hash-bound CPU model artifact.
	const active = validatedModel(project, "fixture-model");
	service = spawn(python, ["-I", "-B", join(root, "src/engine/acceleration/py/physicsnemo_service.py"), "--model-dir", active.directory, "--validation", join(active.directory, active.version.validationFile ?? "validation.json"), "--backend", "numpy", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
	const ready = await new Promise<{ ready: boolean; port: number }>((resolveReady, reject) => {
		let pending = ""; const timer = setTimeout(() => reject(new Error("Provider did not become ready")), 10000);
		service!.stdout!.on("data", (buffer: Buffer) => { pending += buffer.toString(); const at = pending.indexOf("\n"); if (at >= 0) { clearTimeout(timer); try { resolveReady(JSON.parse(pending.slice(0, at))); } catch (error) { reject(error); } } });
		service!.once("error", reject); service!.once("exit", code => { clearTimeout(timer); reject(new Error(`Provider exited ${code}`)); });
	});
	const provider = configurePhysicsNeMoProvider(project, "fixture-model", { endpoint: `http://127.0.0.1:${ready.port}/v1/predict` })!;
	const remote = await predictAccelerationModel(project, "fixture-model", target, options);
	assert.deepEqual(remote.regions, prediction.regions);
	configurePhysicsNeMoProvider(project, "fixture-model", null);
	await assert.rejects(predictPhysicsNeMoEndpoint({ ...provider, modelSha256: "f".repeat(64) }, {
		modelId: "fixture-model", modelVersion: active.version.version, modelSha256: active.version.modelSha256,
		trainingDatasetHash: active.version.datasetHash, validationId: active.version.validationId }, target), /binding differs/);
	assert.throws(() => configurePhysicsNeMoProvider(project, "fixture-model", { endpoint: "http://example.com/v1/predict" }), /HTTPS/);

	// Cancellation never publishes an incomplete model version or leaves an operation claim.
	const cancelledManifest = JSON.parse(readFileSync(join(project, "manifest.json"), "utf8"));
	cancelledManifest.modelId = "cancelled"; cancelledManifest.kind = "neural-field"; cancelledManifest.options.epochs = 20000;
	writeFileSync(join(project, "cancel.json"), JSON.stringify(cancelledManifest));
	const controller = new AbortController();
	await assert.rejects(trainAccelerationModel(project, { ...options, manifestFile: join(project, "cancel.json"), signal: controller.signal,
		onProgress: event => { if (event.phase === "training-start") controller.abort(); } }), /cancel|abort/i);
	assert.equal(readAccelerationModel(project, "cancelled").versions.length, 0);
	assert.equal(readAccelerationModel(project, "cancelled").status, "untrained");

	// The registry refuses altered model weights before local or external inference.
	writeFileSync(join(artifactDirectory(project, "fixture-model", active.version.version), "weights.npz"), "not the registered weights");
	await assert.rejects(predictAccelerationModel(project, "fixture-model", target, options), /artifacts changed/);
	console.log("PASS: POD subprocess, partial threshold overrides preserve manifest/default gates, immutable registry, independent validation, OOD fallback, SI fields, live provider protocol, provider identity and cancellation.");
} finally {
	if (service && service.exitCode === null) { service.kill("SIGTERM"); await once(service, "exit").catch(() => undefined); }
	rmSync(project, { recursive: true, force: true });
}
