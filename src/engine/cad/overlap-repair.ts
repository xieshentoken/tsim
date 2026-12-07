/** Source-bound operation and evidence for a local overlap candidate. */
import { cleanSource, validSource, type GeometrySource } from "./diagnostics.ts";
import { validateMeasuredOverlapProtection, type MeasuredOverlapProtection } from "./local-overlap.ts";

type PointMm = [number, number, number];
interface OverlapRepairOperation {
	retainBodyIndex: number;
	trimBodyIndex: number;
	boundsMm: { min: PointMm; max: PointMm };
}
export interface OverlapRepairJob extends OverlapRepairOperation {
	file: string;
	sourceSha256: string;
	backend?: "assembly";
	measuredOverlap?: MeasuredOverlapProtection;
}
export interface RepairBodyMapping {
	sourceIndex: number;
	sourceName: string;
	candidateIndex: number;
	candidateName: string;
	beforeVolumeMm3: number;
	afterVolumeMm3: number;
}
interface RepairEvidence {
	source: GeometrySource;
	outputSha256: string;
	operation: OverlapRepairOperation;
	removedVolumeMm3: number;
	residualOverlapMm3: number;
	contactAreaMm2: number;
	requiresRemapping: string[];
}
interface InstanceEvidence {
	/** Application identity follows this explicit mapping across exported revisions. */
	instanceId: string;
	sourcePath: string[];
	candidatePath: string[];
	sourceFingerprint: string;
	candidateFingerprint: string;
	sourcePlacement: number[];
	candidatePlacement: number[];
}
export interface OutsideOwnershipProof {
	method: "bidirectional-material-difference";
	sourceEmpty: boolean;
	candidateEmpty: boolean;
	symmetricDifferenceMm3: [number, number];
}
export type AssemblyRepairMapping = RepairBodyMapping & InstanceEvidence;
export type OverlapRepairResult = (RepairEvidence & { schemaVersion: 1; bodyMapping: RepairBodyMapping[] }) | (RepairEvidence & {
	schemaVersion: 2;
	bodyMapping: AssemblyRepairMapping[];
	assembly: "xde" | "imported-instances";
	verification: {
		lengthToleranceMm: number;
		volumeToleranceMm3: number;
		protectedContactAreaMm2: number;
		neighbourContacts: Array<{ sourceIndex: number; areaMm2: number }>;
		overlapCheck: "selected-pair";
		measuredProtectionSha256?: string;
		outsideOwnership?: { native: OutsideOwnershipProof; readback: OutsideOwnershipProof };
	};
});
export type OverlapRepairCandidate = OverlapRepairResult & { outputFile: string; metadataFile: string };

const sha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const point = (value: unknown): value is PointMm => Array.isArray(value) && value.length === 3 && value.every(v => typeof v === "number" && Number.isFinite(v));
const bodyIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const legacyIndex = (value: unknown) => value === 0 || value === 1;
const positive = (value: number) => Number.isFinite(value) && value > 0;
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-12, Math.max(Math.abs(a), Math.abs(b)) * 1e-8);

function validateOperation(operation: OverlapRepairOperation): void {
	if (!operation || !bodyIndex(operation.retainBodyIndex) || !bodyIndex(operation.trimBodyIndex) || operation.retainBodyIndex === operation.trimBodyIndex) {
		throw new Error("Select distinct retained and trimmed body indices from the source STEP.");
	}
	const bounds = operation.boundsMm;
	if (!bounds || !point(bounds.min) || !point(bounds.max) || bounds.min.some((min, i) => min >= bounds.max[i])) {
		throw new Error("Specify ordered finite minimum and maximum XYZ repair bounds in millimetres.");
	}
}

export function validateOverlapRepairJob(job: OverlapRepairJob): void {
	if (!job || typeof job.file !== "string" || !/\.(step|stp)$/i.test(job.file) || !sha(job.sourceSha256) || (job.backend !== undefined && job.backend !== "assembly")) {
		throw new Error("Specify a STEP file and its SHA-256 from current CAD evidence.");
	}
	validateOperation(job);
	if (job.measuredOverlap !== undefined) {
		if (job.backend !== "assembly") throw new Error("Measured overlap protection requires the assembly repair engine.");
		validateMeasuredOverlapProtection(job.measuredOverlap, job);
	}
}

