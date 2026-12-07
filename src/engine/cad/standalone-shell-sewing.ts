/** Standalone shell source identity is explicitly separate from solid repair lineage. */
import { cadDigest, cadIndex, cadNumber, cadString } from "./cad-validity.ts";
import { cleanSource, validSource, type GeometrySource } from "./diagnostics.ts";
import { validateHealingCoverage, validateProtectedHealingJob, type HealingFaceCorrespondence, type ProtectedHealingJob, type ProtectedHealingOperation, type ProtectedHealingResult } from "./protected-healing.ts";

export interface StandaloneShellInspectJob { file: string; sourceSha256: string }
export interface StandaloneShellProduct { name: string; labelEntry: string; carrierId: string; faceCount: number; edgeCount: number; areaMm2: number }
export interface StandaloneShellInspection {
	schemaVersion: 1;
	kind: "standalone-shell-inspection";
	source: GeometrySource;
	sourceProduct: StandaloneShellProduct;
	faces: Array<{ faceIndex: number; areaMm2: number; boundsMm: number[]; normal: number[]; toleranceMm: number }>;
	edges: Array<{ edgeIndex: number; incidentFaceIndices: number[]; endsMm: [number[], number[]]; toleranceMm: number }>;
	/** Diagnostic candidates, never implicit approval to sew. */
	coincidentFreeEdgePairs: Array<[number,number]>;
}
export interface StandaloneShellSewJob extends ProtectedHealingJob { method: "sew"; bodyIndex: 0; carrierId: string }
export interface StandaloneShellSewResult {
	schemaVersion: 1;
	kind: "standalone-shell-sewing";
	sourceTopology: "standalone-shell";
	source: GeometrySource;
	sourceProduct: StandaloneShellProduct;
	operation: ProtectedHealingOperation;
	outputSha256: string;
	candidate: { name: string; volumeMm3: number; faceCount: number; edgeCount: number };
	faceCorrespondence: HealingFaceCorrespondence[];
	verification: Pick<ProtectedHealingResult["verification"], "nativeExact" | "stepReadbackExact" | "closedShell" | "toleranceIncrease" | "geometryCoverage" | "edgeTolerances" | "changedSourceFaceIndices"> & { gmshReadback: true };
	requiresNewSolidAssignments: true;
	automaticAdoption: false;
}
export type StandaloneShellSewCandidate = StandaloneShellSewResult & { outputFile: string; metadataFile: string };
const fail = (): never => { throw new Error("Malformed standalone shell evidence; no sewing candidate was accepted."); };
const positive = (v: unknown): v is number => cadNumber(v) && v > 0;
const count = (v: unknown, max: number): v is number => cadIndex(v) && v > 0 && v <= max;
const vector = (v: unknown,n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(cadNumber);
const productValid = (p: StandaloneShellProduct) => !!p && cadString(p.name,512) && cadString(p.labelEntry,512) && cadDigest(p.carrierId) &&
	count(p.faceCount,64) && p.faceCount >= 2 && count(p.edgeCount,256) && positive(p.areaMm2);
export function validateStandaloneShellInspectJob(job: StandaloneShellInspectJob): void {
	if (!job || typeof job.file !== "string" || !/\.(step|stp)$/i.test(job.file) || !cadDigest(job.sourceSha256)) fail();
}
export function validateStandaloneShellSewJob(job: StandaloneShellSewJob): void {
	validateProtectedHealingJob(job);
	if (job.method !== "sew" || job.bodyIndex !== 0 || !cadDigest(job.carrierId)) fail();
}
export function parseStandaloneShellInspection(value: unknown): StandaloneShellInspection {
	const r = value as StandaloneShellInspection;
	if (!r || r.schemaVersion !== 1 || r.kind !== "standalone-shell-inspection" || !validSource(r.source) || r.source.lengthUnit !== "mm" || !productValid(r.sourceProduct)) fail();
	const p = r.sourceProduct;
	if (!Array.isArray(r.faces) || r.faces.length !== p.faceCount || r.faces.some((f,i) => !f || f.faceIndex !== i+1 || !positive(f.areaMm2) ||
		!positive(f.toleranceMm) || !vector(f.boundsMm,6) || [0,1,2].some(k=>f.boundsMm[k]!>f.boundsMm[k+3]!) ||
		!vector(f.normal,3) || Math.abs(Math.hypot(...f.normal)-1)>1e-12)) fail();
	if (!Array.isArray(r.edges) || r.edges.length !== p.edgeCount || r.edges.some((e,i) => !e || e.edgeIndex !== i+1 || !positive(e.toleranceMm) ||
		!Array.isArray(e.incidentFaceIndices) || !e.incidentFaceIndices.length || e.incidentFaceIndices.length>2 ||
		new Set(e.incidentFaceIndices).size !== e.incidentFaceIndices.length || e.incidentFaceIndices.some(n=>!count(n,p.faceCount)) ||
		!Array.isArray(e.endsMm) || e.endsMm.length!==2 || !e.endsMm.every(v=>vector(v,3)))) fail();
	if (!Array.isArray(r.coincidentFreeEdgePairs) || r.coincidentFreeEdgePairs.length>128 || r.coincidentFreeEdgePairs.some(pair=>
		!Array.isArray(pair) || pair.length!==2 || pair[0]>=pair[1] || pair.some(i=>!count(i,p.edgeCount) || r.edges[i-1]!.incidentFaceIndices.length!==1)) ||
		new Set(r.coincidentFreeEdgePairs.map(pair=>pair.join(":"))).size!==r.coincidentFreeEdgePairs.length) fail();
	if (Math.abs(r.faces.reduce((sum,f)=>sum+f.areaMm2,0)-p.areaMm2)>Math.max(1e-10,p.areaMm2*2e-12)) fail();
	for (const [a,b] of r.coincidentFreeEdgePairs) {
		const left=r.edges[a-1]!, right=r.edges[b-1]!;
		const same=(p: number[],q: number[])=>p.every((v,i)=>Math.abs(v-q[i]!)<=1e-12);
		if (left.incidentFaceIndices[0]===right.incidentFaceIndices[0] ||
			!((same(left.endsMm[0],right.endsMm[0])&&same(left.endsMm[1],right.endsMm[1])) ||
			(same(left.endsMm[0],right.endsMm[1])&&same(left.endsMm[1],right.endsMm[0])))) fail();
	}
	return structuredClone({schemaVersion:r.schemaVersion,kind:r.kind,source:cleanSource(r.source),sourceProduct:p,faces:r.faces,edges:r.edges,coincidentFreeEdgePairs:r.coincidentFreeEdgePairs});
}
export function parseStandaloneShellSewResult(value: unknown): StandaloneShellSewResult {
	const r = value as StandaloneShellSewResult;
	if (!r || r.schemaVersion!==1 || r.kind!=="standalone-shell-sewing" || r.sourceTopology!=="standalone-shell" ||
		!validSource(r.source) || r.source.lengthUnit!=="mm" || !productValid(r.sourceProduct) ||
		!cadDigest(r.outputSha256) || r.outputSha256===r.source.sha256 || r.requiresNewSolidAssignments!==true || r.automaticAdoption!==false ||
		!r.candidate || !cadString(r.candidate.name,512) || !positive(r.candidate.volumeMm3) ||
		r.candidate.faceCount!==r.sourceProduct.faceCount || !count(r.candidate.edgeCount,256)) fail();
	validateStandaloneShellSewJob({...r.operation,file:"source.step",sourceSha256:r.source.sha256,carrierId:r.sourceProduct.carrierId} as StandaloneShellSewJob);
	const v = r.verification;
	if (!v || v.nativeExact!==true || v.stepReadbackExact!==true || v.gmshReadback!==true || v.closedShell!==true ||
		v.toleranceIncrease!==false || v.geometryCoverage!=="bidirectional-planar-area") fail();
	validateHealingCoverage(r.faceCorrespondence,r.operation,v);
	if (r.faceCorrespondence.length!==r.sourceProduct.faceCount || v.edgeTolerances.length!==r.sourceProduct.edgeCount ||
		r.candidate.edgeCount!==new Set(v.edgeTolerances.flatMap(e=>e.candidateEdgeIndices)).size) fail();
	return structuredClone({schemaVersion:r.schemaVersion,kind:r.kind,sourceTopology:r.sourceTopology,source:cleanSource(r.source),sourceProduct:r.sourceProduct,
		operation:r.operation,outputSha256:r.outputSha256,candidate:r.candidate,faceCorrespondence:r.faceCorrespondence,verification:v,requiresNewSolidAssignments:true,automaticAdoption:false});
}
