/** Immutable model versions. An empty registry never implies a pretrained industrial model. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertId, digest } from "./contracts.ts";

export type AccelerationModelKind = "pod" | "neural-field" | "physicsnemo";
export type ModelStatus = "untrained" | "trained" | "validated" | "failed";
export interface ModelValidation {
	schemaVersion: 1; id: string; modelSha256: string; datasetHash: string; trainingDatasetHash: string;
	passed: boolean; reasons: string[]; samples: Array<{ id: string; metrics: Record<string, Record<string, number>>; outOfDomain?: string[] }>;
	groupBy: "trajectoryId" | "familyId"; trainingGroups: string[]; validationGroups: string[]; createdAt?: string;
	thresholds?: Record<string, Record<string, number>>; scope?: string;
}
export interface ModelVersion {
	version: string; status: "trained" | "validated"; createdAt: string;
	modelSha256: string; weightsSha256: string; datasetHash: string; artifactDirectory: string;
	physicsSignature: string; parameterBounds: Record<string, [number, number]>; fieldNames: string[];
	validationId: string; validationPassed: boolean; validationReasons: string[]; architecture: string;
	meshHash?: string; trainingSeconds?: number;
	validationFile?: string; validationSha256?: string;
}
export interface AccelerationModel {
	schemaVersion: 1; id: string; kind: AccelerationModelKind; status: ModelStatus;
	createdAt: string; updatedAt: string; description?: string; activeVersion?: string; versions: ModelVersion[];
}
export interface ModelArtifact {
	schemaVersion: 1; modelId: string; version: string; kind: AccelerationModelKind; weightsSha256: string;
	datasetHash: string; physicsSignature: string; parameterBounds: Record<string, [number, number]>;
	parameterNames: string[]; fieldNames: string[]; architecture: string; meshHash?: string; trainingSeconds?: number;
	[key: string]: unknown;
}

export function accelerationRoot(projectDir: string): string {
	const project = realpathSync(projectDir);
	let path = project;
	for (const part of [".thermal", "acceleration"]) {
		path = join(path, part);
		if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) throw new Error("Acceleration storage must be a project-local directory.");
		mkdirSync(path, { recursive: true });
	}
	return path;
}

export function projectFile(projectDir: string, file: string): string {
	const root = realpathSync(projectDir), path = realpathSync(resolve(root, file)), rel = relative(root, path);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !lstatSync(path).isFile()) throw new Error("Model input must be a regular file in this project.");
	return path;
}

export function modelDirectory(projectDir: string, id: string): string {
	assertId(id, "model id");
	const root = join(accelerationRoot(projectDir), "models");
	if (existsSync(root) && lstatSync(root).isSymbolicLink()) throw new Error("Model directory cannot be linked.");
	mkdirSync(root, { recursive: true });
	const path = join(root, id);
	if (existsSync(path) && (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory())) throw new Error("Model directory cannot be linked.");
	return path;
}

export function sha256File(file: string): string { return createHash("sha256").update(readFileSync(file)).digest("hex"); }
export function atomicJson(file: string, value: unknown): void {
	const tmp = `${file}.${randomUUID()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
	renameSync(tmp, file);
}

export function createAccelerationModel(projectDir: string, input: { id: string; kind: AccelerationModelKind; description?: string }): AccelerationModel {
	if (!["pod", "neural-field", "physicsnemo"].includes(input.kind)) throw new Error("Unknown acceleration model kind.");
	const path = modelDirectory(projectDir, input.id);
	mkdirSync(path, { recursive: true });
	const now = new Date().toISOString();
	const model: AccelerationModel = { schemaVersion: 1, id: input.id, kind: input.kind, status: "untrained", createdAt: now, updatedAt: now,
		...(input.description ? { description: input.description.slice(0, 4000) } : {}), versions: [] };
	writeFileSync(join(path, "registry.json"), `${JSON.stringify(model, null, 2)}\n`, { flag: "wx", mode: 0o600 });
	return model;
}

export function readAccelerationModel(projectDir: string, id: string): AccelerationModel {
	const file = join(modelDirectory(projectDir, id), "registry.json");
	if (!existsSync(file)) throw new Error(`Unknown acceleration model '${id}'; create or train it first.`);
	const model = JSON.parse(readFileSync(file, "utf8")) as AccelerationModel;
	if (model.schemaVersion !== 1 || model.id !== id || !Array.isArray(model.versions) || !["pod", "neural-field", "physicsnemo"].includes(model.kind)) throw new Error("Invalid model registry.");
	return model;
}

export function listAccelerationModels(projectDir: string): AccelerationModel[] {
	const root = join(accelerationRoot(projectDir), "models");
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && existsSync(join(root, e.name, "registry.json")))
		.map(e => readAccelerationModel(projectDir, e.name)).sort((a, b) => a.id.localeCompare(b.id));
}

export function artifactDirectory(projectDir: string, id: string, version: string): string {
	assertId(version, "model version");
	const path = join(modelDirectory(projectDir, id), "versions", version);
	if (existsSync(path) && realpathSync(path) !== path) throw new Error("Model artifact directory cannot be linked.");
	return path;
}

export function validateValidationReport(report: ModelValidation, metadata: ModelArtifact, modelSha256: string): void {
	if (report.schemaVersion !== 1 || report.modelSha256 !== modelSha256 || report.trainingDatasetHash !== metadata.datasetHash || !digest.test(report.datasetHash) ||
		!report.id || !Array.isArray(report.reasons) || !Array.isArray(report.samples) || !report.samples.length || typeof report.passed !== "boolean" ||
		!Array.isArray(report.trainingGroups) || !Array.isArray(report.validationGroups) || !report.validationGroups.length ||
		report.validationGroups.some(group => report.trainingGroups.includes(group))) throw new Error("Validation is not independent or is bound to a different model/dataset.");
	if (report.passed && (report.reasons.length || report.samples.some(s => !s.metrics || !Object.keys(s.metrics).length || s.outOfDomain?.length ||
		Object.values(s.metrics).some(field => Object.values(field).some(v => !Number.isFinite(v) || v < 0))))) throw new Error("Invalid passing validation report.");
}

/** Called only after the isolated worker finished and all artifact hashes were checked. */
export function registerModelVersion(projectDir: string, id: string, staging: string): AccelerationModel {
	const model = readAccelerationModel(projectDir, id);
	const metadataFile = projectFile(projectDir, join(staging, "model.json"));
	const metadata = JSON.parse(readFileSync(metadataFile, "utf8")) as ModelArtifact;
	const weightsFile = projectFile(projectDir, join(staging, "weights.npz"));
	const modelSha256 = sha256File(metadataFile), weightsSha256 = sha256File(weightsFile);
	if (metadata.schemaVersion !== 1 || metadata.modelId !== id || metadata.kind !== model.kind || metadata.weightsSha256 !== weightsSha256 ||
		![metadata.datasetHash, metadata.physicsSignature].every(x => digest.test(x))) throw new Error("Training artifact identity or checksum differs from its registry.");
	const validation = JSON.parse(readFileSync(projectFile(projectDir, join(staging, "validation.json")), "utf8")) as ModelValidation;
	validateValidationReport(validation, metadata, modelSha256);
	const destination = artifactDirectory(projectDir, id, metadata.version);
	if (existsSync(destination)) throw new Error("Model versions are immutable; select a new version.");
	mkdirSync(join(modelDirectory(projectDir, id), "versions"), { recursive: true });
	renameSync(staging, destination);
	const row: ModelVersion = { version: metadata.version, status: validation.passed ? "validated" : "trained", createdAt: new Date().toISOString(),
		modelSha256, weightsSha256, datasetHash: metadata.datasetHash, artifactDirectory: relative(realpathSync(projectDir), destination),
		physicsSignature: metadata.physicsSignature, parameterBounds: metadata.parameterBounds, fieldNames: metadata.fieldNames,
		validationId: validation.id, validationPassed: validation.passed, validationReasons: validation.reasons,
		architecture: metadata.architecture, ...(metadata.meshHash ? { meshHash: metadata.meshHash } : {}), trainingSeconds: metadata.trainingSeconds };
	row.validationFile = "validation.json"; row.validationSha256 = sha256File(join(destination, "validation.json"));
	model.versions.push(row); model.updatedAt = row.createdAt;
	if (validation.passed) { model.activeVersion = row.version; model.status = "validated"; }
	else if (!model.activeVersion) model.status = "trained";
	atomicJson(join(modelDirectory(projectDir, id), "registry.json"), model);
	return model;
}

