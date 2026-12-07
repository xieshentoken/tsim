/**
 * Named face groups on a STEP model: faces picked in the viewer or selected geometrically by the
 * agent ("the sloped face of the heater block"), kept as evidence in the project and referenced
 * from the spec (geometry.faceGroups, selector { kind: 'faceGroup', id }).
 *
 * Identity is geometric, not a face number: the evidence keeps each face's display triangles (mm),
 * type, area, centroid and normal. The mesher claims every final surface whose edge midpoints lie
 * on those triangles with the same normal, so a face split by the fragment step still belongs to
 * its group, and so does the same face in a repaired revision of the file. After meshing, the
 * claimed area is compared with the recorded one: a face that moved or changed size is refused,
 * never silently re-targeted.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface CadFace {
	bodyIndex: number;
	cadName: string;
	/** Ordinal in the body's boundary as loaded (the preview's faceRanges use the same). */
	faceIndex: number;
	surfaceType: string;
	areaMm2: number;
	centroidMm: [number, number, number];
	boundsMm: [number, number, number, number, number, number];
	/** Outward unit normal, planes only. */
	normal?: [number, number, number];
	/** Display triangles, 9 numbers each, mm. */
	trianglesMm: number[];
	/** Largest gap between the display triangles and the true surface, mm. */
	chordMm: number;
}

export interface FacesResult {
	faces: CadFace[];
	bodies: number;
	coverage?: { total: number; withTriangles: number; missingTags: number[]; missingAreaMm2: number };
}

export interface FaceGroupEvidence {
	schemaVersion: 1;
	evidenceId: string;
	name: string;
	createdAt: string;
	by: "user" | "agent";
	/** How the faces were chosen: "picked in the viewer" or the agent's criteria in words. */
	how: string;
	file: string;
	fileSha256: string;
	faces: Array<Omit<CadFace, "trianglesMm"> & { trianglesMm: number[] }>;
	areaMm2: number;
}

/** What the agent can ask for; every given criterion must hold. */
export interface FaceCriteria {
	/** CAD body indices or names ('*' wildcards as in body entries). */
	bodies?: Array<number | string>;
	surfaceType?: string;
	/** Faces whose outward normal is within maxAngleDeg of this direction (planes; curved faces by their triangles' mean normal). */
	normal?: [number, number, number];
	maxAngleDeg?: number;
	/** Centroid inside this box, mm. */
	withinMm?: { min: [number, number, number]; max: [number, number, number] };
	minAreaMm2?: number;
	maxAreaMm2?: number;
	/** Keep only the n largest (after the other criteria). */
	largest?: number;
	/** Exact picks: [bodyIndex, faceIndex]. */
	picks?: Array<[number, number]>;
}

const norm = (v: number[]) => {
	const l = Math.hypot(...v);
	return v.map((x) => x / l);
};

/** The area-weighted mean normal of a face's triangles (for curved faces; outward is not known). */
export function meanNormal(f: CadFace): [number, number, number] {
	if (f.normal) return f.normal;
	const t = f.trianglesMm;
	const s = [0, 0, 0];
	let total = 0;
	for (let i = 0; i < t.length; i += 9) {
		const u = [t[i + 3] - t[i], t[i + 4] - t[i + 1], t[i + 5] - t[i + 2]];
		const v = [t[i + 6] - t[i], t[i + 7] - t[i + 1], t[i + 8] - t[i + 2]];
		const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
		s[0] += n[0];
		s[1] += n[1];
		s[2] += n[2];
		total += Math.hypot(...n);
	}
	// A closed or strongly curved face (a cylinder wall) faces no single direction.
	return total > 0 && Math.hypot(...s) > 0.5 * total ? (norm(s) as [number, number, number]) : [0, 0, 0];
}

const wildcard = (pattern: string, name: string) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);

export function selectFaces(faces: CadFace[], c: FaceCriteria): CadFace[] {
	let out = faces;
	if (c.picks?.length) out = out.filter((f) => c.picks!.some(([b, i]) => b === f.bodyIndex && i === f.faceIndex));
	if (c.bodies?.length) out = out.filter((f) => c.bodies!.some((b) => (typeof b === "number" ? b === f.bodyIndex : wildcard(b, f.cadName))));
	if (c.surfaceType) out = out.filter((f) => f.surfaceType.toLowerCase() === c.surfaceType!.toLowerCase());
	if (c.normal) {
		const n = norm(c.normal);
		const cos = Math.cos(((c.maxAngleDeg ?? 5) * Math.PI) / 180);
		out = out.filter((f) => {
			const m = meanNormal(f);
			return m[0] * n[0] + m[1] * n[1] + m[2] * n[2] >= cos - 1e-12;
		});
	}
	if (c.withinMm) out = out.filter((f) => f.centroidMm.every((x, k) => x >= c.withinMm!.min[k] - 1e-9 && x <= c.withinMm!.max[k] + 1e-9));
	if (c.minAreaMm2 !== undefined) out = out.filter((f) => f.areaMm2 >= c.minAreaMm2!);
	if (c.maxAreaMm2 !== undefined) out = out.filter((f) => f.areaMm2 <= c.maxAreaMm2!);
	if (c.largest) out = [...out].sort((a, b) => b.areaMm2 - a.areaMm2).slice(0, c.largest);
	return out;
}

