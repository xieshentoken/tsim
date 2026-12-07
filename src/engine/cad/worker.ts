import type { ThermalDomainFace, ThermalDomainRegion } from "./thermal-domain-preview.ts";
/**
 * Runs the Python geometry worker (worker.py) with gmsh's environment.
 * The worker is run in isolated mode (python3 -I) because it reads user files.
 */
import type { CadGap, CloseGapsResult, DefeatureResult, FeatureLimits, FeatureList, GapClosure, StlImportResult, StlInspection, StlUnit } from "./simplify.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { MeshInterfaceEvidence } from "../types.ts";
import type { FacesResult } from "./face-groups.ts";
import { childEnv, type Home } from "../../platform/home.ts";
import { appCadEnvironment } from "./runtime.ts";
import { inspectedSource, inspectionCacheKey, sameInspectedSource, readInspectionCache } from "./inspection-cache.ts";
import { runGeometryWorker, type WorkerRunOptions } from "./worker-process.ts";
import type { GmshLocalRefinement } from "./gmsh-failure.ts";
export { GeometryWorkerError, type GeometryProgress, type WorkerRunOptions } from "./worker-process.ts";
import { evidenceTimeout, parseGeometryProbe, PROBE_LIMITS, validateProbeJob, type GeometryProbeJob, type GeometryProbeResult, type GeometryPreparation } from "./diagnostics.ts";
import { parseGeometrySplit, validateSplitJob, type ApplyGeometrySplit, type GeometrySplitApplied, type GeometrySplitPreview, type SplitGeometryJob } from "./revisions.ts";
import { parseOverlapRepair, validateOverlapRepairJob, type AssemblyRepairMapping, type OverlapRepairJob, type OverlapRepairResult } from "./overlap-repair.ts";

import { parseCadValidity, validateCadValidityJob, type CadValidityJob, type CadValidityResult } from "./cad-validity.ts";
import { parseExteriorProtectionMeasurement, validateExteriorProtectionJob, type ExteriorProtectionJob } from "./exterior-protection.ts";
import { parseLocalOverlapResult, validateLocalOverlapJob, type LocalOverlapJob } from "./local-overlap.ts";
import { parseLocalBoundaryResult, validateLocalBoundaryJob, type LocalBoundaryJob } from "./local-boundary.ts";
import { parseFeatureEnvelope, parseSurfacePatch, type FeatureEnvelopeJob, type SurfaceMeshPatch, type SurfacePatch } from "./feature-envelope.ts";
import { parsePcurveRepair, validatePcurveRepairJob, type PcurveRepairJob, type PcurveRepairResult } from "./pcurve-repair.ts";
import { parseProtectedHealing, validateProtectedHealingJob, type ProtectedHealingJob, type ProtectedHealingResult } from "./protected-healing.ts";
import { parseStandaloneShellInspection, parseStandaloneShellSewResult, validateStandaloneShellInspectJob, validateStandaloneShellSewJob, type StandaloneShellInspectJob, type StandaloneShellSewJob } from "./standalone-shell-sewing.ts";
import { parseReconstruction, RECONSTRUCTION_WORKER_BYTES, validateReconstructionJob, type ReconstructionJob } from "./reconstruction.ts";
import { reconstructionBudget, type ReconstructionWorkload } from "./reconstruction-budget.ts";
import { parseInspectResult, type InspectResult, type InspectedBody } from "./inspection-result.ts";
import { parsePairedReplacement, type PreparedPairedReplacement } from "./paired-replacement-contract.ts";
export { parseInspectResult, type InspectResult, type InspectedBody } from "./inspection-result.ts";

export interface GridResult {
	/** Plane coordinates per axis, metres. */
	x: number[];
	y: number[];
	z: number[];
	/** Body index owning each grid cell, x fastest then y then z; -1 for none. */
	owner: number[];
}

export interface RveGeometryJob {
	file: string;
	sizeMm: number;
	radiusMm: number;
	volumeFraction: number;
	minGapMm?: number;
	seed?: number;
}

export interface RveGeometry {
	particles: number;
	/** Bodies the particles make (those cut by the faces are in pieces). */
	pieces: number;
	/** For each face (xMin … zMax): whether filler reaches it. */
	fillerOnFaces: Record<string, boolean>;
	volumeFraction: number;
	requested: number;
	/** Every requested particle found a place. */
	complete: boolean;
	centresMm: Array<[number, number, number]>;
}

export interface ChannelPortCandidate {
	centerMm: [number, number, number];
	normal: [number, number, number];
	diameterMm: number;
	body: string;
}

export interface TetMeshResult {
	cadMaterialMesh?: import("./material-mesh-acceptance.ts").CadMaterialMesh;
	cells: Record<string, number>;
	/** Patch name → regions that have faces in it. */
	patches: Record<string, string[]>;
	interfaces: Array<[string, string]>;
	interfaceFaces?: MeshInterfaceEvidence[];
	/** Meshed area of each face-group patch, mm², to compare with the area recorded when it was picked. */
	faceGroupAreasMm2?: Record<string, number>;
	/** Mesher notes (retries, the extracted coolant volume). */
	notes?: string[];
	/** Face-group area that touches another part (an interface there, not part of the boundary), mm². */
	faceGroupCoveredMm2?: Record<string, number>;
}