export function parseOverlapRepair(value: unknown): OverlapRepairResult {
	const r = value as OverlapRepairResult;
	const fail = () => { throw new Error("Malformed overlap repair evidence; no candidate was accepted."); };
	if (!r || !([1, 2] as number[]).includes(r.schemaVersion) || !validSource(r.source) || r.source.lengthUnit !== "mm" ||
		!sha(r.outputSha256) || r.outputSha256 === r.source.sha256 ||
		!positive(r.removedVolumeMm3) || !positive(r.contactAreaMm2) || r.residualOverlapMm3 !== 0 ||
		!Array.isArray(r.bodyMapping) || r.bodyMapping.length < 2 ||
		!Array.isArray(r.requiresRemapping) || !["materials", "boundaries", "interfaces", "heatSources"].every(k => r.requiresRemapping.includes(k))) return fail();
	validateOperation(r.operation);
	for (const row of r.bodyMapping) {
		if (!row || !bodyIndex(row.sourceIndex) || !bodyIndex(row.candidateIndex) ||
			typeof row.sourceName !== "string" || !row.sourceName ||
			typeof row.candidateName !== "string" || !row.candidateName ||
			!positive(row.beforeVolumeMm3) || !positive(row.afterVolumeMm3)) return fail();
	}
	if (r.schemaVersion === 2) return parseAssembly(r, fail);
	if (r.bodyMapping.length !== 2 || !r.bodyMapping.every(row => legacyIndex(row.sourceIndex) && legacyIndex(row.candidateIndex))) return fail();
	const [retain, trim] = r.bodyMapping;
	if (retain.sourceIndex !== r.operation.retainBodyIndex || trim.sourceIndex !== r.operation.trimBodyIndex ||
		retain.candidateIndex === trim.candidateIndex || retain.sourceName === trim.sourceName ||
		retain.candidateName === trim.candidateName || !near(retain.beforeVolumeMm3, retain.afterVolumeMm3) ||
		trim.beforeVolumeMm3 <= trim.afterVolumeMm3 || !near(trim.beforeVolumeMm3 - trim.afterVolumeMm3, r.removedVolumeMm3)) return fail();
	return {
		schemaVersion: 1, source: cleanSource(r.source), outputSha256: r.outputSha256,
		operation: { retainBodyIndex: r.operation.retainBodyIndex, trimBodyIndex: r.operation.trimBodyIndex,
			boundsMm: { min: [...r.operation.boundsMm.min], max: [...r.operation.boundsMm.max] } },
		removedVolumeMm3: r.removedVolumeMm3, residualOverlapMm3: r.residualOverlapMm3, contactAreaMm2: r.contactAreaMm2,
		bodyMapping: r.bodyMapping.map(({ sourceIndex, sourceName, candidateIndex, candidateName, beforeVolumeMm3, afterVolumeMm3 }) => ({
			sourceIndex, sourceName, candidateIndex, candidateName, beforeVolumeMm3, afterVolumeMm3,
		})),
		requiresRemapping: ["materials", "boundaries", "interfaces", "heatSources"],
	};
}


