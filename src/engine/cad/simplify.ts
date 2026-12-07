/**
 * Model simplification (roadmap phase 5): defeaturing by feature class and size, removal of small
 * bodies, closing of measured contact gaps, and STL import with confirmed units. The measuring and
 * writing happen in simplify.py (OCP); this module holds the shapes of the results, the lineage
 * record every candidate STEP gets, and the spec changes that adopt a candidate.
 *
 * Every candidate is a NEW STEP under cad/simplified/ next to a lineage file
 * (<candidate>.lineage.json): what was done, to which source (by SHA-256), with which limits and
 * what it measured before and after. The chain of lineage files leads back to the original model.
 * A candidate only reaches the setup through adopt_geometry_candidate, which the user approves.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { cadNameMatches } from "./plan.ts";
import { projectEvidenceFile, projectStepFile } from "./project-diagnostics.ts";

export const FEATURE_KINDS = ["hole", "fillet", "chamfer", "detail", "smallBody"] as const;
export type FeatureKind = (typeof FEATURE_KINDS)[number];

export interface FeatureLimits {
	/** Holes up to this radius (through or blind, with their bottoms and drill tips). */
	holeRadiusMm?: number;
	/** Fillets and rounds up to this radius. */
	filletRadiusMm?: number;
	/** Chamfers up to this width. */
	chamferWidthMm?: number;
	/** Clusters of small faces (logos, text, pads, pockets) within this size. */
	detailSizeMm?: number;
	/** Whole bodies up to this volume... */
	bodyVolumeMm3?: number;
	/** ...or this size (bounding-box diagonal). */
	bodySizeMm?: number;
}

export interface CadFeature {
	id: string;
	kind: FeatureKind;
	body: string;
	faces: number[];
	sizeMm: number;
	areaMm2: number;
	centerMm: [number, number, number];
	boxMm: number[];
	note: string;
	volumeMm3?: number;
	touching?: string[];
}

export interface FeatureList {
	bodies: Array<{ name: string; volumeMm3: number; faces: number }>;
	features: CadFeature[];
}

export interface DefeatureResult {
	removed: string[];
	skipped: Array<{ id: string; reason: string }>;
	removedBodies: string[];
	bodies: Array<{ name: string; beforeVolumeMm3: number; afterVolumeMm3?: number; removed?: boolean; faces: number }>;
	features: CadFeature[];
	outputSha256: string;
	seconds: number;
}

export interface CadGap {
	id: string;
	bodyA: string;
	bodyB: string;
	gapMm: number;
	areaMm2: number;
	normal: number[];
	centerMm: number[];
	/** Another body lies in the gap: it cannot be closed. */
	blockedBy?: string[];
}

export interface GapClosure {
	gapId: string;
	/** fill: a new body in the gap (a TIM, an adhesive); extendA/extendB: that body grows across it. */
	mode: "fill" | "extendA" | "extendB";
	/** Name of the filler body (fill). */
	name?: string;
}

export interface CloseGapsResult {
	closed: Array<CadGap & { mode: GapClosure["mode"]; filler?: string }>;
	addedBodies: string[];
	bodies: Array<{ name: string; beforeVolumeMm3: number; afterVolumeMm3: number }>;
	outputSha256: string;
}

export const STL_UNITS = ["mm", "m", "cm", "um", "in"] as const;
export type StlUnit = (typeof STL_UNITS)[number];

export interface StlInspection {
	format: "binary" | "ascii";
	triangles: number;
	vertices: number;
	degenerate: number;
	rawBox: { min: number[]; max: number[]; size: number[] };
	openEdges: number;
	nonManifoldEdges: number;
	inconsistentEdges: number;
	signedVolume: number;
	shells: number;
	closed: boolean;
	/** The bounding box's size, mm, for each unit the numbers could be in. */
	asUnits: Record<StlUnit, number[]>;
}

export interface StlImportResult {
	format: string;
	triangles: number;
	facesBuilt: number;
	units: StlUnit;
	scaleToMm: number;
	boxMm: { min: number[]; max: number[] };
	volumeMm3: number;
	stlVolumeMm3: number;
	volumeChangePercent: number;
	remeshMm?: number;
	/** Largest distance between the original and the remeshed surface (both ways, sampled). */
	maxDeviationMm?: number;
	outputSha256: string;
	seconds: number;
	body: string;
}