/** Surface triangles of a previewed model or mesh; points in mm, indices into them. */
export interface PreviewPatch {
	name: string;
	/** Unmodified display label; duplicate names are distinguished by bodyIndex. */
	displayName?: string;
	bodyIndex?: number;
	/** Geometry previews: [faceIndex, firstTriangle, triangleCount] per B-rep face, triangles counted within this patch. */
	faceRanges?: Array<[number, number, number]>;
	positionsMm: number[];
	triangles: number[];
}

export interface PreviewResult {
	previewDetail?: "coarse";
	preparation?: GeometryPreparation;
	patches: PreviewPatch[];
	tessellation?: "cad" | "surface";
	previewWarnings?: string[];
	faceCoverage?: { total: number; withTriangles: number; missingTags: number[]; missingAreaMm2?: number };
	/** Bodies in a STEP file, or cells in a previewed mesh. */
	bodies?: number;
	cells?: number;
}

export interface Enclosure {
	min: [number, number, number];
	max: [number, number, number];
}

/** How the worker names a mesh patch; the first matching rule wins, unmatched outer faces are "exterior". */
export type PatchRule =
	| { name: string; kind: "domainFace"; side: string }
	| { name: string; kind: "bodyFace"; body: string; side: string }
	| { name: string; kind: "bodyExterior"; body: string }
	/** The coolant's faces inside a round port in the cover; centre and radius in metres. */
	| { name: string; kind: "port"; port: string; center: [number, number]; radius: number }
	/** The coolant's face over an internal-channel port: plane through centre with this normal, within radius (metres). */
	| { name: string; kind: "channelPort"; center: [number, number, number]; normal: [number, number, number]; radius: number }
	/** A face group (face-groups.ts): surfaces on these triangles (mm) with the same normal, in these regions. */
	| { name: string; kind: "faces"; regions: string[]; trianglesMm: number[]; toleranceMm: number };

export interface Port {
	name: string;
	center: [number, number];
	diameter: number;
}

/** All lengths on input and mesh node coordinates on output are in metres. */
export interface TetMeshJob {
	/** Configurable only for the domain preview. Production meshing keeps the default early gate. */
	ownedPatchDiagnostics?: "full";
	file: string;
	bodies: Array<{ index: number; region: string }>;
	enclosure?: Enclosure;
	fluidRegion?: string;
	exteriorAir?: { region: string; enclosure: Enclosure };
	/** Cover-plate ports, imprinted on the enclosure's top face. */
	ports?: Port[];
	patches: PatchRule[];
	surfacePatches?: SurfaceMeshPatch[];
	/** Graded cells next to the coolant's walls (mesh.boundaryLayers), metres: size at the wall and the thickness over which it grows. */
	wallRefinement?: { size: number; thickness: number };
	/** Boxes meshed at their own size (mesh.refinementZones), metres. */
	zones?: Array<{ name: string; min: [number, number, number]; max: [number, number, number]; size: number }>;
	/** Internal channels: the coolant is the cavity of these host bodies reached through the ports (metres). */
	channels?: { hostIndices: number[]; ports: Array<{ name: string; center: [number, number, number]; normal: [number, number, number]; diameter: number; inset: number }> };
	/** Target cell size per region, metres. */
	sizes: Record<string, number>;
	curvatureElements: number;
	/** Floor for the element size, metres: stops curvature refinement running away on small fillets. */
	minSize?: number;
	/** Bound the actual cell count after preparing tetrahedra for the extended mesh checks. */
	strictMesh?: { maxCells: number };
	/** Remesh actual shared CAD boundaries and adjacent volumes with bounded size transitions. Lengths in metres. */
	cadBoundaryRefinement?: import("./material-mesh-acceptance.ts").CadBoundaryRefinement;
	junctionGrafts?: import("./junction-graft.ts").PreparedJunctionGraft[];
	pairedReplacement?: PreparedPairedReplacement;
	msh: string;
}

/** The coolant layer of a cover plate (fluidDomain 'coverPlate'). Lengths in metres. */
export interface LayerJob {
	file: string;
	bodies: Array<{ index: number; region: string }>;
	fluidRegion: string;
	outline: { kind: "auto"; margin: number } | { kind: "rectangle"; min: [number, number]; max: [number, number] };
	ports: Port[];
	/** Cell sizes to count cross-section triangles for (meshing in 2D only). */
	sizes: number[];
	/** More sizes to count, as cells across the narrowest gap between pins. */
	gapCells?: number[];
	/** Cross-section cell shapes to count: triangles (prisms) and/or quads (hexahedra). */
	shapes?: Array<"triangles" | "quads">;
	baseSize: number;
}

/** Pins seen as rows across a flow along one axis: rows, spacing between rows, pitch along a row. */
export interface PinRows {
	rows: number;
	rowSpacing: number;
	pitch: number | null;
	/** Neighbouring rows offset by about half a pitch. */
	staggered: boolean;
}