/** Append a new held-out evaluation; model weights remain unchanged. */
export function recordModelValidation(projectDir: string, id: string, versionId: string, report: ModelValidation): AccelerationModel {
	const model = readAccelerationModel(projectDir, id), version = model.versions.find(row => row.version === versionId);
	if (!version) throw new Error("Unknown model version.");
	const directory = artifactDirectory(projectDir, id, versionId);
	const metadata = JSON.parse(readFileSync(projectFile(projectDir, join(directory, "model.json")), "utf8")) as ModelArtifact;
	if (sha256File(join(directory, "model.json")) !== version.modelSha256 || sha256File(join(directory, "weights.npz")) !== version.weightsSha256) throw new Error("Model changed before validation registration.");
	validateValidationReport(report, metadata, version.modelSha256);
	const rel = join("validations", `${randomUUID()}.json`);
	mkdirSync(join(directory, "validations"), { recursive: true });
	writeFileSync(join(directory, rel), JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
	Object.assign(version, { status: report.passed ? "validated" : "trained", validationFile: rel, validationSha256: sha256File(join(directory, rel)),
		validationId: report.id, validationPassed: report.passed, validationReasons: report.reasons });
	if (report.passed) { model.activeVersion = versionId; model.status = "validated"; }
	else if (model.activeVersion === versionId) { delete model.activeVersion; model.status = "trained"; }
	model.updatedAt = new Date().toISOString(); atomicJson(join(modelDirectory(projectDir, id), "registry.json"), model);
	return model;
}

export function validatedModel(projectDir: string, id: string): { model: AccelerationModel; version: ModelVersion; directory: string; metadata: ModelArtifact } {
	const model = readAccelerationModel(projectDir, id);
	const version = model.versions.find(v => v.version === model.activeVersion && v.status === "validated" && v.validationPassed);
	if (!version) throw new Error(`Model '${id}' is ${model.status}; no independently validated version is active.`);
	const directory = artifactDirectory(projectDir, id, version.version);
	const metadataFile = projectFile(projectDir, join(directory, "model.json"));
	const weightsFile = projectFile(projectDir, join(directory, "weights.npz"));
	if (sha256File(metadataFile) !== version.modelSha256 || sha256File(weightsFile) !== version.weightsSha256) throw new Error("Registered model artifacts changed; refusing inference.");
	const metadata = JSON.parse(readFileSync(metadataFile, "utf8")) as ModelArtifact;
	const validationFile = projectFile(projectDir, join(directory, version.validationFile ?? "validation.json"));
	if (version.validationSha256 && sha256File(validationFile) !== version.validationSha256) throw new Error("Model validation evidence changed.");
	const report = JSON.parse(readFileSync(validationFile, "utf8")) as ModelValidation;
	validateValidationReport(report, metadata, version.modelSha256);
	if (!report.passed || report.id !== version.validationId) throw new Error("Active model no longer has its registered validation evidence.");
	return { model, version, directory, metadata };
}

// Concise aliases for programmatic integrations.
export const createModel = createAccelerationModel;
export const listModels = listAccelerationModels;
