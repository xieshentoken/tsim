/** Native indices are one-based OCCT indices, never Gmsh display ordinals. */
import { cadDigest, cadIndex, cadNumber, cadString } from "./cad-validity.ts";
import { cleanSource, validSource, type GeometrySource } from "./diagnostics.ts";
import type { AssemblyRepairMapping } from "./overlap-repair.ts";

export interface ProtectedHealingOperation {
	method: "sew" | "unify-same-domain";
	bodyIndex: number;
	selectedFaceIndices: number[];
	protectedFaceIndices: number[];
	protectedEdgeIndices: number[];
	boundsMm: { min: [number, number, number]; max: [number, number, number] };
	toleranceMm: number;
	approvedFreeEdgePairs?: Array<[number, number]>;
}
export interface ProtectedHealingJob extends ProtectedHealingOperation { file: string; sourceSha256: string }
export interface HealingFaceCorrespondence {
	bodyIndex: number;
	sourceFaceIndex: number;
	candidateFaceIndices: number[];
	sourceAreaMm2: number;
	candidateAreasMm2: number[];
	overlapAreasMm2: number[];
	historyCandidateFaceIndices: number[];
	orientationPreserved: true;
}
export interface ProtectedHealingResult {
	schemaVersion: 5;
	strategy: "protected-healing";
	assembly: "xde" | "imported-instances";
	source: GeometrySource;
	outputSha256: string;
	operation: ProtectedHealingOperation;
	bodyMapping: AssemblyRepairMapping[];
	faceCorrespondence: HealingFaceCorrespondence[];
	verification: { nativeExact: true; stepReadbackExact: true; closedShell: true; toleranceIncrease: false;
		geometryCoverage: "bidirectional-planar-area"; unchangedOtherInstances: true;
		neighbourDistances: Array<{ bodyIndex: number; beforeMm: number; nativeMm: number; readbackMm: number }>;
		edgeTolerances: Array<{ sourceEdgeIndex: number; toleranceMm: number; candidateEdgeIndices: number[]; candidateTolerancesMm: number[] }>;
		changedSourceFaceIndices: number[] };
	requiresRemapping: string[];
}
export type ProtectedHealingCandidate = ProtectedHealingResult & { outputFile: string; metadataFile: string };
const positive = (v: unknown): v is number => cadNumber(v) && v > 0;
const indices = (v: unknown, nonempty = false): v is number[] => Array.isArray(v) && (!nonempty || v.length > 0) &&
	v.length <= 4096 && v.every(i => cadIndex(i) && i > 0) && new Set(v).size === v.length;
const vector = (v: unknown, count: number): v is number[] => Array.isArray(v) && v.length === count && v.every(cadNumber);
const near = (a: number, b: number) => Math.abs(a-b) <= Math.max(1e-10, Math.abs(a)*2e-12);
const fail = (): never => { throw new Error("Malformed protected healing evidence; no candidate was accepted."); };
function validateOperation(o: ProtectedHealingOperation): void {
	if (!o || !["sew", "unify-same-domain"].includes(o.method) || !cadIndex(o.bodyIndex) ||
		!indices(o.selectedFaceIndices, true) || !indices(o.protectedFaceIndices) || !indices(o.protectedEdgeIndices) ||
		o.selectedFaceIndices.some(i => o.protectedFaceIndices.includes(i)) || !positive(o.toleranceMm) || o.toleranceMm > 1e-6 ||
		!o.boundsMm || !vector(o.boundsMm.min, 3) || !vector(o.boundsMm.max, 3) ||
		o.boundsMm.min.some((v,i) => v >= o.boundsMm.max[i]!)) fail();
	if (o.method === "sew") {
		const pairs = o.approvedFreeEdgePairs;
		if (!Array.isArray(pairs) || !pairs.length || pairs.length > 128 || pairs.some(p => !indices(p, true) || p.length !== 2) ||
			new Set(pairs.flat()).size !== pairs.length * 2 || pairs.flat().some(i => o.protectedEdgeIndices.includes(i))) fail();
	} else if (o.approvedFreeEdgePairs !== undefined && o.approvedFreeEdgePairs.length) fail();
}
export function validateProtectedHealingJob(job: ProtectedHealingJob): void {
	validateOperation(job);
	if (typeof job.file !== "string" || !/\.(step|stp)$/i.test(job.file) || !cadDigest(job.sourceSha256)) fail();
}
export function parseProtectedHealing(value: unknown): ProtectedHealingResult {
	const r = value as ProtectedHealingResult;
	if (!r || r.schemaVersion !== 5 || r.strategy !== "protected-healing" || !validSource(r.source) ||
		r.source.lengthUnit !== "mm" || !cadDigest(r.outputSha256) || r.outputSha256 === r.source.sha256 ||
		!["xde", "imported-instances"].includes(r.assembly)) fail();
	validateOperation(r.operation);
	const v = r.verification;
	if (!v || v.nativeExact !== true || v.stepReadbackExact !== true || v.closedShell !== true ||
		v.toleranceIncrease !== false || v.unchangedOtherInstances !== true || v.geometryCoverage !== "bidirectional-planar-area" ||
		!Array.isArray(r.requiresRemapping) || !["materials", "boundaries", "interfaces", "heatSources"].every(s => r.requiresRemapping.includes(s))) fail();
	const mapping = r.bodyMapping;
	if (!Array.isArray(mapping) || !mapping.length || mapping.length > 4096) fail();
	for (const row of mapping) {
		if (!row || !cadIndex(row.sourceIndex) || row.sourceIndex >= mapping.length || !cadIndex(row.candidateIndex) || row.candidateIndex >= mapping.length ||
			!cadString(row.instanceId, 128) || !cadString(row.sourceName, 512) || !cadString(row.candidateName, 512) ||
			!cadDigest(row.sourceFingerprint) || !cadDigest(row.candidateFingerprint) ||
			!positive(row.beforeVolumeMm3) || !positive(row.afterVolumeMm3) ||
			Math.abs(row.beforeVolumeMm3-row.afterVolumeMm3) > Math.max(1e-6,row.beforeVolumeMm3*2e-10) ||
			!vector(row.sourcePlacement,12) || !vector(row.candidatePlacement,12) ||
			row.sourcePlacement.some((a,i) => Math.abs(a-row.candidatePlacement[i]!) > (i%4 === 3 ? 1e-12 : 1e-13)) ||
			![row.sourcePath,row.candidatePath].every(path => Array.isArray(path) && path.length > 0 && path.length <= 64 && path.every(s => cadString(s,512)))) fail();
	}
	for (const key of ["sourceIndex", "candidateIndex", "instanceId"] as const) if (new Set(mapping.map(row => row[key])).size !== mapping.length) fail();
	if (!mapping.some(row => row.sourceIndex === r.operation.bodyIndex)) fail();
	if (!Array.isArray(v.neighbourDistances) || v.neighbourDistances.length !== mapping.length-1 ||
		new Set(v.neighbourDistances.map(row => row.bodyIndex)).size !== mapping.length-1 ||
		v.neighbourDistances.some(row => !row || !cadIndex(row.bodyIndex) || row.bodyIndex >= mapping.length || row.bodyIndex === r.operation.bodyIndex ||
			![row.beforeMm,row.nativeMm,row.readbackMm].every(n => cadNumber(n) && n >= 0) ||
			[row.nativeMm,row.readbackMm].some(n => (n>0) !== (row.beforeMm>0) || Math.abs(n-row.beforeMm)>1e-12))) fail();
	validateHealingCoverage(r.faceCorrespondence,r.operation,r.verification);
	const { schemaVersion, strategy, assembly, outputSha256, operation, bodyMapping, faceCorrespondence, verification } = r;
	return structuredClone({ schemaVersion, strategy, assembly, source: cleanSource(r.source), outputSha256,
		operation, bodyMapping, faceCorrespondence, verification,
		requiresRemapping: ["materials", "boundaries", "interfaces", "heatSources"] });
}