export interface PinArray {
	/** Median cross-section extent in x and y. */
	size: [number, number];
	perimeter: number;
	area: number;
	/** Share of pins within 5 % of the median size. */
	uniform: number;
	/** Rows for a flow along x (rows at distinct x) and along y; null when all pins share one row. */
	x: PinRows | null;
	y: PinRows | null;
}

export interface LayerResult {
	floorZ: number;
	coverZ: number;
	height: number;
	/** Bottom of the parts below the floor. */
	baseBottomZ?: number;
	pins: number;
	pinArea: number;
	portAreas?: Array<{ name: string; openAreaM2: number; nominalAreaM2: number }>;
	cavityArea: number;
	/** Smallest clearance between two pins in plan view; undefined with fewer than two pins. */
	minGap?: number;
	fluidVolume: number;
	baseVolume: number;
	outline: { min: [number, number]; max: [number, number] };
	pinFootprint: { min: [number, number]; max: [number, number] };
	pinRegions: string[];
	baseRegions: string[];
	prismatic: boolean;
	/** The pins as an array (hand estimate); null without pins. Lengths in metres. */
	pinArray?: PinArray | null;
	/** Flat downward faces of the base at its lowest level (a 'zMin' heat flux), m². */
	baseBottomArea?: number;
	/** The base's extent in plan view. */
	baseFootprint?: { min: [number, number]; max: [number, number] } | null;
	/** Plain-language reasons the extruded mesh cannot be built; empty if it can. */
	problems: string[];
	notes: string[];
	/** Cross-section faces per size; with quads true they are mostly quadrilaterals. */
	counts: Array<{ size: number; fluidTriangles: number; pinTriangles: number; quads?: boolean }>;
}

export interface ExtrudeJob extends LayerJob {
	size: number;
	layers: number;
	/** Quadrilaterals in plan view: hexahedra in the layer, pyramids where they meet the base. */
	quads: boolean;
	patches: PatchRule[];
	surfacePatches?: SurfaceMeshPatch[];
	strictMesh?: { maxCells: number 	/** Layer spacing: 0.5 blends uniform and cosine; higher crowds the layers toward floor and cover (boundary layers). */
	clustering?: number;
};
	localRefinement?: GmshLocalRefinement;
	msh: string;
}

export interface ExtrudeResult extends TetMeshResult {
	/** Height of each layer boundary above the floor, metres. */
	layerHeights: number[];
}

/** Bump when worker.py's inspect output changes, so cached results are not reused. */
const INSPECT_VERSION = 9;

/** What each worker command is doing, in the user's words (used in timeouts and crashes). */
export function geometryEvidenceOutputLimit(command: string): number | undefined {
	if (["healProtected", "inspectStandaloneShell", "sewStandaloneShell"].includes(command)) return PROBE_LIMITS.maxOutputBytes;
	if (command === "previewSourceWindow") return 16 * 1024 * 1024;
	if (command === "repairReconstruction") return RECONSTRUCTION_WORKER_BYTES;
	if (["probe", "split", "repairOverlap", "measureLocalOverlap", "measureLocalBoundary", "measureFeatureEnvelope", "previewSurfacePatch", "diagnoseCadValidity", "measureExteriorProtection", "repairPcurves"].includes(command)) return PROBE_LIMITS.maxOutputBytes;
}

const PHASE: Record<string, string> = {
	healProtected: "healing selected native faces with protected trim boundaries",
	inspectStandaloneShell: "inspecting one named standalone shell carrier",
	sewStandaloneShell: "sewing an approved standalone shell into a separate solid STEP",
	buildPairedReplacement: "building both source-bound native replacement bodies",
	verifyPairedReplacement: "independently reading and checking both replacement bodies",
	exportCadAssembly: "exporting and reading back the repaired STEP assembly",
	thermalDomains: "constructing native thermal domains for review",
	inspect: "inspecting CAD bodies and overlaps",
	prepare: "preparing the STEP model",
	layer: "measuring the coolant layer",
	grid: "building the box grid",
	mesh: "meshing",
	extrude: "meshing the coolant layer",
	preview: "drawing the model",
	faces: "listing the model's faces",
	channelPorts: "looking for channel openings",
	rve: "building the microstructure",
	previewMesh: "reading the mesh",
	probe: "measuring CAD sections and topology",
	split: "previewing or exporting a CAD split",
	repairOverlap: "repairing a scoped CAD overlap",
	diagnoseCadValidity: "checking native CAD face and edge validity",
	measureLocalOverlap: "measuring the selected solids' local Boolean intersection",
	measureLocalBoundary: "measuring both sides of selected native edges",
	measureFeatureEnvelope: "measuring the complete pin array in the original STEP",
	previewSurfacePatch: "measuring the selected bottom rectangle on the original STEP",
	measureExteriorProtection: "measuring protected STEP trim repairs",
	repairPcurves: "repairing scoped curve-on-face representations",
	repairReconstruction: "reconstructing shared edges and support surfaces",
	simplifyFind: "finding small features to simplify",
	simplifyApply: "removing the approved features",
	gapsFind: "measuring gaps between parts",
	gapsClose: "closing the approved gaps",
	stlInspect: "reading the STL surface",
	stlImport: "building a solid from the STL",
};