export type LineageKind = "defeature" | "closeGaps" | "stlImport" | "topology";

/** A topology-optimised candidate (src/engine/topology): what was optimised and how it was milled. */
export interface TopologyResult {
	/** SHA-256 of the candidate STEP as the geometry worker wrote it (checked against the disk). */
	outputSha256: string;
	problemSha256: string;
	objective: string;
	limits: Array<{ quantity: string; max: number }>;
	toolMm: number;
	ribMm: number;
	islands: number;
	volumeMm3: number;
	/** Reduced-model estimates (never results): pin plate, optimised, thresholded, milled. */
	estimates: Record<string, Record<string, number>>;
	cnc: { toolAccessible: boolean; ribsOk: boolean; connected: boolean; measuredChannelMm?: number; measuredRibMm?: number };
}

export interface Lineage {
	schemaVersion: 1;
	kind: LineageKind;
	createdAt: string;
	source: { file: string; sha256: string; units?: StlUnit };
	output: { file: string; sha256: string };
	/** The source's own lineage file, when the source is itself a candidate. */
	parent?: string;
	operation: Record<string, unknown>;
	result: DefeatureResult | CloseGapsResult | StlImportResult | TopologyResult;
	summary: string;
}

export interface GeometryLineage {
	chain: Lineage[];
	interruption?: { file: string; reason: string };
}

const fmt = (x: number, digits = 4) => Number(x.toPrecision(digits));

export function validateLimits(l: FeatureLimits): void {
	const given = Object.entries(l).filter(([, v]) => v !== undefined);
	if (!given.length) throw new Error("Give at least one limit (holeRadiusMm, filletRadiusMm, chamferWidthMm, detailSizeMm, bodyVolumeMm3 or bodySizeMm).");
	for (const [k, v] of given) if (!(typeof v === "number" && Number.isFinite(v) && v > 0)) throw new Error(`${k} must be a positive number.`);
}

export const sha256Of = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
export const lineageFileOf = (stepFile: string) => `${stepFile}.lineage.json`;

/** A new project-relative path cad/simplified/<base>-<kind>-<n>.step that does not exist yet. */
export function candidatePath(projectDir: string, source: string, kind: LineageKind, name?: string): string {
	const base = (name ?? basename(source).replace(/\.(step|stp|stl)$/i, "").replace(/-(defeature|closeGaps|stlImport|topology)-\d+$/, "")).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) || "model";
	for (let n = 1; n < 1000; n++) {
		const rel = `cad/simplified/${base}-${kind}-${n}.step`;
		if (!existsSync(join(projectDir, rel)) && !existsSync(join(projectDir, lineageFileOf(rel)))) return rel;
	}
	throw new Error("Too many candidates of this model; remove old ones from cad/simplified.");
}

export function writeLineage(projectDir: string, lineage: Lineage): string {
	const rel = lineageFileOf(lineage.output.file);
	const step = projectStepFile(projectDir, lineage.output.file);
	writeFileSync(lineageFileOf(step), JSON.stringify(lineage, null, 2), { flag: "wx", mode: 0o600 });
	return rel;
}

const digest = /^[a-f0-9]{64}$/;
const maxLineageBytes = 4 * 1024 * 1024;