/** Shared geometric evidence checks; standalone shells do not invent source solids. */
export function validateHealingCoverage(rows: HealingFaceCorrespondence[], operation: ProtectedHealingOperation, v: Pick<ProtectedHealingResult["verification"], "edgeTolerances" | "changedSourceFaceIndices">): void {
	if (!Array.isArray(rows) || !rows.length || rows.length > 4096) fail();
	const reverse = new Map<number, { area: number; covered: number }>();
	for (const [i,row] of rows.entries()) {
		if (!row || row.bodyIndex !== operation.bodyIndex || row.sourceFaceIndex !== i+1 || row.orientationPreserved !== true ||
			!indices(row.candidateFaceIndices,true) || !indices(row.historyCandidateFaceIndices) ||
			row.historyCandidateFaceIndices.some(j => !row.candidateFaceIndices.includes(j)) || !positive(row.sourceAreaMm2) ||
			!Array.isArray(row.candidateAreasMm2) || !Array.isArray(row.overlapAreasMm2) ||
			row.candidateAreasMm2.length !== row.candidateFaceIndices.length || row.overlapAreasMm2.length !== row.candidateFaceIndices.length ||
			!row.candidateAreasMm2.every(positive) || !row.overlapAreasMm2.every(positive) ||
			!near(row.sourceAreaMm2,row.overlapAreasMm2.reduce((a,b) => a+b,0))) fail();
		for (const [k,index] of row.candidateFaceIndices.entries()) {
			const area = row.candidateAreasMm2[k]!, covered = row.overlapAreasMm2[k]!;
			if (covered > area + Math.max(1e-10,area*2e-12)) fail();
			const previous = reverse.get(index);
			if (previous && !near(previous.area,area)) fail();
			reverse.set(index,{area,covered:covered+(previous?.covered ?? 0)});
		}
		if (!operation.selectedFaceIndices.includes(i+1) && (row.candidateFaceIndices.length !== 1 || !near(row.sourceAreaMm2,row.candidateAreasMm2[0]!))) fail();
	}
	if (operation.selectedFaceIndices.some(i => i > rows.length) || operation.protectedFaceIndices.some(i => i > rows.length) ||
		[...reverse.values()].some(row => !near(row.area,row.covered)) ||
		[...reverse.keys()].some(i => i > reverse.size)) fail();
	if (!indices(v.changedSourceFaceIndices,true) || v.changedSourceFaceIndices.some(i => !operation.selectedFaceIndices.includes(i)) ||
		!Array.isArray(v.edgeTolerances) || !v.edgeTolerances.length || v.edgeTolerances.length > 4096 ||
		v.edgeTolerances.some((row,i) => !row || row.sourceEdgeIndex !== i+1 || !positive(row.toleranceMm) ||
			!indices(row.candidateEdgeIndices) || !Array.isArray(row.candidateTolerancesMm) ||
			row.candidateTolerancesMm.length !== row.candidateEdgeIndices.length ||
			row.candidateTolerancesMm.some(tol => !positive(tol) || tol > row.toleranceMm+1e-12) ||
			(operation.protectedEdgeIndices.includes(i+1) && !row.candidateEdgeIndices.length))) fail();
}
