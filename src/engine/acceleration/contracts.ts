/** Versioned exchange contract. SI units, cell values and explicit numerical provenance. */
import type { VerificationCheck } from "../types.ts";

export const ACCELERATION_SCHEMA_VERSION = 1 as const;
export const FIELD_DIMENSIONS = {
	T: "[0 0 0 1 0 0 0]", U: "[0 1 -1 0 0 0 0]", p: "[1 -1 -2 0 0 0 0]", p_rgh: "[1 -1 -2 0 0 0 0]",
	h: "[0 2 -2 0 0 0 0]", rho: "[1 -3 0 0 0 0 0]", k: "[0 2 -2 0 0 0 0]", omega: "[0 0 -1 0 0 0 0]",
	nut: "[0 2 -1 0 0 0 0]", alphat: "[1 -1 -1 0 0 0 0]",
} as const;
export type FieldName = keyof typeof FIELD_DIMENSIONS;
export interface CellField { components: 1 | 3; dimensions: string; values: number[] }
export interface RegionGeometry { name: string; kind: "solid" | "fluid"; cellCount: number; centersM: number[]; volumesM3: number[] }
export interface SnapshotRegion extends RegionGeometry { fields: Partial<Record<FieldName, CellField>> }
export interface StageCosts { generateMs?: number; meshMs?: number; initializationMs?: number; solverMs?: number; archiveMs?: number; inferenceMs?: number; mappingMs?: number; iterations?: number }
export interface DatasetSnapshot {
	schemaVersion: 1;
	id: string;
	createdAt: string;
	provenance: {
		truth: "full-order-openfoam";
		caseId: string; runId: string; specHash: string; meshHash: string; physicsSignature: string; geometrySignature: string;
		familyId: string; trajectoryId: string; solverVersion: string; sourceSha256?: string;
		timeKind: "steady"; iteration: number; coordinateSystem: "CAD-world-SI"; exchangeVersion: "thermalsim-fields-v1";
		caseInputsHash: string;
		/** Legacy exchange name: a steady directory index, NOT elapsed physical seconds. */
		physicalTime: number;
	};
	quality: { state: string; eligibleForTraining: boolean; grade: "reference" | "warning" | "rejected"; checks: VerificationCheck[]; reasons: string[] };
	parameters: Record<string, number>;
	regions: SnapshotRegion[];
	costs: StageCosts;
}
export interface InferenceTarget {
	schemaVersion: 1; meshHash: string; physicsSignature: string; geometrySignature: string; familyId: string;
	parameters: Record<string, number>; regions: RegionGeometry[];
}
export interface FieldPrediction {
	schemaVersion: 1; modelId: string; modelVersion: string; meshHash: string; physicsSignature: string;
	provenance: { modelSha256: string; trainingDatasetHash: string; validationId: string };
	applicability: { accepted: boolean; reasons: string[] };
	quality?: { validated: boolean; [key: string]: unknown };
	regions: Array<{ name: string; fields: Partial<Record<FieldName, CellField>> }>;
}
export type InitializationPlan = { kind: "fresh" } | { kind: "history"; snapshotId?: string; allowMapping?: boolean }
	| { kind: "model"; modelId: string; familyId?: string } | { kind: "resume"; snapshotId: string };