function parseAssembly(r: Extract<OverlapRepairResult, { schemaVersion: 2 }>, fail: () => never): OverlapRepairResult {
	const { bodyMapping, verification } = r;
	const uuid = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
	const path = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 64 && v.every(s => typeof s === "string" && s.length > 0 && s.length <= 512);
	const placement = (v: unknown): v is number[] => Array.isArray(v) && v.length === 12 && v.every(n => typeof n === "number" && Number.isFinite(n));
	const unique = (values: unknown[]) => new Set(values).size === bodyMapping.length;
	const indexSet = (indices: number[]) => unique(indices) && indices.every(i => i < bodyMapping.length);
	if (!["xde", "imported-instances"].includes(r.assembly) || !verification ||
		verification.overlapCheck !== "selected-pair" || !positive(verification.lengthToleranceMm) ||
		verification.lengthToleranceMm > 2e-6 || !positive(verification.volumeToleranceMm3) ||
		verification.volumeToleranceMm3 > 1e-6 || !Number.isFinite(verification.protectedContactAreaMm2) ||
		verification.protectedContactAreaMm2 < 0 || !Array.isArray(verification.neighbourContacts) ||
		(verification.measuredProtectionSha256 !== undefined && !sha(verification.measuredProtectionSha256)) ||
		!indexSet(bodyMapping.map(row => row.sourceIndex)) || !indexSet(bodyMapping.map(row => row.candidateIndex)) ||
		!unique(bodyMapping.map(row => row.sourceName)) || !unique(bodyMapping.map(row => row.candidateName)) ||
		!unique(bodyMapping.map(row => row.instanceId))) return fail();
	if (verification.outsideOwnership !== undefined) {
		for (const proof of [verification.outsideOwnership.native, verification.outsideOwnership.readback]) {
			if (!proof || proof.method !== "bidirectional-material-difference" || typeof proof.sourceEmpty !== "boolean" ||
				typeof proof.candidateEmpty !== "boolean" || !Array.isArray(proof.symmetricDifferenceMm3) ||
				proof.symmetricDifferenceMm3.length !== 2 || proof.symmetricDifferenceMm3.some(volume => volume !== 0)) return fail();
		}
	}
	for (const row of bodyMapping) {
		if (!uuid(row.instanceId) || !path(row.sourcePath) || !path(row.candidatePath) ||
			!sha(row.sourceFingerprint) || !sha(row.candidateFingerprint) ||
			!placement(row.sourcePlacement) || !placement(row.candidatePlacement) ||
			row.sourcePlacement.some((v, i) => Math.abs(v - row.candidatePlacement[i]!) > (i % 4 === 3 ? verification.lengthToleranceMm : 1e-10)) ||
			(row.sourceIndex !== r.operation.trimBodyIndex && !near(row.beforeVolumeMm3, row.afterVolumeMm3))) return fail();
	}
	if (!unique(bodyMapping.map(row => JSON.stringify(row.sourcePath))) || !unique(bodyMapping.map(row => JSON.stringify(row.candidatePath)))) return fail();
	const retain = bodyMapping.find(row => row.sourceIndex === r.operation.retainBodyIndex);
	const trim = bodyMapping.find(row => row.sourceIndex === r.operation.trimBodyIndex);
	if (!retain || !trim || trim.beforeVolumeMm3 <= trim.afterVolumeMm3 ||
		Math.abs(trim.beforeVolumeMm3 - trim.afterVolumeMm3 - r.removedVolumeMm3) > verification.volumeToleranceMm3) return fail();
	const seen = new Set<number>();
	for (const neighbor of verification.neighbourContacts) {
		if (!neighbor || !bodyIndex(neighbor.sourceIndex) || neighbor.sourceIndex >= bodyMapping.length ||
			[retain.sourceIndex, trim.sourceIndex].includes(neighbor.sourceIndex) || seen.has(neighbor.sourceIndex) ||
			!positive(neighbor.areaMm2)) return fail();
		seen.add(neighbor.sourceIndex);
	}
	return {
		schemaVersion: 2, source: cleanSource(r.source), outputSha256: r.outputSha256,
		operation: { retainBodyIndex: r.operation.retainBodyIndex, trimBodyIndex: r.operation.trimBodyIndex,
			boundsMm: { min: [...r.operation.boundsMm.min], max: [...r.operation.boundsMm.max] } },
		removedVolumeMm3: r.removedVolumeMm3, residualOverlapMm3: 0, contactAreaMm2: r.contactAreaMm2,
		bodyMapping: bodyMapping.map(row => ({
			sourceIndex: row.sourceIndex, sourceName: row.sourceName, candidateIndex: row.candidateIndex, candidateName: row.candidateName,
			beforeVolumeMm3: row.beforeVolumeMm3, afterVolumeMm3: row.afterVolumeMm3, instanceId: row.instanceId,
			sourcePath: [...row.sourcePath], candidatePath: [...row.candidatePath],
			sourceFingerprint: row.sourceFingerprint, candidateFingerprint: row.candidateFingerprint,
			sourcePlacement: [...row.sourcePlacement], candidatePlacement: [...row.candidatePlacement],
		})),
		requiresRemapping: ["materials", "boundaries", "interfaces", "heatSources"],
		assembly: r.assembly,
		verification: { lengthToleranceMm: verification.lengthToleranceMm, volumeToleranceMm3: verification.volumeToleranceMm3,
			protectedContactAreaMm2: verification.protectedContactAreaMm2, overlapCheck: "selected-pair",
			...(verification.measuredProtectionSha256 && { measuredProtectionSha256: verification.measuredProtectionSha256 }),
			...(verification.outsideOwnership && { outsideOwnership: structuredClone(verification.outsideOwnership) }),
			neighbourContacts: verification.neighbourContacts.map(({ sourceIndex, areaMm2 }) => ({ sourceIndex, areaMm2 })) },
	};
}