export function readLineage(projectDir: string, stepFile: string): Lineage | undefined {
	projectStepFile(projectDir, stepFile);
	const path = projectEvidenceFile(projectDir, lineageFileOf(stepFile), maxLineageBytes);
	if (!path) return undefined;
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let data: unknown;
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1 || info.size > maxLineageBytes)
			throw new Error("The STEP lineage must be a local regular file up to 4 MiB.");
		try { data = JSON.parse(readFileSync(fd, "utf8")); }
		catch (error) { throw new Error("The STEP lineage could not be read as JSON.", { cause: error }); }
	} finally { closeSync(fd); }
	const lineage = data as Lineage | null;
	if (!lineage || lineage.schemaVersion !== 1 || lineage.output?.file !== stepFile ||
		typeof lineage.output.sha256 !== "string" || !digest.test(lineage.output.sha256) ||
		typeof lineage.source?.file !== "string" || !lineage.source.file ||
		typeof lineage.source.sha256 !== "string" || !digest.test(lineage.source.sha256) ||
		!["defeature", "closeGaps", "stlImport"].includes(lineage.kind) ||
		(lineage.createdAt !== undefined && (typeof lineage.createdAt !== "string" || !Number.isFinite(Date.parse(lineage.createdAt)))) ||
		typeof lineage.summary !== "string" ||
		(lineage.result !== undefined && (!lineage.result || typeof lineage.result !== "object")) ||
		(lineage.parent !== undefined && typeof lineage.parent !== "string"))
		throw new Error(`The STEP lineage record does not describe a valid revision of ${stepFile}.`);
	return lineage;
}

/** Verify each recorded output and source while walking the chain, retaining its checked prefix. */
export function inspectGeometryLineage(projectDir: string, stepFile: string): GeometryLineage {
	const chain: Lineage[] = [];
	const stopped = (file: string, reason: string): GeometryLineage => ({ chain, interruption: { file, reason } });
	const visited = new Set<string>();
	let file = stepFile;
	let sourceSha256: string | undefined;
	let expectedParent = false;
	while (chain.length < 64) {
		try {
			const path = projectStepFile(projectDir, file);
			if (visited.has(path)) return stopped(file, "The revision history contains a cycle.");
			visited.add(path);
			if (sourceSha256 && sha256Of(path) !== sourceSha256)
				return stopped(file, "The source STEP SHA-256 differs from the revision record.");
			const lineage = readLineage(projectDir, file);
			if (!lineage) {
				if (expectedParent || file.startsWith("cad/simplified/")) return stopped(file, "The expected STEP lineage record is missing.");
				return { chain };
			}
			if ((sourceSha256 ?? sha256Of(path)) !== lineage.output.sha256)
				return stopped(file, "The candidate STEP SHA-256 differs from its lineage record.");
			chain.push(lineage);
			const source = lineage.source.file;
			if (lineage.kind === "stlImport") {
				file = source;
				if (!/\.stl$/i.test(file)) return stopped(file, "The recorded original is not an STL file.");
				const original = projectEvidenceFile(projectDir, file, 512 * 1024 * 1024);
				if (!original) return stopped(file, "The original STL is missing.");
				if (sha256Of(original) !== lineage.source.sha256) return stopped(file, "The original STL SHA-256 differs from the revision record.");
				return { chain };
			}
			if (lineage.parent !== undefined && lineage.parent !== lineageFileOf(source))
				return stopped(file, "The named parent lineage does not match the recorded source STEP.");
			expectedParent = lineage.parent !== undefined;
			file = source;
			sourceSha256 = lineage.source.sha256;
		} catch (error) {
			return stopped(file, error instanceof Error ? error.message : "The revision evidence could not be read.");
		}
	}
	return stopped(file, "The revision history exceeds the 64-revision inspection limit.");
}

/** The verified revision records, newest first. */
export function geometryLineage(projectDir: string, stepFile: string): Lineage[] {
	return inspectGeometryLineage(projectDir, stepFile).chain;
}

/** Checks a candidate against its lineage before it is adopted: its bytes are the ones measured. */
export function verifyCandidate(projectDir: string, candidate: string): Lineage {
	const l = readLineage(projectDir, candidate);
	if (!l) throw new Error(`${candidate} has no lineage file; only candidates made by the simplification tools can be adopted here.`);
	if (sha256Of(projectStepFile(projectDir, candidate)) !== l.output.sha256) throw new Error(`${candidate} changed after it was written (SHA-256 differs from its lineage); make the candidate again.`);
	return l;
}

export function featuresText(list: FeatureList): string[] {
	const byKind = FEATURE_KINDS.map((k) => [k, list.features.filter((f) => f.kind === k)] as const).filter(([, f]) => f.length);
	const lines = [`${list.bodies.length} bodies: ${list.bodies.map((b) => `${b.name} (${fmt(b.volumeMm3)} mm³, ${b.faces} faces)`).join(", ")}.`];
	if (!list.features.length) return [...lines, "No features within these limits."];
	for (const [kind, fs] of byKind) lines.push(`${kind}: ${fs.map((f) => `${f.id} on ${f.body} at (${f.centerMm.map((x) => fmt(x)).join(", ")}) mm, ${f.note}`).join("; ")}`);
	return lines;
}