/**
 * Wall-clock budgets per command, minutes. Slow progress and a stalled kernel cannot be
 * distinguished from a timeout alone. Preparation is reported separately from measurement.
 */
/** Read-only lookup for diagnostics that independently reload the bound source geometry. */
export function cachedSourceInspection(source: Awaited<ReturnType<typeof inspectedSource>>, workDir: string): InspectResult | undefined {
	const value = readInspectionCache(join(workDir,"inspect-cache.json"))[inspectionCacheKey(source,INSPECT_VERSION)];
	return value === undefined ? undefined : parseInspectResult(value);
}

const TIMEOUT_MIN: Record<string, number> = { prepare: 10, inspect: 20, layer: 15, grid: 15, mesh: 30, nativeMaterialOwnership: 120, extrude: 20, preview: 10, thermalDomains: 30, faces: 10, channelPorts: 10, rve: 10, previewMesh: 5, simplifyFind: 10, simplifyApply: 20, gapsFind: 10, gapsClose: 15, stlInspect: 5, stlImport: 30 };

function timeoutMsFor(command: string, override?: number, fallback = (TIMEOUT_MIN[command] ?? 30) * 60_000): number {
	if (override !== undefined) return override;
	const env = Number(process.env.THERMAL_WORKER_TIMEOUT_MIN);
	if (Number.isFinite(env) && env > 0) return env * 60_000;
	return fallback;
}

function partitionOptions(job: TetMeshJob, opts: WorkerRunOptions): WorkerRunOptions {
	// Native recovery checks every selected occurrence before the usual partition work.
	if (!job.cadBoundaryRefinement?.repairNativeSolids || opts.timeoutMs !== undefined) return opts;
	return { ...opts, timeoutMs: timeoutMsFor("mesh", undefined, (30 + 3 * job.bodies.length) * 60_000) };
}

export function reconstructionTimeoutMs(work: ReconstructionWorkload, override?: number): number {
	const { fallbackMs, maximumMs } = reconstructionBudget(work);
	return Math.min(timeoutMsFor("repairReconstruction", override, fallbackMs), maximumMs);
}

export class GeometryWorker {
	readonly envScript: string;
	private readonly script: string;
	private readonly env: NodeJS.ProcessEnv;

	/** `script`: worker.py; a packaged app keeps it outside the asar archive so Python can read it. */
	constructor(envScript: string, opts: { script?: string; env?: NodeJS.ProcessEnv } = {}) {
		this.envScript = envScript;
		this.script = opts.script ?? join(import.meta.dirname, "worker.py");
		this.env = opts.env ?? process.env;
	}

	buildPairedReplacement(job: object, workDir: string, opts: WorkerRunOptions = {}) {
		return this.call("buildPairedReplacement", job, workDir, { ...opts, timeoutMs: opts.timeoutMs ?? 1_800_000 });
	}
	async verifyPairedReplacement(job: object, workDir: string, opts: WorkerRunOptions = {}) {
		return parsePairedReplacement(await this.call("verifyPairedReplacement", job, workDir, { ...opts, timeoutMs: opts.timeoutMs ?? 1_800_000 }));
	}
	exportCadAssembly(job: object, workDir: string, opts: WorkerRunOptions = {}): Promise<unknown> {
		return this.call("exportCadAssembly", job, workDir, { ...opts, timeoutMs: opts.timeoutMs ?? 900_000 });
	}

	/**
	 * Inspection reads the whole STEP file (over a minute for large assemblies), so results are
	 * kept in workDir keyed by stable file identity, content SHA256 and inspection version.
	 */
	async inspect(file: string, workDir: string, opts: WorkerRunOptions = {}): Promise<InspectResult> {
		const source = await inspectedSource(file, opts.signal);
		const key = inspectionCacheKey(source, INSPECT_VERSION);
		const cacheFile = join(workDir, "inspect-cache.json");
		const cache = readInspectionCache(cacheFile) as Record<string, InspectResult>;
		if (opts.signal?.aborted) throw new Error("Stopped before inspecting geometry.");
		if (cache[key]) {
			try { return parseInspectResult(cache[key]); }
			catch (error) { opts.onProgress?.({ phase: "inspection-cache-rejected", elapsedMs: 0, details: { reason: error instanceof Error ? error.message : String(error) } }); }
		}
		const result = parseInspectResult(await this.call<unknown>("inspect", { file }, workDir, opts));
		for (const k of Object.keys(cache)) if (k.startsWith(`${source.path}\u0000`)) delete cache[k];
		cache[key] = result;
		const after = await inspectedSource(file, opts.signal);
		if (!sameInspectedSource(source, after)) throw new Error("The source STEP changed during inspection; no cached result was accepted.");
		const temporary = `${cacheFile}.${randomUUID()}.tmp`;
		try { writeFileSync(temporary, JSON.stringify(cache), { flag: "wx" }); renameSync(temporary, cacheFile); }
		finally { rmSync(temporary, { force: true }); }
		return result;
	}

