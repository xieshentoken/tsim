/** Bounded, read-only CAD evidence. All public coordinates use millimetres. */
export type Axis = "x" | "y" | "z";
export interface SectionPlane { axis: Axis; positionMm: number }
export interface GeometryProbeJob { file: string; sections?: SectionPlane[]; bodyIndices?: number[] }
export interface GeometrySource { sha256: string; sizeBytes: number; lengthUnit: string; coordinateUnit: "mm" }
export interface GeometryBodyEvidence {
	index: number; cadName: string; minMm: number[]; maxMm: number[];
	/** Bounding-box extent, NOT a measurement of local wall thickness. */
	bboxMinExtentMm: number; volumeMm3: number; surfaceMm2: number;
	faceCount: number; boundaryShellCount: number;
}
export interface SectionEvidence extends SectionPlane {
	bodyIndex: number; areaMm2: number; faceCount: number;
	faces: Array<{ areaMm2: number; minMm: number[]; maxMm: number[] }>;
	truncated: boolean;
}
export interface GeometryPreparation { durationMs: number; budgetMs: number; cacheHit: boolean }
export interface GeometryProbeResult {
	/** Preparation has its own budget; durationMs covers the probe, including warm model loading. */
	preparation?: GeometryPreparation;
	schemaVersion: 1; source: GeometrySource; measuredAt: string; durationMs: number;
	totals: { bodies: number; volumeMm3: number };
	bodies: GeometryBodyEvidence[]; sections: SectionEvidence[];
	limits: { maxBodies: number; maxSections: number; maxSectionFaces: number; maxTimeMs: number; maxOutputBytes: number; bodiesTruncated: boolean };
	limitations: string[];
}
export const PROBE_LIMITS = { maxBodies: 32, maxSections: 12, maxSectionFaces: 64, maxTimeMs: 120_000, maxOutputBytes: 2 * 1024 * 1024 } as const;
export function evidenceTimeout(requested?: number): number {
	if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) throw new Error("Geometry evidence timeout must be a positive finite number.");
	return Math.min(PROBE_LIMITS.maxTimeMs, requested ?? 60_000);
}