export function defeatureSummary(r: DefeatureResult, source: string): string {
	const changed = r.bodies.filter((b) => !b.removed && b.afterVolumeMm3 !== undefined && Math.abs(b.afterVolumeMm3 - b.beforeVolumeMm3) > 1e-9 * b.beforeVolumeMm3);
	const kinds = FEATURE_KINDS.map((k) => [k, r.features.filter((f) => f.kind === k && r.removed.includes(f.id)).length] as const).filter(([, n]) => n);
	return [
		`Simplified ${source}: removed ${kinds.map(([k, n]) => `${n} ${k}${n > 1 ? "s" : ""}`).join(", ") || "nothing"}${r.removedBodies.length ? ` (bodies removed: ${r.removedBodies.join(", ")})` : ""}.`,
		...changed.map((b) => `${b.name}: ${fmt(b.beforeVolumeMm3, 6)} → ${fmt(b.afterVolumeMm3!, 6)} mm³ (${fmt((100 * (b.afterVolumeMm3! - b.beforeVolumeMm3)) / b.beforeVolumeMm3, 3)} %), ${b.faces} faces.`),
		...(r.skipped.length ? [`Left in place: ${r.skipped.map((s) => `${s.id} (${s.reason})`).join("; ")}.`] : []),
	].join(" ");
}

export function gapsSummary(r: CloseGapsResult, source: string): string {
	return `Closed contact gaps in ${source}: ${r.closed.map((g) => `${g.id} ${g.bodyA}/${g.bodyB} ${fmt(g.gapMm)} mm over ${fmt(g.areaMm2)} mm² ${g.mode === "fill" ? `filled with a new body '${g.filler}'` : `by extending ${g.mode === "extendA" ? g.bodyA : g.bodyB}`}`).join("; ")}.`;
}

export function stlSummary(r: StlImportResult, source: string): string {
	const s = r.boxMm.max.map((x, i) => fmt(x - r.boxMm.min[i]));
	return `Imported ${source} (${r.format} STL, ${r.triangles} triangles) in ${r.units} as body '${r.body}': ${s.join(" × ")} mm, ${fmt(r.volumeMm3)} mm³, ${r.facesBuilt} faces` +
		(r.remeshMm ? `; remeshed to ${r.remeshMm} mm triangles, surface moved at most ${fmt(r.maxDeviationMm ?? 0, 3)} mm, volume ${fmt(r.volumeChangePercent, 3)} %` : "") + ".";
}

/** Where a body id is referenced outside the geometry (boundaries, heat sources, interfaces, probes...). */
export function bodyReferences(draft: Record<string, unknown>, id: string): string[] {
	const out: string[] = [];
	const walk = (v: unknown, path: string, key: string) => {
		if (path.startsWith("/geometry") || path.startsWith("/materials") || path.startsWith("/assumptions")) return;
		if (typeof v === "string") {
			if (v === id && ["body", "between", "bodies", "host", "hostBody", "bodyA", "bodyB"].includes(key)) out.push(path);
		} else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}/${i}`, key));
		else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}/${k}`, k);
	};
	walk(draft, "", "");
	return out;
}

interface SpecBody { id: string; cadName: string; role: string; material: string; [k: string]: unknown }
export interface AdoptionChange { path: string; value?: unknown; source: "user" | "inferred"; rationale: string }

/** CAD names in the candidate after the operation. */
function candidateNames(l: Lineage): string[] {
	if (l.kind === "stlImport") return [(l.result as StlImportResult).body];
	if (l.kind === "defeature") return (l.result as DefeatureResult).bodies.filter((b) => !b.removed).map((b) => b.name);
	return (l.result as CloseGapsResult).bodies.map((b) => b.name);
}

/**
 * The spec changes that make the draft use a candidate: the file, and the body list where bodies
 * went or came (removed small bodies, gap fillers). Problems block adoption.
 */