	layer(job: LayerJob, workDir: string, opts: WorkerRunOptions = {}): Promise<LayerResult> {
		return this.call("layer", job, workDir, opts);
	}

	/** A separately bounded, cancellable model preparation shared by previews and diagnostics. */
	async prepare(file: string, workDir: string, opts: WorkerRunOptions = {}): Promise<GeometryPreparation> {
		const budgetMs = opts.prepareTimeoutMs ?? timeoutMsFor("prepare");
		const started = Date.now();
		const result = await this.call<{ bodies: number; cacheHit: boolean } | null>("prepare", { file }, workDir, { ...opts, timeoutMs: budgetMs });
		if (!result || !Number.isInteger(result.bodies) || result.bodies < 1 || typeof result.cacheHit !== "boolean") throw new Error("Malformed prepared CAD model summary.");
		return { durationMs: Date.now() - started, budgetMs, cacheHit: result.cacheHit };
	}

	/** General section/topology evidence, independent of cover-plate recognition. */
	async probe(job: GeometryProbeJob, workDir: string, opts: WorkerRunOptions = {}): Promise<GeometryProbeResult> {
		validateProbeJob(job);
		if (opts.signal?.aborted) throw new Error("Stopped before probing geometry.");
		const timeoutMs = evidenceTimeout(opts.timeoutMs);
		const preparation = await this.prepare(job.file, workDir, opts);
		const result = await this.call<unknown>("probe", { ...job, maxTimeMs: timeoutMs }, workDir, { ...opts, timeoutMs });
		return parseGeometryProbe({ ...(result as object), preparation });
	}

	async measureFeatureEnvelope(job: FeatureEnvelopeJob & { sourceSha256: string }, workDir: string, opts: WorkerRunOptions) {
		return parseFeatureEnvelope(await this.call("measureFeatureEnvelope", job, workDir, { ...opts, timeoutMs: evidenceTimeout(opts.timeoutMs) }));
	}

	async previewSurfacePatch(job: Pick<SurfacePatch, "plate" | "boundsMm"> & { file: string; sourceSha256: string }, workDir: string, opts: WorkerRunOptions) {
		return parseSurfacePatch(await this.call("previewSurfacePatch", job, workDir, { ...opts, timeoutMs: evidenceTimeout(opts.timeoutMs) }));
	}

