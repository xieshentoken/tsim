/** Run training/inference in isolated numeric subprocesses, never in Electron's event loop. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homeLayout, resolveHomeRoot, childEnv } from "../../platform/home.ts";
import { appNumericEnvironment } from "../topology/runtime.ts";
import { assertId, validateParameters, validatePrediction, validateRegion, type FieldPrediction, type InferenceTarget } from "./contracts.ts";
import { accelerationRoot, artifactDirectory, atomicJson, createAccelerationModel, modelDirectory, projectFile, readAccelerationModel,
	recordModelValidation, registerModelVersion, validatedModel, type AccelerationModel, type AccelerationModelKind, type ModelValidation } from "./model-registry.ts";

export interface ModelProgress { phase: string; details: Record<string, unknown> }
export interface ModelRunOptions {
	signal?: AbortSignal; onProgress?: (event: ModelProgress) => void;
	python?: string; sourceRoot?: string; homeRoot?: string; timeoutMs?: number;
}
export interface ModelTrainingSettings {
	parameterNames?: string[]; fieldNames?: Array<"T" | "U" | "p" | "p_rgh">;
	reference?: { temperatureParameter?: string; temperatureUnit?: "K" | "C"; liftingFields?: string[] };
	validationThresholds?: Record<string, { maxAbs?: number; volumeWeightedRmse?: number; relativeL2?: number }>;
	options?: Record<string, unknown>;
}
export interface TrainModelOptions extends ModelRunOptions { modelId?: string; manifestFile: string; settings?: ModelTrainingSettings }
export interface ValidateModelOptions extends ModelRunOptions { modelId: string; manifestFile: string; version?: string }
export interface ModelJobResult { model: AccelerationModel; jobId: string; logFile: string; validation: ModelValidation }
export interface PhysicsNeMoProvider { schemaVersion: 1; endpoint: string; tokenEnvironment?: string; modelSha256: string; modelVersion: string }
export class ModelApplicabilityError extends Error {
	readonly reasons: string[];
	constructor(reasons: string[]) { super(reasons.join(" ")); this.name = "ModelApplicabilityError"; this.reasons = reasons; }
}

function runtime(options: ModelRunOptions) {
	const roots = [options.sourceRoot, process.env.THERMAL_SOURCE_ROOT, resolve(import.meta.dirname, "../../.."), resolve(import.meta.dirname, "../..")].filter((s): s is string => !!s);
	const sourceRoot = roots.find(root => existsSync(join(root, "src/engine/acceleration/py/cli.py")));
	if (!sourceRoot) throw new Error("Acceleration worker scripts are missing from the application package.");
	const home = homeLayout(options.homeRoot ?? resolveHomeRoot({ repoRoot: sourceRoot }));
	const env = appNumericEnvironment(home, childEnv(home));
	const own = join(home.runtime, "python/bin/python3");
	const python = options.python ?? process.env.THERMAL_ACCELERATION_PYTHON ?? (existsSync(own) ? own : "python3");
	if (env.THERMAL_NUMERIC_RUNTIME_ERROR && !options.python && !process.env.THERMAL_ACCELERATION_PYTHON) throw new Error(env.THERMAL_NUMERIC_RUNTIME_ERROR);
	return { python, script: join(sourceRoot, "src/engine/acceleration/py/cli.py"), env: { ...env, OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", MKL_NUM_THREADS: "1" } };
}

function job(projectDir: string, operation: string) {
	const id = `${operation}-${randomUUID()}`, directory = join(accelerationRoot(projectDir), "model-jobs", id);
	mkdirSync(directory, { recursive: true });
	return { id, directory, logFile: join(directory, "worker.log"), output: join(directory, "result.json") };
}

async function worker(jobInfo: ReturnType<typeof job>, args: string[], options: ModelRunOptions): Promise<void> {
	options.signal?.throwIfAborted();
	const execution = runtime(options), limit = options.timeoutMs ?? (args[0] === "train" ? 30 * 60_000 : 5 * 60_000);
	if (!Number.isFinite(limit) || limit < 100 || limit > 24 * 60 * 60_000) throw new Error("Invalid model operation time budget.");
	await new Promise<void>((resolveDone, reject) => {
		const child = spawn(execution.python, ["-I", "-B", execution.script, ...args, "--output", jobInfo.output], {
			cwd: jobInfo.directory, env: execution.env, stdio: ["ignore", "pipe", "pipe"],
		});
		const log = createWriteStream(jobInfo.logFile, { flags: "wx", mode: 0o600 });
		let tail = "", pending = "", stopped: Error | undefined, done = false, killTimer: ReturnType<typeof setTimeout> | undefined;
		const stop = (error: Error) => { if (stopped || done) return; stopped = error; child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 3000); killTimer.unref(); };
		const abort = () => stop(new Error("Acceleration operation cancelled; no new model was published."));
		const timer = setTimeout(() => stop(new Error("Acceleration operation exceeded its time budget.")), limit);
		options.signal?.addEventListener("abort", abort, { once: true });
		if (options.signal?.aborted) abort();
		const capture = (chunk: Buffer, progress: boolean) => {
			const text = chunk.toString(); tail = (tail + text).slice(-8192); log.write(chunk);
			if (!progress) return;
			pending += text;
			for (;;) {
				const at = pending.indexOf("\n"); if (at < 0) break;
				const line = pending.slice(0, at); pending = pending.slice(at + 1);
				if (!line.startsWith("THERMAL_ACCELERATION_PROGRESS ")) continue;
				try { const value = JSON.parse(line.slice(30)); if (typeof value.phase === "string" && value.details && typeof value.details === "object") options.onProgress?.(value); }
				catch (error) { stop(error instanceof Error ? error : new Error(String(error))); }
			}
			pending = pending.slice(-65536);
		};
		child.stdout.on("data", (chunk: Buffer) => capture(chunk, true)); child.stderr.on("data", (chunk: Buffer) => capture(chunk, false));
		const finish = (error?: Error) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(killTimer); options.signal?.removeEventListener("abort", abort); log.end(); error ? reject(error) : resolveDone(); };
		child.once("error", error => finish(error));
		child.once("close", code => finish(stopped ?? (code !== 0 ? new Error(`Acceleration worker failed (${code}). ${tail.trim()}\nLog: ${jobInfo.logFile}`) : undefined)));
	});
}

function preparedManifest(projectDir: string, manifestFile: string, override: { modelId?: string; version?: string } = {}) {
	const file = projectFile(projectDir, manifestFile), manifest = JSON.parse(readFileSync(file, "utf8"));
	if (manifest.schemaVersion !== 1 || !["pod", "neural-field"].includes(manifest.kind) || !Array.isArray(manifest.samples)) throw new Error("A version-1 training export is required.");
	const modelId = override.modelId ?? manifest.modelId; assertId(modelId, "model id");
	const samples = manifest.samples.map((row: { path: string; nativePath?: string; [key: string]: unknown }) => ({ ...row,
		path: projectFile(projectDir, resolve(dirname(file), row.path)),
		...(row.nativePath ? { nativePath: dirname(dirname(projectFile(projectDir, resolve(dirname(file), row.nativePath, ".thermal/case.json")))) } : {}),
	}));
	return { ...manifest, ...override, modelId, samples };
}

/** Accepts exportTrainingDataset().manifestPath directly; no hand-built large JSON is needed. */
export async function trainAccelerationModel(projectDir: string, options: TrainModelOptions): Promise<ModelJobResult> {
	const info = job(projectDir, "train"), version = randomUUID();
	const exported = preparedManifest(projectDir, options.manifestFile, { ...(options.modelId ? { modelId: options.modelId } : {}), version });
	const manifest = { ...exported, ...options.settings };
	if (options.settings?.validationThresholds) {
		// A UI change to the temperature tolerance must retain existing U/p acceptance gates.
		const thresholds: NonNullable<ModelTrainingSettings["validationThresholds"]> = {
			T: { maxAbs: 1 }, U: { maxAbs: 0.1 }, p: { maxAbs: 100 }, p_rgh: { maxAbs: 100 }, ...exported.validationThresholds,
		};
		for (const [field, override] of Object.entries(options.settings.validationThresholds)) thresholds[field] = { ...thresholds[field], ...override };
		manifest.validationThresholds = thresholds;
	}
	const path = modelDirectory(projectDir, manifest.modelId);
	if (!existsSync(join(path, "registry.json"))) createAccelerationModel(projectDir, { id: manifest.modelId, kind: manifest.kind as AccelerationModelKind });
	if (readAccelerationModel(projectDir, manifest.modelId).kind !== manifest.kind) throw new Error("Training kind differs from the registered model.");
	const lock = join(path, "operation.lock"); let handle: number | undefined;
	try {
		handle = openSync(lock, "wx", 0o600); writeFileSync(handle, JSON.stringify({ jobId: info.id, createdAt: new Date().toISOString() }));
		const input = join(info.directory, "manifest.json"), artifacts = join(info.directory, "artifacts"); atomicJson(input, manifest);
		await worker(info, ["train", "--manifest", input, "--model-dir", artifacts], options);
		options.signal?.throwIfAborted();
		const result = JSON.parse(readFileSync(info.output, "utf8")) as { validation: ModelValidation };
		const model = registerModelVersion(projectDir, manifest.modelId, artifacts);
		return { model, jobId: info.id, logFile: info.logFile, validation: result.validation };
	} finally { if (handle !== undefined) { closeSync(handle); rmSync(lock, { force: true }); } }
}

