import { cadDigest, cadEvidenceId, cadIndex, cadNumber, cadString } from "./cad-validity.ts";
import { cleanSource, validSource, type GeometrySource } from "./diagnostics.ts";
import { parseOverlapRepair, type AssemblyRepairMapping, type OverlapRepairCandidate, type OverlapRepairResult } from "./overlap-repair.ts";

import { parseReconstruction, type ReconstructionCandidate, type ReconstructionResult } from "./reconstruction.ts";
import { parseProtectedHealing, type ProtectedHealingCandidate, type ProtectedHealingResult } from "./protected-healing.ts";

interface PcurveRepairOperation {
	bodyIndex: number;
	boundsMm: { min: [number, number, number]; max: [number, number, number] };
	cadValidityEvidenceId: string;
}
export interface PcurveRepairJob extends PcurveRepairOperation { file: string; sourceSha256: string }
interface PcurveRepairRelation {
	faceIndex: number;
	edgeIndex: number;
	toleranceMm: number;
	deviationBeforeMm: number;
	deviationAfterMm: number;
}
export interface PcurveRepairResult {
	schemaVersion: 3;
	strategy: "pcurve-reprojection";
	assembly: "xde" | "imported-instances";
	source: GeometrySource;
	outputSha256: string;
	operation: PcurveRepairOperation;
	bodyMapping: AssemblyRepairMapping[];
	verification: {
		reprojected: PcurveRepairRelation[];
		nativeExact: true;
		stepReadbackExact: true;
		toleranceIncrease: false;
		protectedGeometry: "unchanged-3d-and-isolated-faces";
		exchangeBooleanChecks: number;
	};
	requiresRemapping: string[];
}
export type PcurveRepairCandidate = PcurveRepairResult & { outputFile: string; metadataFile: string };
export type CadRepairResult = OverlapRepairResult | PcurveRepairResult | ReconstructionResult | ProtectedHealingResult;
export type CadRepairCandidate = OverlapRepairCandidate | PcurveRepairCandidate | ReconstructionCandidate | ProtectedHealingCandidate;

const MAX_PCURVE_EDITS = 16;
const SETTINGS = ["materials", "boundaries", "interfaces", "heatSources"];
const vector = (values: unknown, count: number): values is number[] => Array.isArray(values) && values.length === count && values.every(cadNumber);
function operationValid(operation: PcurveRepairOperation): boolean {
	return !!operation && cadIndex(operation.bodyIndex) && cadEvidenceId(operation.cadValidityEvidenceId) &&
		!!operation.boundsMm && vector(operation.boundsMm.min, 3) && vector(operation.boundsMm.max, 3) &&
		operation.boundsMm.min.every((min, i) => min < operation.boundsMm.max[i]!);
}
export function validatePcurveRepairJob(job: PcurveRepairJob): void {
	if (!operationValid(job) || typeof job.file !== "string" || !/\.(step|stp)$/i.test(job.file) || !cadDigest(job.sourceSha256)) {
		throw new Error("Specify the STEP source, saved validity evidence, selected body and finite bounds in millimetres.");
	}
}
const path = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= 64 && value.every(segment => cadString(segment, 512));
function checkMapping(row: AssemblyRepairMapping, count: number): boolean {
	return !!row && cadEvidenceId(row.instanceId) && cadIndex(row.sourceIndex) && row.sourceIndex < count &&
		cadIndex(row.candidateIndex) && row.candidateIndex < count && cadString(row.sourceName, 512) &&
		cadString(row.candidateName, 512) && path(row.sourcePath) && path(row.candidatePath) &&
		cadDigest(row.sourceFingerprint) && cadDigest(row.candidateFingerprint) &&
		cadNumber(row.beforeVolumeMm3) && row.beforeVolumeMm3 > 0 && cadNumber(row.afterVolumeMm3) && row.afterVolumeMm3 > 0 &&
		Math.abs(row.beforeVolumeMm3 - row.afterVolumeMm3) <= Math.max(1e-6, Math.max(row.beforeVolumeMm3, row.afterVolumeMm3) * 2e-10) &&
		vector(row.sourcePlacement, 12) && vector(row.candidatePlacement, 12) &&
		row.sourcePlacement.every((value, i) => Math.abs(value - row.candidatePlacement[i]!) <= (i % 4 === 3 ? 1e-12 : 1e-13));
}
function checkRelation(row: PcurveRepairRelation): boolean {
	return !!row && cadIndex(row.faceIndex) && row.faceIndex > 0 && cadIndex(row.edgeIndex) && row.edgeIndex > 0 &&
		cadNumber(row.toleranceMm) && row.toleranceMm > 0 && cadNumber(row.deviationBeforeMm) &&
		row.deviationBeforeMm > row.toleranceMm && cadNumber(row.deviationAfterMm) && row.deviationAfterMm >= 0 &&
		row.deviationAfterMm <= row.toleranceMm;
}

export function parsePcurveRepair(value: unknown): PcurveRepairResult {
	const r = value as PcurveRepairResult;
	const fail = () => { throw new Error("Malformed pcurve repair evidence; no candidate was accepted."); };
	if (!r || r.schemaVersion !== 3 || r.strategy !== "pcurve-reprojection" || !validSource(r.source) ||
		r.source.lengthUnit !== "mm" || !cadDigest(r.outputSha256) || r.source.sha256 === r.outputSha256 ||
		!["xde", "imported-instances"].includes(r.assembly) || !operationValid(r.operation) ||
		!Array.isArray(r.bodyMapping) || r.bodyMapping.length === 0 ||
		!r.bodyMapping.every(row => checkMapping(row, r.bodyMapping.length)) ||
		!r.bodyMapping.some(row => row.sourceIndex === r.operation.bodyIndex) ||
		!Array.isArray(r.requiresRemapping) || SETTINGS.some(item => !r.requiresRemapping.includes(item))) return fail();
	for (const key of ["instanceId", "sourceIndex", "candidateIndex", "sourceName", "candidateName", "sourcePath", "candidatePath"] as const) {
		if (new Set(r.bodyMapping.map(row => JSON.stringify(row[key]))).size !== r.bodyMapping.length) return fail();
	}
	const v = r.verification;
	if (!v || v.nativeExact !== true || v.stepReadbackExact !== true || v.toleranceIncrease !== false ||
		v.protectedGeometry !== "unchanged-3d-and-isolated-faces" || v.exchangeBooleanChecks !== r.bodyMapping.length * 2 ||
		!Array.isArray(v.reprojected) || v.reprojected.length === 0 || v.reprojected.length > MAX_PCURVE_EDITS ||
		!v.reprojected.every(checkRelation) ||
		new Set(v.reprojected.map(row => `${row.faceIndex}:${row.edgeIndex}`)).size !== v.reprojected.length) return fail();
	const { schemaVersion, strategy, assembly, source, outputSha256, operation, bodyMapping, verification } = r;
	return { schemaVersion, strategy, assembly, source: cleanSource(source), outputSha256, operation, bodyMapping, verification, requiresRemapping: [...SETTINGS] };
}

export function parseCadRepair(value: unknown): CadRepairResult {
	const version = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
	if (version === 5) return parseProtectedHealing(value);
	if (version === 4) return parseReconstruction(value);
	return version === 3 ? parsePcurveRepair(value) : parseOverlapRepair(value);
}