export function criteriaText(c: FaceCriteria): string {
	const parts: string[] = [];
	if (c.picks?.length) parts.push(`picked faces ${c.picks.map(([b, i]) => `${b}:${i}`).join(", ")}`);
	if (c.bodies?.length) parts.push(`on ${c.bodies.join(", ")}`);
	if (c.surfaceType) parts.push(`${c.surfaceType} faces`);
	if (c.normal) parts.push(`facing (${c.normal.join(", ")}) within ${c.maxAngleDeg ?? 5}°`);
	if (c.withinMm) parts.push(`centred in (${c.withinMm.min.join(", ")})–(${c.withinMm.max.join(", ")}) mm`);
	if (c.minAreaMm2 !== undefined || c.maxAreaMm2 !== undefined) parts.push(`area ${c.minAreaMm2 ?? 0}–${c.maxAreaMm2 ?? "∞"} mm²`);
	if (c.largest) parts.push(`the ${c.largest} largest`);
	return parts.join(", ") || "all faces";
}

export const faceLine = (f: CadFace) => {
	const n = meanNormal(f);
	const facing = n.some((x) => x !== 0) ? `normal (${n.map((x) => Number(x.toFixed(3))).join(", ")})` : "curved, no single direction";
	return `${f.bodyIndex}:${f.faceIndex} ${f.cadName} ${f.surfaceType} ${Number(f.areaMm2.toPrecision(4))} mm² at (${f.centroidMm.map((x) => Number(x.toFixed(3))).join(", ")}) mm, ${facing}`;
};

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Face groups of a project: .thermal/face-groups/<evidenceId>.json, written once. */
export class FaceGroupStore {
	private readonly dir: string;
	constructor(projectDir: string) {
		this.dir = join(projectDir, ".thermal", "face-groups");
	}

	save(input: { name: string; by: "user" | "agent"; how: string; file: string; fileSha256: string; faces: CadFace[] }): { evidence: FaceGroupEvidence; evidenceSha256: string } {
		if (!input.faces.length) throw new Error("A face group needs at least one face.");
		if (input.faces.some((f) => f.trianglesMm.length < 9)) throw new Error("A face has no display triangles, so it cannot be identified on the mesh; pick another face or repair the model.");
		const evidence: FaceGroupEvidence = {
			schemaVersion: 1,
			evidenceId: randomUUID(),
			name: input.name,
			createdAt: new Date().toISOString(),
			by: input.by,
			how: input.how,
			file: input.file,
			fileSha256: input.fileSha256,
			faces: input.faces,
			areaMm2: input.faces.reduce((s, f) => s + f.areaMm2, 0),
		};
		const text = `${JSON.stringify(evidence)}\n`;
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const file = join(this.dir, `${evidence.evidenceId}.json`);
		writeFileSync(`${file}.tmp`, text, { flag: "wx", mode: 0o600 });
		renameSync(`${file}.tmp`, file);
		return { evidence, evidenceSha256: sha(text) };
	}

	load(evidenceId: string, evidenceSha256?: string): FaceGroupEvidence {
		if (!/^[0-9a-f-]{36}$/.test(evidenceId)) throw new Error("Invalid face group evidence ID.");
		const file = join(this.dir, `${evidenceId}.json`);
		if (!existsSync(file)) throw new Error(`The face group evidence ${evidenceId} is not in this project.`);
		const text = readFileSync(file, "utf8");
		if (evidenceSha256 && sha(text) !== evidenceSha256) throw new Error(`The face group evidence ${evidenceId} has changed since it was chosen; pick the faces again.`);
		return JSON.parse(text) as FaceGroupEvidence;
	}

	list(): FaceGroupEvidence[] {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => JSON.parse(readFileSync(join(this.dir, f), "utf8")) as FaceGroupEvidence)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	}
}

/** The mesher's rule for a face group: its triangles, the regions it may claim, a tolerance. */
export function faceGroupRule(name: string, evidence: FaceGroupEvidence, regions: string[]): { name: string; kind: "faces"; regions: string[]; trianglesMm: number[]; toleranceMm: number } {
	const chord = Math.max(0, ...evidence.faces.map((f) => f.chordMm ?? 0));
	const size = Math.sqrt(Math.min(...evidence.faces.map((f) => f.areaMm2)));
	return { name, kind: "faces", regions, trianglesMm: evidence.faces.flatMap((f) => f.trianglesMm), toleranceMm: Math.max(0.01, 2 * chord + 1e-3 * size) };
}