export async function validateAccelerationModel(projectDir: string, options: ValidateModelOptions): Promise<ModelJobResult> {
	const saved = readAccelerationModel(projectDir, options.modelId);
	const version = options.version ?? saved.activeVersion ?? saved.versions.at(-1)?.version;
	if (!version) throw new Error("Model is untrained; validation needs trained weights.");
	const info = job(projectDir, "validate"), input = join(info.directory, "manifest.json");
	atomicJson(input, preparedManifest(projectDir, options.manifestFile, { modelId: options.modelId }));
	await worker(info, ["validate", "--manifest", input, "--model-dir", artifactDirectory(projectDir, options.modelId, version)], options);
	options.signal?.throwIfAborted();
	const validation = JSON.parse(readFileSync(info.output, "utf8")) as ModelValidation;
	const model = recordModelValidation(projectDir, options.modelId, version, validation);
	return { model, jobId: info.id, logFile: info.logFile, validation };
}

export async function predictAccelerationModel(projectDir: string, modelId: string, target: InferenceTarget, options: ModelRunOptions = {}): Promise<FieldPrediction> {
	options.signal?.throwIfAborted();
	validateParameters(target.parameters); for (const region of target.regions) validateRegion(region);
	let saved: ReturnType<typeof validatedModel>;
	try { saved = validatedModel(projectDir, modelId); } catch (error) { throw new ModelApplicabilityError([error instanceof Error ? error.message : String(error)]); }
	const providerFile = join(modelDirectory(projectDir, modelId), "provider.json");
	if (existsSync(providerFile)) {
		const provider = JSON.parse(readFileSync(projectFile(projectDir, providerFile), "utf8")) as PhysicsNeMoProvider;
		if (provider.modelSha256 !== saved.version.modelSha256 || provider.modelVersion !== saved.version.version) throw new ModelApplicabilityError(["External provider is bound to a different model version; explicitly configure the new version before sending fields."]);
		return predictPhysicsNeMoEndpoint(provider, { modelId, modelVersion: saved.version.version, modelSha256: saved.version.modelSha256,
			trainingDatasetHash: saved.version.datasetHash, validationId: saved.version.validationId }, target, options);
	}
	if (saved.model.kind === "physicsnemo") throw new ModelApplicabilityError(["No explicitly configured PhysicsNeMo provider exists for this model."]);
	const info = job(projectDir, "infer"), input = join(info.directory, "target.json"); atomicJson(input, target);
	await worker(info, ["infer", "--target", input, "--model-dir", saved.directory, "--validation", join(saved.directory, saved.version.validationFile ?? "validation.json")], options);
	const result = JSON.parse(readFileSync(info.output, "utf8"));
	if (result.accepted === false) throw new ModelApplicabilityError(Array.isArray(result.reasons) ? result.reasons : ["Model query is outside validated coverage."]);
	validatePrediction(result, target);
	if (result.modelId !== modelId || result.modelVersion !== saved.version.version || result.provenance?.modelSha256 !== saved.version.modelSha256) throw new Error("Prediction does not belong to the requested immutable model version.");
	return result;
}

