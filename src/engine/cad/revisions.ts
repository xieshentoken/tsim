/** Narrow geometry revisions: previewed plane split, never an implicit spec edit. */
import { cleanSource, validSource, validatePlane, validateProbeJob, type GeometrySource, type GeometryProbeJob, type SectionPlane } from "./diagnostics.ts";
export interface SplitGeometryJob extends SectionPlane { file: string; bodyIndices?: number[] }
export interface ApplyGeometrySplit { previewId: string; sourceSha256: string; outputFile: string }
export interface GeometrySplitResult {
	schemaVersion: 1; source: GeometrySource; operation: SectionPlane & { kind: "axisPlaneSplit"; coordinateUnit: "mm"; bodyIndices: number[] };
	before: { bodies: number; volumeMm3: number }; after: { bodies: number; volumeMm3: number };
	volumeRelativeDifference: number; changedBodyIndices: number[];
	pieces: Array<{ sourceBodyIndex: number; volumeMm3: number; minMm: number[]; maxMm: number[] }>;
	requiresRemapping: string[]; limitations: string[];
}
export interface GeometrySplitPreview extends GeometrySplitResult { previewId: string; previewedAt: string }
export interface GeometrySplitApplied extends GeometrySplitPreview { outputFile: string; metadataFile: string; outputSha256: string; appliedAt: string }
export function validateSplitJob(job: SplitGeometryJob): void { validateProbeJob(job as GeometryProbeJob); validatePlane(job); }
export function parseGeometrySplit(value: unknown): GeometrySplitResult {
	const r = value as GeometrySplitResult;
	const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
	const vector = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === "number" && Number.isFinite(n));
	if (!r || r.schemaVersion !== 1 || !validSource(r.source) || r.operation?.kind !== "axisPlaneSplit" || r.operation.coordinateUnit !== "mm" || !Array.isArray(r.operation.bodyIndices) || !r.operation.bodyIndices.length || ![r.before?.bodies, r.before?.volumeMm3, r.after?.bodies, r.after?.volumeMm3, r.volumeRelativeDifference].every(finite) || r.after.bodies <= r.before.bodies || r.volumeRelativeDifference > 1e-7 || !Array.isArray(r.changedBodyIndices) || !r.changedBodyIndices.length || !Array.isArray(r.pieces) || r.pieces.length > 128 || !Array.isArray(r.requiresRemapping) || !["materials", "boundaries", "interfaces", "heatSources"].every(s => r.requiresRemapping.includes(s)) || !Array.isArray(r.limitations) || r.limitations.some(s => typeof s !== "string")) throw new Error("Malformed geometry split output; revision was not accepted.");
	validatePlane(r.operation);
	const indices = (v: number[]) => v.length <= 32 && v.every(i => Number.isInteger(i) && i >= 0 && i < r.before.bodies) && new Set(v).size === v.length;
	if (!Number.isInteger(r.before.bodies) || !Number.isInteger(r.after.bodies) || r.before.volumeMm3 <= 0 || !indices(r.operation.bodyIndices) || !indices(r.changedBodyIndices) || r.changedBodyIndices.some(i => !r.operation.bodyIndices.includes(i)) || r.after.bodies - r.before.bodies !== r.pieces.length - r.changedBodyIndices.length || Math.abs(r.volumeRelativeDifference - Math.abs(r.after.volumeMm3 - r.before.volumeMm3) / r.before.volumeMm3) > 1e-10) throw new Error("Inconsistent geometry split counts or volume evidence.");
	for (const p of r.pieces) if (!p || !Number.isInteger(p.sourceBodyIndex) || !finite(p.sourceBodyIndex) || !finite(p.volumeMm3) || !vector(p.minMm) || !vector(p.maxMm)) throw new Error("Malformed geometry split piece evidence.");
	for (const p of r.pieces) if (!r.changedBodyIndices.includes(p.sourceBodyIndex) || p.minMm.some((v, i) => v > p.maxMm[i])) throw new Error("Inconsistent geometry split piece bounds or source body.");
	return { schemaVersion: 1, source: cleanSource(r.source),
		operation: { kind: "axisPlaneSplit", axis: r.operation.axis, positionMm: r.operation.positionMm, coordinateUnit: "mm", bodyIndices: [...r.operation.bodyIndices] },
		before: { bodies: r.before.bodies, volumeMm3: r.before.volumeMm3 }, after: { bodies: r.after.bodies, volumeMm3: r.after.volumeMm3 },
		volumeRelativeDifference: r.volumeRelativeDifference, changedBodyIndices: [...r.changedBodyIndices],
		pieces: r.pieces.map(p => ({ sourceBodyIndex: p.sourceBodyIndex, volumeMm3: p.volumeMm3, minMm: [...p.minMm], maxMm: [...p.maxMm] })),
		requiresRemapping: [...r.requiresRemapping], limitations: [...r.limitations] };
}