export interface SimplifiedAdoption {
	candidate: string;
	materials?: Record<string, string>;
	material?: string;
	bodyId?: string;
}

export function adoptionChanges(draft: Record<string, unknown>, l: Lineage, opts: Omit<SimplifiedAdoption, "candidate"> = {}): { changes: AdoptionChange[]; problems: string[]; notes: string[] } {
	const geometry = draft.geometry as { kind?: string; file?: string; bodies?: SpecBody[]; faceGroups?: Array<{ id: string }> } | undefined;
	const materials = (draft.materials ?? {}) as Record<string, unknown>;
	const problems: string[] = [];
	const notes: string[] = [];
	const rationale = `${l.summary} Approved by the user; lineage ${lineageFileOf(l.output.file)}.`;
	const changes: AdoptionChange[] = [];
	if (l.kind === "stlImport") {
		const r = l.result as StlImportResult;
		const body = opts.bodyId ?? r.body.toLowerCase().replace(/[^a-z0-9_]/g, "_");
		const bodies = geometry?.kind === "cad" && geometry.bodies?.length ? geometry.bodies : opts.material ? [{ id: body, cadName: r.body, role: "solid", material: opts.material }] : undefined;
		if (opts.material && !materials[opts.material]) problems.push(`Material '${opts.material}' is not in the setup; add it first.`);
		changes.push({ path: "/geometry", value: { kind: "cad", file: l.output.file, format: "step", units: "mm", unitsConfirmedByUser: true, ...(bodies ? { bodies } : {}) }, source: "inferred", rationale });
		if (!bodies) notes.push(`Map body '${r.body}' to a material next (geometry.bodies).`);
		return { changes, problems, notes };
	}
	if (geometry?.kind !== "cad" || !geometry.file) return { changes, problems: ["The setup has no CAD geometry to replace."], notes };
	if (geometry.file !== l.source.file) problems.push(`The candidate was made from ${l.source.file}, but the setup uses ${geometry.file}.`);
	const names = candidateNames(l);
	let bodies = [...(geometry.bodies ?? [])];
	if (l.kind === "closeGaps") {
		const r = l.result as CloseGapsResult;
		for (const name of r.addedBodies) {
			const material = opts.materials?.[name];
			if (!material) problems.push(`Give the material of the new body '${name}' (materials: {"${name}": "<material id>"}).`);
			else if (!materials[material]) problems.push(`Material '${material}' for '${name}' is not in the setup; add it first.`);
			let id = name.toLowerCase().replace(/[^a-z0-9_]/g, "_");
			while (bodies.some((b) => b.id === id)) id += "_";
			bodies.unshift({ id, cadName: name, role: "solid", material: material ?? "" });
		}
	}
	// First match wins: an entry that no longer matches any body goes; references to it block adoption.
	const owner = new Map<string, string>();
	for (const n of names) {
		const e = bodies.find((b) => cadNameMatches(b.cadName, n));
		if (e) owner.set(n, e.id);
	}
	const unmatched = names.filter((n) => !owner.has(n));
	if (unmatched.length) problems.push(`No body entry matches ${unmatched.join(", ")}; map them before adopting.`);
	const gone = bodies.filter((b) => ![...owner.values()].includes(b.id));
	for (const b of gone) {
		const refs = bodyReferences(draft, b.id);
		if (refs.length) problems.push(`Body '${b.id}' disappears with this candidate but is used at ${refs.join(", ")}; change those first.`);
		else notes.push(`Body entry '${b.id}' (${b.cadName}) is dropped: no CAD body is left for it.`);
	}
	bodies = bodies.filter((b) => !gone.includes(b));
	changes.push({ path: "/geometry/file", value: l.output.file, source: "inferred", rationale });
	if (JSON.stringify(bodies) !== JSON.stringify(geometry.bodies)) changes.push({ path: "/geometry/bodies", value: bodies, source: "user", rationale: "Bodies of the simplified model." });
	if (geometry.faceGroups?.length) notes.push(`Face groups ${geometry.faceGroups.map((g) => g.id).join(", ")} were picked on ${geometry.file}; pick them again on the candidate (find_faces, save_face_group) before meshing.`);
	return { changes, problems, notes };
}