function checkedEndpoint(value: string): URL {
	const url = new URL(value);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) throw new Error("PhysicsNeMo endpoint must use HTTPS (HTTP is limited to loopback tests); put credentials in a named environment variable.");
	return url;
}

/** Explicit configuration is required before any project geometry can leave the machine. */
export function configurePhysicsNeMoProvider(projectDir: string, modelId: string, input: { endpoint: string; tokenEnvironment?: string } | null): PhysicsNeMoProvider | null {
	const file = join(modelDirectory(projectDir, modelId), "provider.json");
	if (input === null) { rmSync(file, { force: true }); return null; }
	const saved = validatedModel(projectDir, modelId); checkedEndpoint(input.endpoint);
	if (input.tokenEnvironment && !/^[A-Z][A-Z0-9_]{0,127}$/.test(input.tokenEnvironment)) throw new Error("Token environment name must be a conventional uppercase variable name.");
	const provider: PhysicsNeMoProvider = { schemaVersion: 1, endpoint: input.endpoint, ...(input.tokenEnvironment ? { tokenEnvironment: input.tokenEnvironment } : {}),
		modelSha256: saved.version.modelSha256, modelVersion: saved.version.version };
	atomicJson(file, provider); return provider;
}

/** Version-1 provider protocol. A PhysicsNeMo deployment supplies its own trained forward model. */
export async function predictPhysicsNeMoEndpoint(provider: PhysicsNeMoProvider,
	model: { modelId: string; modelVersion: string; modelSha256: string; trainingDatasetHash: string; validationId: string },
	target: InferenceTarget, options: Pick<ModelRunOptions, "signal" | "timeoutMs" | "onProgress"> = {}): Promise<FieldPrediction> {
	const endpoint = checkedEndpoint(provider.endpoint);
	if (provider.schemaVersion !== 1 || provider.modelSha256 !== model.modelSha256 || provider.modelVersion !== model.modelVersion) throw new Error("External provider version binding differs.");
	options.signal?.throwIfAborted();
	const token = provider.tokenEnvironment ? process.env[provider.tokenEnvironment] : undefined;
	if (provider.tokenEnvironment && !token) throw new Error(`Configured provider credential environment ${provider.tokenEnvironment} is unavailable.`);
	const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	options.onProgress?.({ phase: "external-inference", details: { modelId: model.modelId, modelVersion: model.modelVersion } });
	const response = await fetch(endpoint, { method: "POST", redirect: "error", signal,
		headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
		body: JSON.stringify({ schemaVersion: 1, operation: "infer", model, target }) });
	if (!response.ok) throw new Error(`External field service returned HTTP ${response.status}; use standard initialization.`);
	if (Number(response.headers.get("content-length") ?? 0) > 512 * 1024 * 1024) throw new Error("External field result exceeds the 512 MiB budget.");
	const reader = response.body?.getReader(); if (!reader) throw new Error("External field service returned an empty response.");
	let total = 0; const chunks: Uint8Array[] = [];
	for (;;) { const chunk = await reader.read(); if (chunk.done) break; total += chunk.value.byteLength; if (total > 512 * 1024 * 1024) { await reader.cancel(); throw new Error("External field result exceeds its byte budget."); } chunks.push(chunk.value); }
	const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (result.accepted === false) throw new ModelApplicabilityError(result.reasons ?? ["External model rejected this query."]);
	validatePrediction(result, target);
	if (result.modelId !== model.modelId || result.modelVersion !== model.modelVersion || result.provenance?.modelSha256 !== model.modelSha256 ||
		result.provenance?.trainingDatasetHash !== model.trainingDatasetHash || result.provenance?.validationId !== model.validationId) throw new Error("External prediction is not bound to the requested validated model.");
	return result;
}

export async function tryPredictAccelerationModel(projectDir: string, modelId: string, target: InferenceTarget, options: ModelRunOptions = {}): Promise<
	{ accepted: true; prediction: FieldPrediction } | { accepted: false; fallback: "standard"; reasons: string[] }> {
	try { return { accepted: true, prediction: await predictAccelerationModel(projectDir, modelId, target, options) }; }
	catch (error) { options.signal?.throwIfAborted(); return { accepted: false, fallback: "standard", reasons: error instanceof ModelApplicabilityError ? error.reasons : [error instanceof Error ? error.message : String(error)] }; }
}

export const trainModel = trainAccelerationModel;
export const validateModel = validateAccelerationModel;
export const predictModel = predictAccelerationModel;