export interface InitializationReceipt {
	schemaVersion: 1; requested: InitializationPlan; applied: "fresh" | "same-mesh" | "mapped" | "model";
	accepted: boolean; reasons: string[]; createdAt: string; elapsedMs: number; sourceSnapshotId?: string;
	modelId?: string; modelVersion?: string; modelSha256?: string; targetMeshHash?: string; fields?: string[];
	mapping?: { maxDistanceM: number; maxDistanceInCellWidths: number; maxVolumeChange: number; maxTemperatureMeanCorrectionK: number };
	/** Initialisation is never a converged solution. The regular pressure/energy solves remain mandatory. */
	pdeCorrectionRequired: boolean;
	fluxPolicy: "regenerate-from-target-velocity-and-density";
}
export interface AccelerationSettings {
	schemaVersion: 1; archiveOnVerify: boolean; reuseMeshes: boolean; initialization: InitializationPlan;
	/** Bounds JSON and raw snapshot overhead; exceeding them refuses capture without changing the run. */
	maxArchiveCells: number; maxArchiveBytes: number;
}
export interface SnapshotSummary {
	id: string; createdAt: string; runId: string; caseId: string; meshHash: string; physicsSignature: string;
	familyId: string; trajectoryId: string; eligibleForTraining: boolean; grade: DatasetSnapshot["quality"]["grade"];
	regions: Array<{ name: string; kind: "solid" | "fluid"; cells: number; fields: string[] }>; snapshotSha256: string;
}
export interface CaptureSnapshotOptions {
	familyId?: string; trajectoryId?: string;
	/** Compatibility assertion only: must exactly match all sealed Case physical parameters. */
	parameters?: Record<string, number>;
}
export interface TrainingExportOptions { snapshotIds: string[]; validationTrajectoryIds: string[]; destination?: string; modelId?: string; kind?: "pod" | "neural-field"; fieldNames?: FieldName[]; parameterNames?: string[] }
export const safeId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const digest = /^[a-f0-9]{64}$/;
export function assertId(value: unknown, label = "identifier"): asserts value is string {
	if (typeof value !== "string" || !safeId.test(value) || value === "." || value === "..") throw new Error(`Invalid ${label}.`);
}
export function validateParameters(value: unknown): asserts value is Record<string, number> {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 2000 ||
		Object.entries(value).some(([key, v]) => !key || key.length > 512 || typeof v !== "number" || !Number.isFinite(v))) throw new Error("Invalid acceleration parameters.");
}
export function validateRegion(region: RegionGeometry): void {
	assertId(region.name, "region");
	if (!["solid", "fluid"].includes(region.kind) || !Number.isSafeInteger(region.cellCount) || region.cellCount < 1 || region.cellCount > 10_000_000 ||
		!Array.isArray(region.centersM) || region.centersM.length !== 3 * region.cellCount || !region.centersM.every(Number.isFinite) ||
		!Array.isArray(region.volumesM3) || region.volumesM3.length !== region.cellCount || !region.volumesM3.every(x => Number.isFinite(x) && x > 0)) throw new Error(`Invalid cell geometry for ${region.name}.`);
}
export function validateField(name: string, field: CellField, cells: number): void {
	if (!Object.hasOwn(FIELD_DIMENSIONS, name) || field.dimensions.replace(/\s+/g, " ").trim() !== FIELD_DIMENSIONS[name as FieldName] ||
		field.components !== (name === "U" ? 3 : 1) || !Array.isArray(field.values) || field.values.length !== cells * field.components ||
		!field.values.every(Number.isFinite)) throw new Error(`Invalid dimensions, components or values for ${name}.`);
	if (["T", "p", "rho", "omega"].includes(name) && field.values.some(v => v <= 0)) throw new Error(`${name} must remain positive.`);
	if (["k", "nut", "alphat"].includes(name) && field.values.some(v => v < 0)) throw new Error(`${name} must remain nonnegative.`);
}
export function validateSnapshot(value: unknown): asserts value is DatasetSnapshot {
	const s = value as DatasetSnapshot;
	if (!s || s.schemaVersion !== 1) throw new Error("Unsupported acceleration snapshot schema; v1 is required (no implicit migration)." );
	assertId(s.id, "snapshot id");
	if (s.provenance?.truth !== "full-order-openfoam" || ![s.provenance.meshHash, s.provenance.specHash, s.provenance.physicsSignature, s.provenance.geometrySignature, s.provenance.caseInputsHash].every(x => digest.test(x)) ||
		s.provenance.timeKind !== "steady" || s.provenance.coordinateSystem !== "CAD-world-SI" || s.provenance.exchangeVersion !== "thermalsim-fields-v1" || !Number.isFinite(s.provenance.iteration) ||
		!s.provenance.runId || !s.provenance.solverVersion || !Number.isFinite(s.provenance.physicalTime) || !s.quality || !Array.isArray(s.quality.checks) ||
		!["reference", "warning", "rejected"].includes(s.quality.grade) || typeof s.quality.eligibleForTraining !== "boolean" || !Array.isArray(s.quality.reasons) || !s.quality.reasons.every(x => typeof x === "string") ||
		!["converged", "stopped", "failed", "diverged"].includes(s.quality.state) || !Number.isFinite(Date.parse(s.createdAt)) || s.provenance.iteration <= 0 || s.provenance.physicalTime !== s.provenance.iteration ||
		(s.provenance.sourceSha256 !== undefined && !digest.test(s.provenance.sourceSha256))) throw new Error("Incomplete numerical snapshot provenance or quality.");
	assertId(s.provenance.familyId, "family id"); assertId(s.provenance.trajectoryId, "trajectory id");
	if (s.quality.checks.some(c => !c || typeof c.name !== "string" || typeof c.detail !== "string" || !["pass", "warning", "fail", "notApplicable"].includes(c.status))) throw new Error("Invalid numerical verification checks.");
	const physicsPass = ["Converged", "Energy balance", "Mesh quality"].every(name => s.quality.checks.some(c => c.name === name && (c.status === "pass" || (name === "Energy balance" && c.status === "notApplicable"))));
	if (s.quality.eligibleForTraining && (s.quality.state !== "converged" || s.quality.grade !== "reference" || !physicsPass || s.quality.checks.some(c => c.status === "fail" || c.status === "warning"))) throw new Error("A failed, warned or predicted result cannot be a reference training label.");
	if (!s.costs || typeof s.costs !== "object" || Object.values(s.costs).some(x => typeof x !== "number" || !Number.isFinite(x) || x < 0)) throw new Error("Invalid numerical stage costs.");
	validateParameters(s.parameters);
	if (!Array.isArray(s.regions) || !s.regions.length || new Set(s.regions.map(r => r.name)).size !== s.regions.length) throw new Error("Invalid snapshot regions.");
	for (const r of s.regions) { validateRegion(r); if (!r.fields?.T) throw new Error(`Missing T in ${r.name}.`); for (const [name, field] of Object.entries(r.fields)) validateField(name, field, r.cellCount); }
}
export function validatePrediction(value: unknown, target: InferenceTarget): asserts value is FieldPrediction {
	const p = value as FieldPrediction;
	if (!p || p.schemaVersion !== 1 || !p.applicability?.accepted || !Array.isArray(p.applicability.reasons) || !p.quality?.validated ||
		p.meshHash !== target.meshHash || p.physicsSignature !== target.physicsSignature || !p.provenance ||
		![p.provenance.modelSha256, p.provenance.trainingDatasetHash].every(x => digest.test(x)) || !p.provenance.validationId) throw new Error("Model prediction is unvalidated, inapplicable or bound to different inputs.");
	assertId(p.modelId, "model id");
	if (typeof p.modelVersion !== "string" || !p.modelVersion || !Array.isArray(p.regions) || p.regions.length !== target.regions.length || new Set(p.regions.map(r => r.name)).size !== p.regions.length) throw new Error("Incomplete model prediction.");
	for (const r of target.regions) { const predicted = p.regions.find(x => x.name === r.name); if (!predicted?.fields?.T) throw new Error(`Missing predicted T for ${r.name}.`); for (const [name, field] of Object.entries(predicted.fields)) validateField(name, field, r.cellCount); }
}
export function validateSettings(value: unknown): asserts value is AccelerationSettings {
	const s = value as AccelerationSettings;
	if (!s || s.schemaVersion !== 1 || typeof s.archiveOnVerify !== "boolean" || typeof s.reuseMeshes !== "boolean" ||
		!Number.isSafeInteger(s.maxArchiveCells) || s.maxArchiveCells < 1 || s.maxArchiveCells > 10_000_000 || !Number.isSafeInteger(s.maxArchiveBytes) || s.maxArchiveBytes < 1024 || s.maxArchiveBytes > 16 * 1024 ** 3 ||
		!s.initialization || !["fresh", "history", "model", "resume"].includes(s.initialization.kind)) throw new Error("Invalid acceleration settings schema or limits.");
	if (s.initialization.kind === "model") { assertId(s.initialization.modelId, "model id"); if (s.initialization.familyId !== undefined) assertId(s.initialization.familyId, "family id"); }
	if (s.initialization.kind === "history" && s.initialization.allowMapping !== undefined && typeof s.initialization.allowMapping !== "boolean") throw new Error("allowMapping must be boolean.");
	if ((s.initialization.kind === "history" || s.initialization.kind === "resume") && s.initialization.snapshotId !== undefined) assertId(s.initialization.snapshotId, "snapshot id");
	if (s.initialization.kind === "resume") assertId(s.initialization.snapshotId, "snapshot id");
}