export function validateProbeJob(job: GeometryProbeJob): void {
	if (!job || typeof job.file !== "string" || !/\.(step|stp)$/i.test(job.file)) throw new Error("Geometry evidence requires a STEP file.");
	if (job.sections !== undefined && (!Array.isArray(job.sections) || job.sections.length > PROBE_LIMITS.maxSections)) throw new Error(`At most ${PROBE_LIMITS.maxSections} section planes may be probed at once.`);
	for (const plane of job.sections ?? []) validatePlane(plane);
	if (job.bodyIndices !== undefined && (!Array.isArray(job.bodyIndices) || !job.bodyIndices.length || job.bodyIndices.length > PROBE_LIMITS.maxBodies || job.bodyIndices.some(i => !Number.isInteger(i) || i < 0) || new Set(job.bodyIndices).size !== job.bodyIndices.length)) throw new Error(`Select 1–${PROBE_LIMITS.maxBodies} distinct non-negative body indices.`);
}
export function validatePlane(plane: SectionPlane): void {
	if (!plane || !["x", "y", "z"].includes(plane.axis) || !Number.isFinite(plane.positionMm)) throw new Error("A section plane requires axis x, y or z and a finite positionMm.");
}

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function vector(value: unknown): boolean { return Array.isArray(value) && value.length === 3 && value.every(v => typeof v === "number" && Number.isFinite(v)); }
export function validSource(value: unknown): value is GeometrySource { return object(value) && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) && finite(value.sizeBytes) && ["m", "mm", "um", "cm", "in", "unknown"].includes(String(value.lengthUnit)) && value.coordinateUnit === "mm"; }
export function cleanSource(source: GeometrySource): GeometrySource { return { sha256: source.sha256, sizeBytes: source.sizeBytes, lengthUnit: source.lengthUnit, coordinateUnit: "mm" }; }
/** Reject malformed worker output before it can become engineering evidence. */
export function parseGeometryProbe(value: unknown): GeometryProbeResult {
	const bad = () => { throw new Error("Malformed geometry probe output; no evidence was accepted."); };
	if (!object(value) || value.schemaVersion !== 1 || !validSource(value.source) || !finite(value.durationMs) || typeof value.measuredAt !== "string" || !object(value.totals) || !finite(value.totals.bodies) || !finite(value.totals.volumeMm3)) return bad();
	if (!Array.isArray(value.bodies) || value.bodies.length > PROBE_LIMITS.maxBodies || !Array.isArray(value.sections) || value.sections.length > PROBE_LIMITS.maxBodies * PROBE_LIMITS.maxSections || !Array.isArray(value.limitations) || value.limitations.some(v => typeof v !== "string") || !object(value.limits)) return bad();
	for (const b of value.bodies) if (!object(b) || !Number.isInteger(b.index) || !finite(b.index) || typeof b.cadName !== "string" || !vector(b.minMm) || !vector(b.maxMm) || typeof b.volumeMm3 !== "number" || !Number.isFinite(b.volumeMm3) || ![b.bboxMinExtentMm, b.surfaceMm2, b.faceCount, b.boundaryShellCount].every(finite)) return bad();
	for (const s of value.sections) {
		if (!object(s) || !["x", "y", "z"].includes(String(s.axis)) || typeof s.positionMm !== "number" || !Number.isFinite(s.positionMm) || !finite(s.bodyIndex) || !finite(s.areaMm2) || !finite(s.faceCount) || typeof s.truncated !== "boolean" || !Array.isArray(s.faces) || s.faces.length > PROBE_LIMITS.maxSectionFaces) return bad();
		for (const f of s.faces) if (!object(f) || !finite(f.areaMm2) || !vector(f.minMm) || !vector(f.maxMm)) return bad();
	}
	for (const key of ["maxBodies", "maxSections", "maxSectionFaces", "maxTimeMs", "maxOutputBytes"]) if (!finite(value.limits[key])) return bad();
	if (typeof value.limits.bodiesTruncated !== "boolean") return bad();
	if (value.preparation !== undefined && (!object(value.preparation) || !finite(value.preparation.durationMs) || !finite(value.preparation.budgetMs) || value.preparation.budgetMs <= 0 || typeof value.preparation.cacheHit !== "boolean")) return bad();
	const r = value as unknown as GeometryProbeResult;
	if (!Number.isInteger(r.totals.bodies) || r.totals.bodies < r.bodies.length || new Set(r.bodies.map(b => b.index)).size !== r.bodies.length || r.limits.bodiesTruncated !== (r.bodies.length < r.totals.bodies) || !Number.isFinite(Date.parse(r.measuredAt))) return bad();
	if (r.limits.maxBodies !== PROBE_LIMITS.maxBodies || r.limits.maxSections !== PROBE_LIMITS.maxSections || r.limits.maxSectionFaces !== PROBE_LIMITS.maxSectionFaces || r.limits.maxOutputBytes !== PROBE_LIMITS.maxOutputBytes || r.limits.maxTimeMs <= 0 || r.limits.maxTimeMs > PROBE_LIMITS.maxTimeMs) return bad();
	for (const b of r.bodies) if (b.index >= r.totals.bodies || !Number.isInteger(b.faceCount) || !Number.isInteger(b.boundaryShellCount) || b.minMm.some((v, i) => v > b.maxMm[i])) return bad();
	for (const s of r.sections) if (!r.bodies.some(b => b.index === s.bodyIndex) || !Number.isInteger(s.faceCount) || s.faceCount < s.faces.length || s.truncated !== (s.faceCount > s.faces.length)) return bad();
	return {
		...(r.preparation ? { preparation: { ...r.preparation } } : {}),
		schemaVersion: 1, source: cleanSource(r.source), measuredAt: r.measuredAt, durationMs: r.durationMs,
		totals: { bodies: r.totals.bodies, volumeMm3: r.totals.volumeMm3 },
		bodies: r.bodies.map(b => ({ index: b.index, cadName: b.cadName, minMm: [...b.minMm], maxMm: [...b.maxMm], bboxMinExtentMm: b.bboxMinExtentMm, volumeMm3: b.volumeMm3, surfaceMm2: b.surfaceMm2, faceCount: b.faceCount, boundaryShellCount: b.boundaryShellCount })),
		sections: r.sections.map(s => ({ axis: s.axis, positionMm: s.positionMm, bodyIndex: s.bodyIndex, areaMm2: s.areaMm2, faceCount: s.faceCount, truncated: s.truncated, faces: s.faces.map(f => ({ areaMm2: f.areaMm2, minMm: [...f.minMm], maxMm: [...f.maxMm] })) })),
		limits: { maxBodies: r.limits.maxBodies, maxSections: r.limits.maxSections, maxSectionFaces: r.limits.maxSectionFaces, maxTimeMs: r.limits.maxTimeMs, maxOutputBytes: r.limits.maxOutputBytes, bodiesTruncated: r.limits.bodiesTruncated },
		limitations: [...r.limitations],
	};
}