	/** Preview creates evidence only; no new STEP and no spec mutation. */
	async previewSplit(job: SplitGeometryJob, workDir: string, opts: WorkerRunOptions = {}): Promise<GeometrySplitPreview> {
		validateSplitJob(job);
		if (!isAbsolute(job.file)) throw new Error("The internal split input path must be absolute.");
		const result = parseGeometrySplit(await this.revisionCall({ ...job, mode: "preview" }, workDir, opts));
		const preview = { ...result, previewId: randomUUID(), previewedAt: new Date().toISOString() };
		const folder = join(workDir, "geometry-revisions");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, `${preview.previewId}.json`), JSON.stringify({ job, preview }), { flag: "wx" });
		return preview;
	}

	/** Apply only a saved preview, to a new file; the caller separately reviews spec remapping. */
	async applySplit(request: ApplyGeometrySplit, workDir: string, opts: WorkerRunOptions = {}): Promise<GeometrySplitApplied> {
		if (!/^[0-9a-f-]{36}$/.test(request.previewId) || !/^[0-9a-f]{64}$/.test(request.sourceSha256)) throw new Error("A valid saved preview ID and source SHA256 are required.");
		const record = JSON.parse(readFileSync(join(workDir, "geometry-revisions", `${request.previewId}.json`), "utf8")) as { job: SplitGeometryJob; preview: GeometrySplitPreview };
		validateSplitJob(record.job);
		parseGeometrySplit(record.preview);
		if (record.preview.previewId !== request.previewId || record.preview.source.sha256 !== request.sourceSha256) throw new Error("The source hash does not match the saved split preview.");
		if (record.job.axis !== record.preview.operation.axis || record.job.positionMm !== record.preview.operation.positionMm || (record.job.bodyIndices && JSON.stringify(record.job.bodyIndices) !== JSON.stringify(record.preview.operation.bodyIndices))) throw new Error("The saved split operation no longer matches its preview; preview again.");
		if (!isAbsolute(request.outputFile) || !/\.(step|stp)$/i.test(request.outputFile) || resolve(request.outputFile) === resolve(record.job.file)) throw new Error("Choose a new absolute STEP output path, different from the source.");
		if (existsSync(request.outputFile) || existsSync(`${request.outputFile}.revision.json`)) throw new Error("Refusing to overwrite an existing STEP or revision metadata file.");
		const raw = await this.revisionCall({ ...record.job, ...request, previewedAt: record.preview.previewedAt, mode: "apply" }, workDir, opts);
		parseGeometrySplit(raw);
		const applied = raw as GeometrySplitApplied;
		if (applied.previewId !== request.previewId || applied.source.sha256 !== request.sourceSha256 || applied.outputFile !== request.outputFile || applied.metadataFile !== `${request.outputFile}.revision.json` || !/^[a-f0-9]{64}$/.test(applied.outputSha256) || typeof applied.appliedAt !== "string") throw new Error("Malformed applied revision metadata.");
		return applied;
	}

	private async revisionCall(job: object, workDir: string, opts: WorkerRunOptions): Promise<unknown> {
		if (opts.signal?.aborted) throw new Error("Stopped before revising geometry.");
		const timeoutMs = evidenceTimeout(opts.timeoutMs);
		mkdirSync(workDir, { recursive: true });
		return this.call("split", job, workDir, { ...opts, timeoutMs });
	}

	async repairOverlap(job: OverlapRepairJob & { candidateStep: string; sourceLineage?: AssemblyRepairMapping[] }, workDir: string, opts: WorkerRunOptions = {}): Promise<OverlapRepairResult> {
		validateOverlapRepairJob(job);
		if (!isAbsolute(job.file) || !isAbsolute(job.candidateStep) || job.file === job.candidateStep || existsSync(job.candidateStep)) {
			throw new Error("Overlap repair requires an absolute source and a new candidate STEP.");
		}
		const advanced = !!this.env.THERMAL_OCP_PYTHON_DIR || job.backend === "assembly" || Math.max(job.retainBodyIndex, job.trimBodyIndex) > 1;
		// STEP exchange reimports a large assembly twice. Keep a separate hard ceiling.
		const timeoutMs = advanced ? Math.min(opts.timeoutMs ?? 300_000, 600_000) : evidenceTimeout(opts.timeoutMs);
		return parseOverlapRepair(await this.call("repairOverlap", job, workDir, { ...opts, timeoutMs }));
	}

	async measureLocalOverlap(job: LocalOverlapJob, workDir: string, opts: WorkerRunOptions = {}) {
		validateLocalOverlapJob(job);
		if (!isAbsolute(job.file)) throw new Error("The native CAD source path must be absolute.");
		const defaultBudget = job.coverage === "whole-pair" ? 600_000 : 300_000;
		const timeoutMs = Math.min(opts.timeoutMs ?? defaultBudget, 600_000);
		return parseLocalOverlapResult(await this.call("measureLocalOverlap", job, workDir, { ...opts, timeoutMs }), job);
	}

	async measureLocalBoundary(job: LocalBoundaryJob, workDir: string, opts: WorkerRunOptions = {}) {
		validateLocalBoundaryJob(job);
		if (!isAbsolute(job.file)) throw new Error("The native CAD source path must be absolute.");
		const timeoutMs = Math.min(opts.timeoutMs ?? 300_000, 600_000);
		return parseLocalBoundaryResult(await this.call("measureLocalBoundary", job, workDir, { ...opts, timeoutMs }), job);
	}

	async diagnoseCadValidity(job: CadValidityJob, workDir: string, opts: WorkerRunOptions = {}): Promise<CadValidityResult> {
		validateCadValidityJob(job);
		if (!isAbsolute(job.file)) throw new Error("The native CAD source path must be absolute.");
		const timeoutMs = Math.min(opts.timeoutMs ?? 300_000, 600_000);
		if (!job.compareDefaultStep) return parseCadValidity(await this.call("diagnoseCadValidity", job, workDir, { ...opts, timeoutMs }));
		const comparisonDirectory = mkdtempSync(join(tmpdir(), "thermal-cad-default-step-"));
		try {
			const result = parseCadValidity(await this.call("diagnoseCadValidity",
				{ ...job, comparisonDirectory }, workDir, { ...opts, timeoutMs }));
			if (!result.defaultStepComparison) throw new Error("The worker did not report the requested default STEP comparison.");
			return result;
		} finally {
			rmSync(comparisonDirectory, { recursive: true, force: true });
		}
	}

	async measureExteriorProtection(job: ExteriorProtectionJob & {
		cadValidityEvidence: CadValidityResult & { evidenceId: string };
		geometryProbeEvidence: GeometryProbeResult & { evidenceId: string };
	}, workDir: string, opts: WorkerRunOptions = {}) {
		validateExteriorProtectionJob(job);
		if (!isAbsolute(job.file)) throw new Error("The native CAD source path must be absolute.");
		const timeoutMs = Math.min(opts.timeoutMs ?? 300_000, 600_000);
		return parseExteriorProtectionMeasurement(await this.call("measureExteriorProtection", job,
			workDir, { ...opts, timeoutMs }), job, job.cadValidityEvidence);
	}

	async repairPcurves(job: PcurveRepairJob & { candidateStep: string; sourceLineage?: AssemblyRepairMapping[] }, workDir: string, opts: WorkerRunOptions = {}): Promise<PcurveRepairResult> {
		validatePcurveRepairJob(job);
		if (!isAbsolute(job.file) || !isAbsolute(job.candidateStep) || job.file === job.candidateStep || existsSync(job.candidateStep)) {
			throw new Error("Pcurve repair requires an absolute source and a new candidate STEP.");
		}
		const timeoutMs = Math.min(opts.timeoutMs ?? 300_000, 600_000);
		return parsePcurveRepair(await this.call("repairPcurves", job, workDir, { ...opts, timeoutMs }));
	}

	async healProtected(job: ProtectedHealingJob & { candidateStep: string; sourceLineage?: AssemblyRepairMapping[] }, workDir: string, opts: WorkerRunOptions = {}): Promise<ProtectedHealingResult> {
		validateProtectedHealingJob(job);
		if (!isAbsolute(job.file) || !isAbsolute(job.candidateStep) || job.file === job.candidateStep || existsSync(job.candidateStep)) {
			throw new Error("Protected healing requires an absolute source and a new candidate STEP.");
		}
		return parseProtectedHealing(await this.call("healProtected", job, workDir, { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? 300_000, 600_000) }));
	}

	async inspectStandaloneShell(job: StandaloneShellInspectJob, workDir: string, opts: WorkerRunOptions = {}) {
		validateStandaloneShellInspectJob(job);
		if (!isAbsolute(job.file)) throw new Error("Standalone shell source must be absolute.");
		return parseStandaloneShellInspection(await this.call("inspectStandaloneShell",job,workDir,{...opts,timeoutMs:Math.min(opts.timeoutMs??300_000,600_000)}));
	}
	async sewStandaloneShell(job: StandaloneShellSewJob & { candidateStep: string }, workDir: string, opts: WorkerRunOptions = {}) {
		validateStandaloneShellSewJob(job);
		if (!isAbsolute(job.file) || !isAbsolute(job.candidateStep) || job.file===job.candidateStep || existsSync(job.candidateStep)) throw new Error("Standalone sewing requires an absolute source and a new candidate STEP.");
		return parseStandaloneShellSewResult(await this.call("sewStandaloneShell",job,workDir,{...opts,timeoutMs:Math.min(opts.timeoutMs??300_000,600_000)}));
	}

	async repairReconstruction(job: ReconstructionJob & {
		candidateStep: string;
		cadValidityEvidence: CadValidityResult & { evidenceId: string };
		geometryProbeEvidence: GeometryProbeResult & { evidenceId: string };
		sourceLineage?: AssemblyRepairMapping[];
	}, workDir: string, opts: WorkerRunOptions = {}) {
		validateReconstructionJob(job);
		if (!isAbsolute(job.file) || !isAbsolute(job.candidateStep) || job.file === job.candidateStep || existsSync(job.candidateStep)) {
			throw new Error("Reconstruction requires an absolute source and a new candidate STEP.");
		}
		const timeoutMs = reconstructionTimeoutMs(job, opts.timeoutMs);
		return parseReconstruction(await this.call("repairReconstruction", job, workDir, { ...opts, timeoutMs }));
	}

	extrude(job: ExtrudeJob, workDir: string, opts: WorkerRunOptions = {}): Promise<ExtrudeResult> {
		return this.call("extrude", job, workDir, opts);
	}

	grid(file: string, bodies: Array<{ index: number }>, enclosure: Enclosure | undefined, workDir: string, opts: WorkerRunOptions = {}): Promise<GridResult> {
		return this.call("grid", { file, bodies, enclosure }, workDir, opts);
	}

	previewThermalDomains(job: TetMeshJob, workDir: string, opts: WorkerRunOptions = {}): Promise<{
		regions: Array<Omit<ThermalDomainRegion, "name" | "kind" | "material">>;
		faces: ThermalDomainFace[];
		patches: Array<PreviewPatch & { region: string; patch: string; neighbor?: string }>;
		interfaces: Array<{ id: string; regions: [string, string]; faceIds: string[]; areaMm2: number }>;
		warnings: string[];
	}> {
		return this.call("thermalDomains", job, workDir, partitionOptions(job, opts));
	}

	async mesh(job: TetMeshJob, workDir: string, opts: WorkerRunOptions = {}): Promise<TetMeshResult> {
		opts = partitionOptions(job, opts);
		if (!job.strictMesh) return this.call("mesh", job, workDir, opts);
		// The child may have finished writing when it receives cancellation.
		// Publish only after its result was accepted and the request is still live.
		const staged = `${job.msh}.${randomUUID()}.msh`;
		try {
			const result = await this.call<TetMeshResult>("mesh", { ...job, msh: staged }, workDir, opts);
			opts.signal?.throwIfAborted();
			renameSync(staged, job.msh);
			return result;
		} finally {
			rmSync(staged, { force: true });
		}
	}
	async auditMaterialOwnership(job: { file:string;sourceSha256:string;samplesFile:string;assignments:Array<{index:number;region:string}>;implicitRegions:string[];grafts:unknown[];pairedReplacement?:unknown;snapshotFile:string;progressFile?:string }, workDir:string, opts:WorkerRunOptions = {}): Promise<import("./native-material-ownership.ts").NativeMaterialOwnership> {
		return this.call("nativeMaterialOwnership", job, workDir, opts);
	}
	nativeMaterialExporterSource():string { return join(dirname(this.script),"native_material_points.cpp"); }

	/** Writes an RVE STEP (a matrix cube with spherical filler particles) to `file`. */
	rve(job: RveGeometryJob, workDir: string, opts: WorkerRunOptions = {}): Promise<RveGeometry> {
		return this.call<RveGeometry>("rve", job, workDir, opts);
	}

	/** Round openings into a host body's internal channels, for internalChannels ports. */
	async channelPorts(file: string, hostIndices: number[], workDir: string, opts: WorkerRunOptions = {}): Promise<{ ports: ChannelPortCandidate[] }> {
		await this.prepare(file, workDir, opts);
		return this.call<{ ports: ChannelPortCandidate[] }>("channelPorts", { file, hostIndices }, workDir, opts);
	}

	async boundFaces(file: string, sourceSha256: string, bodyIndices: number[], workDir: string, opts: WorkerRunOptions = {}) {
		await this.prepare(file, workDir, opts);
		return this.call<import("./face-revision-binding.ts").BoundFaceInventory>("boundFaces", { file, sourceSha256, bodyIndices }, workDir, opts);
	}

	/** Every B-rep face of a STEP file with its triangles, for face groups. */
	async faces(file: string, workDir: string, opts: WorkerRunOptions = {}, bodyIndices?: number[]): Promise<FacesResult> {
		await this.prepare(file, workDir, opts);
		return this.call<FacesResult>("faces", { file, ...(bodyIndices ? { bodyIndices } : {}) }, workDir, opts);
	}

	/** Simplification (simplify.py): features within limits, and a candidate STEP without the chosen ones. */
	simplifyFind(job: { file: string; limits: FeatureLimits }, workDir: string, opts: WorkerRunOptions = {}): Promise<FeatureList> {
		return this.call("simplifyFind", job, workDir, opts);
	}
	simplifyApply(job: { file: string; limits: FeatureLimits; featureIds: string[]; outputFile: string }, workDir: string, opts: WorkerRunOptions = {}): Promise<DefeatureResult> {
		return this.call("simplifyApply", job, workDir, opts);
	}
	gapsFind(job: { file: string; maxGapMm: number }, workDir: string, opts: WorkerRunOptions = {}): Promise<{ gaps: CadGap[]; bodies: string[] }> {
		return this.call("gapsFind", job, workDir, opts);
	}
	gapsClose(job: { file: string; maxGapMm: number; closures: GapClosure[]; outputFile: string }, workDir: string, opts: WorkerRunOptions = {}): Promise<CloseGapsResult> {
		return this.call("gapsClose", job, workDir, opts);
	}
	stlInspect(job: { file: string }, workDir: string, opts: WorkerRunOptions = {}): Promise<StlInspection> {
		return this.call("stlInspect", job, workDir, opts);
	}
	stlImport(job: { file: string; units: StlUnit; name: string; remeshMm?: number; outputFile: string }, workDir: string, opts: WorkerRunOptions = {}): Promise<StlImportResult> {
		return this.call("stlImport", job, workDir, opts);
	}

	/** Coarse surface mesh of a STEP file, to show the model before a run. */
	async preview(file: string, workDir: string, opts: WorkerRunOptions = {}): Promise<PreviewResult> {
		if (opts.previewDetail !== undefined && opts.previewDetail !== "coarse") throw new Error("Invalid CAD preview detail.");
		const preparation = await this.prepare(file, workDir, opts);
		const options = opts.previewDetail === "coarse" ? { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? 240_000, 240_000) } : opts;
		return { ...await this.call<PreviewResult>("preview", { file, ...(opts.previewDetail && { previewDetail: opts.previewDetail }) }, workDir, options), preparation };
	}

	/** Tessellated source skin inside a candidate window, in original world coordinates. */
	previewSourceWindow(job: { file: string; sourceSha256: string; boundsMm: number[]; regions: string[] } &
		({ assignments: { id: string; cadName: string }[]; bodyIndex?: never } | { bodyIndex: number; assignments?: never }), workDir:string, opts:WorkerRunOptions) {
		return this.call<import("./source-window-preview.ts").SourceWindowResult>("previewSourceWindow",job,workDir,{...opts,timeoutMs:Math.min(opts.timeoutMs ?? 180_000,180_000)});
	}

	/** Surface triangles of an existing mesh, one patch per physical surface. */
	previewMesh(msh: string, workDir: string, opts: WorkerRunOptions = {}): Promise<PreviewResult> {
		return this.call("previewMesh", { msh }, workDir, opts);
	}

	private call<T>(command: string, job: object, workDir: string, opts: WorkerRunOptions = {}): Promise<T> {
		return runGeometryWorker<T>({ envScript: this.envScript, script: this.script, env: this.env, command, job, workDir,
			phase: PHASE[command] ?? command, budget: timeoutMsFor(command, opts.timeoutMs), options: opts,
			maxOutputBytes: geometryEvidenceOutputLimit(command),
		});
	}
}

/** THERMAL_GMSH_ENV overrides; otherwise gmsh must be installed under <home>/runtime/gmsh. */
export function findGeometryWorker(home: Home, script?: string): GeometryWorker | undefined {
	const found = [process.env.THERMAL_GMSH_ENV, join(home.runtime, "gmsh", "gmsh-env.sh")].find((p): p is string => !!p && existsSync(p));
	return found ? new GeometryWorker(found, { script, env: appCadEnvironment(home, childEnv(home)) }) : undefined;
}
