import { buildThermalDomainPreview, type ThermalDomainPreview, type ThermalDomainPreviewOptions } from "./cad/thermal-domain-preview.ts";
import { fullIterationResidualsPassed, plannedResidualFields, validateRunStartOptions, type RunStartOptions } from "./run-convergence.ts";
import { collectMeshResolution } from "./foam/mesh-resolution.ts";
import { assertFaceContacts } from "../spec/face-contact.ts";
import { assertFaceContactStartTime, resolveFaceContacts } from "./foam/face-contact.ts";
/**
 * SimulationEngine on this machine: writes cases into the project folder,
 * meshes and runs them through a RuntimeAdapter (in parallel when MPI works),
 * and stops the solver once the monitored temperatures stop changing.
 */
import { constants as fsConstants } from "node:fs";
import { copyFile } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openfoamPathProblem } from "../platform/home.ts";
import { caseInputsHash } from "../app/main/simulation-workflow/execution-store.ts";
import { assertSolverPrecheck, solverPrecheck } from "./solver-precheck.ts";
import type { CadGeometry, Probe, SimulationSpec } from "../spec/schema.ts";
import { metrics, verify, type CaseMeta } from "./analysis.ts";
import { caseDirectory, initializeCaseDirectory } from "./case-directory.ts";
import { captureSnapshot as archiveNumericalSnapshot, exportTrainingDataset as exportNumericalDataset, getAccelerationSettings, listSnapshots as listNumericalSnapshots, writeJsonAtomic, writeStageCosts } from "./acceleration/dataset.ts";
import { prepareInitialization as initializeNumericalFields } from "./acceleration/initialization.ts";
import { applyMeshCache, loadMeshCache, meshReuseKey, saveMeshCache, validateReusedMesh, type MeshCacheEntry } from "./acceleration/mesh-cache.ts";
import type { CaptureSnapshotOptions, InitializationPlan, TrainingExportOptions } from "./acceleration/contracts.ts";
import { prepareConformalMesh, type MeshPreparationOptions } from "./cad/mesh-preparation.ts";
import {
	cavityBox,
	chooseMesher,
	coverCellSize,
	enclosureFor,
	estimatedExtrudedPlan,
	estimatedTetPlan,
	extrudedPlan,
	extrudeJob,
	layerJob,
	mapBodies,
	rectilinearPlan,
	tetJob,
	tetPlan,
	type CadBody,
} from "./cad/plan.ts";
import type { GeometryWorker, GridResult, LayerResult, WorkerRunOptions } from "./cad/worker.ts";
import { ProjectGeometryDiagnostics, projectGeometryDirectory, projectStepFile } from "./cad/project-diagnostics.ts";
import type { GeometryProbeJob } from "./cad/diagnostics.ts";
import type { ApplyGeometrySplit, SplitGeometryJob } from "./cad/revisions.ts";
import type { FrozenCadAssignment } from "./cad/repair-assignments.ts";
import type { OverlapRepairJob } from "./cad/overlap-repair.ts";
import type { CadValidityJob } from "./cad/cad-validity.ts";
import type { ExteriorProtectionJob } from "./cad/exterior-protection.ts";
import type { LocalOverlapJob } from "./cad/local-overlap.ts";
import type { LocalBoundaryJob } from "./cad/local-boundary.ts";
import type { FeatureEnvelopeJob, SurfacePatchJob } from "./cad/feature-envelope.ts";
import { ProjectFeatureEvidence } from "./cad/project-feature-evidence.ts";
import { inspectedSource, sameInspectedSource } from "./cad/inspection-cache.ts";
import type { ReconstructionJob } from "./cad/reconstruction.ts";
import type { PcurveRepairJob } from "./cad/pcurve-repair.ts";
import type { ProtectedHealingJob } from "./cad/protected-healing.ts";
import type { StandaloneShellInspectJob, StandaloneShellSewJob } from "./cad/standalone-shell-sewing.ts";
import { extrudedEstimate, memoryGB, recommendedCores, runtimeMinutes, secondsPerIteration, typicalIterations, type ExtrudedModel, type Timing } from "./estimate.ts";
import { dictionary, type FoamDict } from "./foam/dict.ts";
import { readProbeOutput, runSensors, saveSensors, type ProbeReading } from "./probes.ts";
import { verifyCoverPortMesh, type CoverPortReference } from "./foam/cover-port-mesh.ts";
import { verifySplitInterfaces } from "./foam/mesh-interfaces.ts";
import { parseStrictMeshQuality, STRICT_CHECK_MESH } from "./foam/mesh-quality.ts";
import { assertMaterialMeshAcceptance, assessMaterialMesh, materialMeshFileHash, materialMeshSnapshot, type CadMaterialMesh } from "./cad/material-mesh-acceptance.ts";
import { prepareJunctionGrafts, inspectionForJunctionPlan, verifyJunctionSelections } from "./cad/junction-graft.ts";
import { preparePairedReplacement, junctionsAfterPairedReplacement, verifyPairedReplacement, inspectionForPairedPlan } from "./cad/paired-replacement.ts";
import { auditNativeMaterialOwnership } from "./cad/native-material-ownership.ts";
import { collectMeshCheckEvidence } from "./foam/mesh-check-evidence.ts";
import { setPatchTypes } from "./foam/boundary.ts";
import { defaultTiming, loadCalibration, machineKey, machineProfile, markParallelBroken, saveCalibration, timingFrom, type Calibration, type MachineProfile } from "./machine.ts";
import { quickEstimate, type QuickContext, type QuickResult } from "./quick.ts";
import { flowRegime } from "./regime.ts";
import { fluidRangeViolation } from "./fluid-range.ts";
import { reviewSurfacePowerOnMesh } from "./surface-power-review.ts";
import { assessMeshOptions, assessResources, effectiveMemoryBudget, type EffectiveMemoryBudget } from "./resource-assessment.ts";
import { latestHeatFlows, latestResiduals, readDat, series } from "./results.ts";
import { exportSurfaces, parseLegacyVtk, previewBundle, type LegacyVtk, type SurfaceBundle } from "./surfaces.ts";
import type { RuntimeAdapter } from "./runtime.ts";
import { meshPlan, RESOLUTION, UnsupportedError, type MeshPlan } from "./templates/blockmesh.ts";
import { buildCase, transientMaxStep } from "./templates/case.ts";
import type { ChannelPortCandidate, RveGeometry, RveGeometryJob } from "./cad/worker.ts";
import { candidatePath, defeatureSummary, gapsSummary, geometryLineage, lineageFileOf, readLineage, sha256Of, STL_UNITS, stlSummary, validateLimits, writeLineage, type CadGap, type CloseGapsResult, type DefeatureResult, type FeatureLimits, type FeatureList, type GapClosure, type Lineage, type LineageKind, type StlInspection, type StlUnit } from "./cad/simplify.ts";
import { faceGroupRule, FaceGroupStore, type FaceGroupEvidence, type FacesResult } from "./cad/face-groups.ts";
import type {
	CaseGenerationOptions,
	EstimateOptions,
	GeometryReport,
	MeshOption,
	MeshOptionsReport,
	MeshReport,
	MetricValue,
	ResourceEstimate,
	RunState,
	RunStatus,
	SimulationEngine,
	VerificationCheck,
} from "./types.ts";

export interface ConvergenceCriteria {
	/** Largest allowed change of any monitored temperature over `windowIterations`, K. */
	temperatureChangeK: number;
	windowIterations: number;
	/** Largest allowed initial residual of any equation. */
	maxResidual: number;
}

export interface LocalEngineOptions {
	projectDir: string;
	runtime: RuntimeAdapter;
	pollMs?: number;
	convergence?: Partial<ConvergenceCriteria>;
	/** Fixed solver speed (tests); otherwise the calibration benchmark's. */
	secondsPerCellIteration?: { fluid: number; solid: number };
	/** Where the benchmark result is kept (<home>/data/calibration.json). Without it, typical numbers are used. */
	calibrationFile?: string;
	/** Run the benchmark when nothing is cached for this machine (default: true with calibrationFile). */
	calibrate?: boolean;
	/** This computer; detected when omitted. */
	machine?: MachineProfile;
	/** RAM kept free for the OS and the app, GB. Default: 25 % of RAM, between 1 and 6 GB. */
	reservedMemoryGB?: number;
	/** Memory held by a local LLM, bytes; default asks Ollama. */
	localModelBytes?: () => Promise<number>;
	/** Reads and meshes STEP files; without it, CAD geometry is refused with a setup hint. */
	geometry?: GeometryWorker;
	/** Resolved material ownership for an isolated, hash-verified repair snapshot. */
	cadAssignments?: FrozenCadAssignment[];
}

interface RunRecord {
	startOptions?: RunStartOptions;
	runId: string;
	caseDir: string;
	state: RunState;
	iterations: number;
	maxResidual: number;
	converged: boolean;
	startedAtMs?: number;
	/** Largest velocity/pressure residual (energy residuals excluded). */
	flowResidual?: number;
	/** Converged by the temperatures while the flow residuals stalled (slightly unsteady flow). */
	flowStalled?: boolean;
	/** Transient runs: the physical time reached, s. */
	timeS?: number;
	/** For a stalled flow: the largest change of a monitored temperature over the last 500 iterations, K. */
	settledWithinK?: number;
	/** Largest flow residual, sampled every 500 iterations, to tell a stall from slow progress. */
	flowHistory?: Array<[number, number]>;
	cores?: number;
	message?: string;
	/** First solver clock reading, for the measured speed. */
	clock0?: { iteration: number; seconds: number };
	child?: ChildProcess;
	timer?: NodeJS.Timeout;
	/** Settles when the run is fully finished (results reconstructed for parallel runs). */
	done?: Promise<void>;
}

// Residuals often plateau around 1e-4 to 1e-3 with bounded schemes once the solution is frozen, so
// the monitored temperatures decide; the residual limit (flow equations only) rules out an
// unconverged flow field.
const DEFAULT_CRITERIA: ConvergenceCriteria = { temperatureChangeK: 1e-4, windowIterations: 100, maxResidual: 1e-3 };

/** Fluid cells with k-ω SST cost about this much more per iteration (two more equations, wall distance). */
const TURBULENT_COST = 1.3;

/** Bump when worker.py's layer analysis changes, so cached results are not reused. */
const LAYER_VERSION = 5;

/** Mesh resolutions offered for a cover plate: cells across the narrowest gap, and layers base to cover. */
const COVER_LEVELS = [
	{ level: "coarse", across: 3, layers: 8 },
	{ level: "medium", across: 4, layers: 12 },
	{ level: "fine", across: 6, layers: 16 },
] as const;

export class LocalEngine implements SimulationEngine {
	private readonly opts: LocalEngineOptions;
	private readonly criteria: ConvergenceCriteria;
	private readonly runs = new Map<string, RunRecord>();
	private readonly liveRuns = new Set<string>();
	private calibrating?: Promise<Calibration>;
	private lastMemoryBudget?: EffectiveMemoryBudget;
	private readonly layerCache = new Map<string, LayerResult>();

	constructor(opts: LocalEngineOptions) {
		this.opts = opts;
		this.criteria = { ...DEFAULT_CRITERIA, ...opts.convergence };
	}

	// ------------------------------------------------------------ geometry

	private diagnostics(): ProjectGeometryDiagnostics {
		return new ProjectGeometryDiagnostics({ projectDir: this.opts.projectDir, workDir: this.workDir(), worker: this.geometry() });
	}

	probeGeometry(job: GeometryProbeJob, opts: WorkerRunOptions = {}) { return this.diagnostics().probe(job, opts); }
	private featureEvidence() {
		return new ProjectFeatureEvidence(this.opts.projectDir, relative(this.opts.projectDir, this.workDir()), this.geometry());
	}
	measureFeatureEnvelope(job: FeatureEnvelopeJob, opts: WorkerRunOptions = {}) { return this.featureEvidence().measure(job, opts); }
	previewSurfacePatch(job: SurfacePatchJob, opts: WorkerRunOptions = {}) { return this.featureEvidence().preview(job, opts); }
	inspectCadInventory(file: string, opts: WorkerRunOptions = {}) { return this.geometry().inspect(this.projectFile(file), this.workDir(), opts); }
	probeCadTopology(file: string, opts: WorkerRunOptions = {}) { return this.geometry().probe({ file: this.projectFile(file) }, this.workDir(), opts); }
	previewGeometrySplit(job: SplitGeometryJob, opts: WorkerRunOptions = {}) { return this.diagnostics().previewSplit(job, opts); }
	applyGeometrySplit(job: ApplyGeometrySplit, opts: WorkerRunOptions = {}) { return this.diagnostics().applySplit(job, opts); }
	createOverlapRepairCandidate(job: OverlapRepairJob, opts: WorkerRunOptions = {}) { return this.diagnostics().repairOverlap(job, opts); }
	diagnoseCadValidity(job: CadValidityJob, opts: WorkerRunOptions = {}) { return this.diagnostics().diagnoseCadValidity(job, opts); }
	measureExteriorProtection(job: ExteriorProtectionJob, opts: WorkerRunOptions = {}) { return this.diagnostics().measureExteriorProtection(job, opts); }
	measureLocalOverlap(job: LocalOverlapJob, opts: WorkerRunOptions = {}) { return this.diagnostics().measureLocalOverlap(job, opts); }
	measureLocalBoundary(job: LocalBoundaryJob, opts: WorkerRunOptions = {}) { return this.diagnostics().measureLocalBoundary(job, opts); }
	createPcurveRepairCandidate(job: PcurveRepairJob, opts: WorkerRunOptions = {}) { return this.diagnostics().repairPcurves(job, opts); }
	createProtectedHealingCandidate(job: ProtectedHealingJob, opts: WorkerRunOptions = {}) { return this.diagnostics().healProtected(job, opts); }
	inspectStandaloneShell(job: StandaloneShellInspectJob, opts: WorkerRunOptions = {}) { return this.diagnostics().inspectStandaloneShell(job,opts); }
	sewStandaloneShell(job: StandaloneShellSewJob, opts: WorkerRunOptions = {}) { return this.diagnostics().sewStandaloneShell(job,opts); }
	createReconstructionCandidate(job: ReconstructionJob, opts: WorkerRunOptions = {}) { return this.diagnostics().repairReconstruction(job, opts); }

	/** Every face of a STEP file in the project, for find_faces / save_face_group and viewer picks. */
	async listFaces(file: string, opts: WorkerRunOptions = {}, bodyIndices?: number[]): Promise<FacesResult & { fileSha256: string }> {
		const path = this.projectFile(file);
		const source = await inspectedSource(path, opts.signal);
		return { ...(await this.geometry().faces(path, this.workDir(), opts, bodyIndices)), fileSha256: source.sha256 };
	}

	boundCadFaces(file: string, sha256: string, bodyIndices: number[], opts: WorkerRunOptions = {}) {
		return this.geometry().boundFaces(this.projectFile(file), sha256, bodyIndices, this.workDir(), opts);
	}

	/** Writes an RVE STEP into the project (cad/<name>.step); see rve.ts. */
	async generateRve(name: string, job: Omit<RveGeometryJob, "file">, opts: WorkerRunOptions = {}): Promise<RveGeometry & { file: string }> {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("An RVE name uses letters, digits, '-' and '_' only.");
		const rel = `cad/${name}.step`;
		mkdirSync(join(this.opts.projectDir, "cad"), { recursive: true });
		const r = await this.geometry().rve({ ...job, file: join(this.opts.projectDir, rel) }, this.workDir(), opts);
		return { ...r, file: rel };
	}

	/** Phase 5 simplification (cad/simplify.ts): features of a STEP within the limits. Writes nothing. */
	async findFeatures(file: string, limits: FeatureLimits, opts: WorkerRunOptions = {}): Promise<FeatureList> {
		validateLimits(limits);
		return this.geometry().simplifyFind({ file: this.projectFile(file), limits }, this.workDir(), opts);
	}

	/** A candidate STEP without the chosen features, with its lineage file. The setup is not changed. */
	async simplifyGeometry(file: string, limits: FeatureLimits, featureIds: string[], opts: WorkerRunOptions = {}): Promise<{ candidate: string; lineage: Lineage }> {
		validateLimits(limits);
		if (!featureIds.length) throw new Error("Choose at least one feature id from find_features.");
		return this.candidate(file, "defeature", { limits, featureIds }, (src, out) => this.geometry().simplifyApply({ file: src, limits, featureIds, outputFile: out }, this.workDir(), opts), (r) => defeatureSummary(r as DefeatureResult, file));
	}

	/** Gaps of at most maxGapMm between facing flat faces of two bodies. Writes nothing. */
	async findGaps(file: string, maxGapMm: number, opts: WorkerRunOptions = {}): Promise<{ gaps: CadGap[]; bodies: string[] }> {
		if (!(maxGapMm > 0 && maxGapMm <= 5)) throw new Error("maxGapMm must be in (0, 5] mm.");
		return this.geometry().gapsFind({ file: this.projectFile(file), maxGapMm }, this.workDir(), opts);
	}

	/** A candidate STEP with the chosen gaps closed (filled with a new body or bridged by one of the two). */
	async closeGaps(file: string, maxGapMm: number, closures: GapClosure[], opts: WorkerRunOptions = {}): Promise<{ candidate: string; lineage: Lineage }> {
		if (!(maxGapMm > 0 && maxGapMm <= 5)) throw new Error("maxGapMm must be in (0, 5] mm.");
		if (!closures.length) throw new Error("Choose at least one gap from find_gaps.");
		for (const c of closures) if (c.name !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(c.name)) throw new Error(`Filler name '${c.name}': letters, digits, '-' and '_', starting with a letter.`);
		return this.candidate(file, "closeGaps", { maxGapMm, closures }, (src, out) => this.geometry().gapsClose({ file: src, maxGapMm, closures, outputFile: out }, this.workDir(), opts), (r) => gapsSummary(r as CloseGapsResult, file));
	}

	/** An STL's surface: closed or not, and its size in each possible unit (STL stores none). */
	async inspectStl(file: string, opts: WorkerRunOptions = {}): Promise<StlInspection & { fileSha256: string }> {
		const path = this.stlFile(file);
		return { ...(await this.geometry().stlInspect({ file: path }, this.workDir(), opts)), fileSha256: sha256Of(path) };
	}

	/** A STEP solid from a closed STL in the unit the user confirmed, optionally remeshed coarser. */
	async importStl(file: string, units: StlUnit, name: string, remeshMm: number | undefined, opts: WorkerRunOptions = {}): Promise<{ candidate: string; lineage: Lineage }> {
		if (!STL_UNITS.includes(units)) throw new Error(`units must be one of ${STL_UNITS.join(", ")}.`);
		if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error("The body name uses letters, digits, '-' and '_', starting with a letter.");
		if (remeshMm !== undefined && !(remeshMm > 0)) throw new Error("remeshMm must be positive.");
		const src = this.stlFile(file);
		const out = candidatePath(this.opts.projectDir, file, "stlImport");
		projectGeometryDirectory(this.opts.projectDir, "cad/simplified");
		const sha = sha256Of(src);
		const r = await this.geometry().stlImport({ file: src, units, name, ...(remeshMm ? { remeshMm } : {}), outputFile: join(this.opts.projectDir, out) }, this.workDir(), opts);
		if (sha256Of(src) !== sha) throw new Error("The STL changed during import.");
		return this.recordCandidate(file, sha, out, "stlImport", { units, name, ...(remeshMm ? { remeshMm } : {}) }, r, stlSummary(r, file), units);
	}

	/** The chain of simplifications behind a file in the project, newest first. */
	geometryLineage(file: string): Lineage[] {
		return geometryLineage(this.opts.projectDir, file);
	}

	private async candidate(file: string, kind: LineageKind, operation: Record<string, unknown>, run: (src: string, out: string) => Promise<DefeatureResult | CloseGapsResult>, summary: (r: DefeatureResult | CloseGapsResult) => string) {
		const src = this.projectFile(file);
		const sha = sha256Of(src);
		const out = candidatePath(this.opts.projectDir, file, kind);
		projectGeometryDirectory(this.opts.projectDir, "cad/simplified");
		const r = await run(src, join(this.opts.projectDir, out));
		if (sha256Of(src) !== sha) throw new Error(`${file} changed while the candidate was made; nothing is recorded.`);
		return this.recordCandidate(file, sha, out, kind, operation, r, summary(r));
	}

	private recordCandidate(file: string, sha: string, out: string, kind: LineageKind, operation: Record<string, unknown>, r: Lineage["result"], summary: string, units?: StlUnit) {
		const written = sha256Of(join(this.opts.projectDir, out));
		if (written !== r.outputSha256) throw new Error("The candidate STEP on disk differs from the one the geometry worker reported.");
		const parent = kind !== "stlImport" && readLineage(this.opts.projectDir, file) ? lineageFileOf(file) : undefined;
		const lineage: Lineage = { schemaVersion: 1, kind, createdAt: new Date().toISOString(), source: { file, sha256: sha, ...(units ? { units } : {}) }, output: { file: out, sha256: written }, ...(parent ? { parent } : {}), operation, result: r, summary };
		writeLineage(this.opts.projectDir, lineage);
		return { candidate: out, lineage };
	}

	/** A project-relative STL file (no links or traversal). */
	private stlFile(file: string): string {
		if (!/\.stl$/i.test(file) || isAbsolute(file) || file.split(/[\\/]/).includes("..")) throw new Error("Give a project-relative .stl file.");
		const path = join(this.opts.projectDir, file);
		const st = existsSync(path) ? lstatSync(path) : undefined;
		if (!st?.isFile() || st.isSymbolicLink() || realpathSync(path) !== path) throw new Error(`${file} is not a regular file in the project.`);
		if (st.size > 512 * 1024 * 1024) throw new Error("STL files up to 512 MiB are read.");
		return path;
	}

	/** Openings into a body's internal channels, for internalChannels ports. */
	async channelPorts(g: CadGeometry, hostBody: string, opts: WorkerRunOptions = {}): Promise<ChannelPortCandidate[]> {
		const { file, bodies } = await this.cadBodies(g, opts);
		const host = bodies.find((b) => b.id === hostBody);
		if (!host) throw new UnsupportedError(`No body '${hostBody}' in the model.`);
		return (await this.geometry().channelPorts(file, host.indices, this.workDir(), opts)).ports;
	}

	faceGroups(): FaceGroupStore {
		return new FaceGroupStore(this.opts.projectDir);
	}

	/** The spec's face groups as mesher rules: evidence checked against its hash, regions from the body mapping. */
	private faceGroupRules(spec: SimulationSpec, g: CadGeometry, bodies: CadBody[]) {
		const used = new Set(spec.boundaries.filter((b) => b.where.kind === "faceGroup").map((b) => b.id));
		return spec.boundaries
			.filter((b) => b.where.kind === "faceGroup" && used.has(b.id))
			.map((b) => {
				const ref = g.faceGroups?.find((x) => x.id === (b.where as { id: string }).id);
				if (!ref) throw new UnsupportedError(`Boundary '${b.id}' selects a face group this model does not define.`);
				const evidence = this.faceGroups().load(ref.evidenceId, ref.evidenceSha256);
				const regions = [...new Set(evidence.faces.map((f) => bodies.find((x) => x.indices.includes(f.bodyIndex))?.id).filter((r): r is string => !!r))];
				return { boundary: b.id, group: ref.id, evidence, rule: faceGroupRule(b.id, evidence, regions.length ? regions : bodies.filter((x) => x.role === "solid").map((x) => x.id)) };
			});
	}

	/** Coarse surface of a STEP file in the project: a preview before anything is generated. */
	async previewGeometry(file: string, opts: WorkerRunOptions = {}): Promise<SurfaceBundle> {
		const result = await this.geometry().preview(this.projectFile(file), this.workDir(), opts);
		return previewBundle(result, "geometry");
	}

	/** Surface triangles of a case's mesh, for a mesh preview. */
	async previewMesh(caseDir: string, opts: WorkerRunOptions = {}): Promise<SurfaceBundle> {
		const msh = join(caseDir, "mesh.msh");
		if (existsSync(msh)) return previewBundle(await this.geometry().previewMesh(msh, this.workDir(), opts), "mesh");
		// blockMesh cases have no .msh: foamToVTK already gives their boundary surface, which is the
		// same geometry the solver sees (a ring of block faces, no cells to draw).
		const meta = readMeta(caseDir);
		const bundle = await exportSurfaces(this.opts.runtime, caseDir, meta);
		const triangles = bundle.patches.reduce((n, p) => n + p.triangles.length / 3, 0);
		return { ...bundle, preview: "mesh", previewNote: `${meta.plan.cells.toLocaleString("en")} cells, ${triangles.toLocaleString("en")} boundary triangles` };
	}

	async inspectGeometry(file: string, opts: WorkerRunOptions = {}): Promise<GeometryReport> {
		const r = await this.geometry().inspect(this.projectFile(file), this.workDir(), opts);
		const notes: string[] = [];
		if (r.overlapCheck?.complete === false) notes.push(`Overlap checks are incomplete: ${r.overlapCheck.reason} An empty overlaps list does not establish that no bodies overlap. Simulation preparation remains blocked.`);
		if (r.geometryIssues?.length) notes.push(`${r.geometryIssues.length} bodies have non-positive signed OCC volumes. These measurements do not by themselves identify corruption, orientation or numerical causes. No absolute-value conversion, repair or body removal was applied.`);
		notes.push("thinnestMm is the shortest bounding-box extent, not a measurement of local wall thickness. Use probe_geometry sections for localized evidence.");
		if (r.lengthUnit === "unknown") notes.push("The file does not state its length unit; confirm the sizes with the user.");
		for (const o of r.overlaps) notes.push(`'${o.a}' and '${o.b}' overlap by ${o.volumeMm3.toPrecision(3)} mm³; bodies must only touch.`);
		const round = (v: number) => Number(v.toPrecision(6));
		const tidy = ({ index: _i, ...b }: (typeof r.bodies)[number]) => ({
			...b,
			volumeMm3: round(b.volumeMm3),
			thinnestMm: round(b.thinnestMm),
			minMm: b.minMm.map(round) as [number, number, number],
			maxMm: b.maxMm.map(round) as [number, number, number],
		});

		// Candidate repeated bodies grouped by extents/volume, not a proof of congruence.
		const groups = new Map<string, typeof r.bodies>();
		for (const b of r.bodies) {
			const size = b.maxMm.map((v, k) => (v - b.minMm[k]).toFixed(3)).join("x");
			const key = `${size}|${b.volumeMm3.toPrecision(5)}|${b.boxShaped}`;
			groups.set(key, [...(groups.get(key) ?? []), b]);
		}
		const families = [...groups.values()].map((members) => {
			const b = members[0];
			const names = members.map((m) => m.cadName);
			return {
				count: members.length,
				names: names.length > 4 ? `${names[0]}, ${names[1]}, … ${names.at(-1)}` : names.join(", "),
				pattern: patternFor(names, r.bodies.map((x) => x.cadName)),
				sizeMm: b.maxMm.map((v, k) => round(v - b.minMm[k])) as [number, number, number],
				volumeMm3: round(b.volumeMm3),
				boxShaped: b.boxShaped,
			};
		});
		const large = r.bodies.length > 40;
		const shown = large && !opts.includeBodyInventory ? [...groups.values()].map((m) => m[0]) : r.bodies;
		for (const f of families) {
			const largest = Math.max(...f.sizeMm);
			const thinnest = Math.min(...f.sizeMm);
			if (!f.boxShaped && thinnest < largest / 30) {
				notes.push(`'${f.names}' is thin (${thinnest} mm against ${largest} mm) and curved, so it needs many tetrahedra.`);
			}
		}
		if (large && !opts.includeBodyInventory) {
			notes.push(
				`The file has ${r.bodies.length} bodies in ${families.length} groups with matching bounding-box extents and volume; this does not prove identical shape. 'bodies' lists one representative of each. Confirm material/role assignments before using a '*' pattern (each body belongs to the first entry that matches). Probe selected members when geometry differs.`,
			);
		}
		const pinField = families.find((f) => f.count >= 10 && !f.boxShaped);
		if (pinField) {
			notes.push(
				`${pinField.count} curved bodies with matching size/volume (${pinField.sizeMm.join(" × ")} mm) may be pin fins. Check sections and the intended cavity before proposing fluidDomain 'coverPlate' and an extruded mesher; the grouping alone does not establish straight pins, a flat base or valid ports.`,
			);
		}
		return {
			format: "step",
			geometryIssues: r.geometryIssues,
			overlapCheck: r.overlapCheck,
			lengthUnit: r.lengthUnit,
			bodies: shown.map(tidy),
			bodyCount: r.bodies.length,
			families: families.filter((f) => f.count > 1),
			overlaps: r.overlaps,
			mesher: r.bodies.every((b) => b.boxShaped) ? "rectilinear" : "gmsh",
			notes,
		};
	}

	prepareConformalMesh(spec: SimulationSpec & { geometry: CadGeometry }, opts: MeshPreparationOptions = {}) {
		return prepareConformalMesh(this.opts.projectDir, spec, projectDir => new LocalEngine({
			...this.opts, projectDir, calibrationFile: undefined, calibrate: false, cadAssignments: opts.cadAssignments,
		}), opts);
	}

	private geometry(): GeometryWorker {
		if (!this.opts.geometry) throw new UnsupportedError("Reading STEP files needs gmsh, which is not installed in this app's runtime folder (run scripts/setup/setup-runtime.sh).");
		return this.opts.geometry;
	}

	private workDir(): string {
		projectGeometryDirectory(this.opts.projectDir, ".thermal/geometry");
		return join(this.opts.projectDir, ".thermal", "geometry");
	}

	private projectFile(file: string): string {
		return projectStepFile(this.opts.projectDir, file);
	}

	private async cadBodies(g: CadGeometry, opts: WorkerRunOptions = {}, requireCompleteOverlap = false, repairSpec?: SimulationSpec): Promise<{ file: string; bodies: CadBody[] }> {
		opts.signal?.throwIfAborted();
		const file = this.projectFile(g.file);
		let inspected = await this.geometry().inspect(file, this.workDir(), opts);
		if (repairSpec?.mesh.junctionRepairs?.length) inspected = await inspectionForJunctionPlan(this.opts.projectDir, repairSpec, (await inspectedSource(file, opts.signal)).sha256, inspected, opts.signal);
		if (repairSpec?.mesh.pairedReplacement) inspected = await inspectionForPairedPlan(this.opts.projectDir, repairSpec, (await inspectedSource(file, opts.signal)).sha256, inspected, opts.signal);
		opts.signal?.throwIfAborted();
		if (requireCompleteOverlap && inspected.overlapCheck?.complete !== true) throw new UnsupportedError("Cloud meshing requires complete native STEP overlap verification.");
		return { file, bodies: mapBodies(g, inspected, this.opts.cadAssignments) };
	}

	async previewThermalDomains(spec: SimulationSpec, opts: ThermalDomainPreviewOptions = {}): Promise<ThermalDomainPreview> {
		if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step") throw new UnsupportedError("Thermal-domain review requires STEP geometry.");
		const source = await inspectedSource(this.projectFile(spec.geometry.file), opts.signal);
		const { file, bodies } = await this.cadBodies(spec.geometry, opts, false, spec);
		const layer = spec.fluidDomain?.kind === "coverPlate" ? await this.layer(spec, bodies, file, [], [], undefined, opts, source.sha256) : undefined;
		if (layer?.problems.length) throw new UnsupportedError(layer.problems.join(" "));
		return buildThermalDomainPreview(spec, { file, projectDir:this.opts.projectDir, geometryFile: spec.geometry.file, bodies, source, layer,
			faceRules: this.faceGroupRules(spec, spec.geometry, bodies).map(x => x.rule),
			surfacePatches: this.featureEvidence().meshBindings(spec.boundaries, bodies, source), worker: this.geometry(), workDir: this.workDir() }, opts);
	}

	/** The cover plate's layer analysis; cached, since it reads the whole file. */
	private async layer(spec: SimulationSpec, bodies: CadBody[], file: string, gapCells: number[] = [], sizes: number[] = [], shapes?: Array<"triangles" | "quads">, opts: WorkerRunOptions = {}, sourceSha256?: string): Promise<LayerResult> {
		opts.signal?.throwIfAborted();
		const base = layerJob(spec, bodies, file, sizes);
		const job = { ...base, gapCells, shapes: shapes ?? base.shapes };
		const st = statSync(file);
		const key = createHash("sha256").update(JSON.stringify([job, st.size, st.mtimeMs, LAYER_VERSION, ...(sourceSha256 ? [sourceSha256] : [])])).digest("hex");
		const cacheFile = join(this.workDir(), "layer-cache.json");
		if (!this.layerCache.has(key) && existsSync(cacheFile)) {
			const saved = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, LayerResult>;
			if (saved[key]) this.layerCache.set(key, saved[key]);
		}
		let result = this.layerCache.get(key);
		if (!result) {
			result = await this.geometry().layer(job, this.workDir(), opts);
			opts.signal?.throwIfAborted();
			this.layerCache.set(key, result);
			const saved = existsSync(cacheFile) ? (JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, LayerResult>) : {};
			saved[key] = result;
			writeFileSync(cacheFile, JSON.stringify(saved));
		}
		return result;
	}

	/**
	 * The cover plate's analysis with cross-section counts at the offered resolutions, for both cell
	 * shapes. The prism mesh and its resource estimates use the same counts.
	 */
	private coverLayer(spec: SimulationSpec, bodies: CadBody[], file: string, opts: WorkerRunOptions = {}): Promise<LayerResult> {
		return this.layer(spec, bodies, file, COVER_LEVELS.map((l) => l.across), [], ["triangles", "quads"], opts);
	}

	private caseLayer(spec: SimulationSpec, bodies: CadBody[], file: string, opts: WorkerRunOptions = {}): Promise<LayerResult> {
		return spec.mesh.mesher === "gmsh" ? this.layer(spec, bodies, file, [], [], undefined, opts) : this.coverLayer(spec, bodies, file, opts);
	}

	/** The cover plate's analysis, refusing geometry the extruded mesher cannot build. */
	private async meshableLayer(spec: SimulationSpec, bodies: CadBody[], file: string, opts: WorkerRunOptions = {}): Promise<LayerResult> {
		const layer = await this.caseLayer(spec, bodies, file, opts);
		if (layer.problems.length > 0) throw new UnsupportedError(layer.problems.join(" "));
		return layer;
	}

	/**
	 * Mesh plan for CAD geometry. With caseDir, the mesh is generated into it
	 * (tetrahedral or extruded); without, cell counts are only estimated.
	 */
	private async cadPlan(spec: SimulationSpec, g: CadGeometry, caseDir?: string, opts: CaseGenerationOptions = {}): Promise<MeshPlan> {
		const worker = this.geometry();
		const source = spec.boundaries.some(b => b.where.kind === "cadPatch") ? await inspectedSource(this.projectFile(g.file), opts.signal) : undefined;
		const { file, bodies } = await this.cadBodies(g, opts, !!opts.cloudMeshStaging, spec);
		const mesher = chooseMesher(spec, bodies);
		if (spec.mesh.pairedReplacement && mesher !== "gmsh") throw new UnsupportedError("Paired native CAD revisions require the Gmsh tetrahedral route.");
		if (spec.mesh.cadBoundaryRefinement && (spec.mesh.mesher !== "gmsh" || mesher !== "gmsh")) throw new UnsupportedError("CAD boundary refinement requires the native Gmsh tetrahedral route.");
		if (opts.cloudMeshStaging && mesher !== "rectilinear") throw new UnsupportedError("Cloud meshing requires a native rectilinear CAD mesh plan.");
		if (opts.localRefinement && (mesher !== "extruded" || spec.fluidDomain?.kind !== "coverPlate")) {
			throw new UnsupportedError("The approved local Gmsh refinement requires the original extruded mesh setup.");
		}
		const surfacePatches = source && this.featureEvidence().meshBindings(spec.boundaries, bodies, source);
		const finish = async (plan: MeshPlan, layer?: LayerResult) => {
			if (source && !sameInspectedSource(source, await inspectedSource(this.projectFile(g.file), opts.signal))) throw new UnsupportedError("The STEP changed while resolving its CAD heating patch.");
			if (layer?.notes.length) plan.notes = [...(plan.notes ?? []), ...layer.notes];
			if (surfacePatches?.length) plan.cadPatchAreasM2 = Object.fromEntries(surfacePatches.map(patch => [patch.name, patch.area]));
			return plan;
		};
		const faceGroups = this.faceGroupRules(spec, g, bodies);
		const tetrahedra = async (enclosure: ReturnType<typeof enclosureFor>, layer?: LayerResult) => {
			if (!caseDir) return finish(estimatedTetPlan(spec, bodies, enclosure, layer), layer);
			const job = tetJob(spec, bodies, enclosure, file, join(caseDir, "mesh.msh"), layer);
			// Picked faces win over the plane rules (a tilted heater on a body whose exterior is cooled).
			job.patches = [...faceGroups.map((x) => x.rule), ...job.patches];
			if (surfacePatches?.length) job.surfacePatches = surfacePatches;
			if (opts.strictMesh || surfacePatches?.length || spec.mesh.cadBoundaryRefinement) job.strictMesh = { maxCells: spec.mesh.maxCells };
			if (spec.mesh.cadBoundaryRefinement) job.cadBoundaryRefinement = spec.mesh.cadBoundaryRefinement;
			if (spec.mesh.junctionRepairs?.length || spec.mesh.pairedReplacement) {
				const sourceSha = (await inspectedSource(file, opts.signal)).sha256;
				const pending = await junctionsAfterPairedReplacement(this.opts.projectDir, spec, sourceSha, opts.signal);
				if (spec.mesh.pairedReplacement) job.pairedReplacement = await preparePairedReplacement(this.opts.projectDir, caseDir, spec.mesh.pairedReplacement, sourceSha, opts.signal);
				if (pending.mesh.junctionRepairs?.length) job.junctionGrafts = await prepareJunctionGrafts(this.opts.projectDir, caseDir, pending, sourceSha, opts.signal);
			}
			const result = await worker.mesh(job, this.workDir(), opts);
			if (spec.mesh.cadBoundaryRefinement) {
				if (!result.cadMaterialMesh) throw new Error("The CAD remesh worker returned no material boundary evidence.");
				writeJson(caseDir, "cad-material-mesh.json", result.cadMaterialMesh);
			}
			const plan = tetPlan(spec, bodies, result, enclosure);
			const notes = checkFaceGroupAreas(faceGroups, result.faceGroupAreasMm2 ?? {}, result.faceGroupCoveredMm2 ?? {});
			if (notes.length) plan.notes = [...(plan.notes ?? []), ...notes];
			return finish(plan, layer);
		};
		if (spec.fluidDomain?.kind === "coverPlate") {
			const layer = await this.meshableLayer(spec, bodies, file, opts);
			const region = spec.fluidDomain.material;
			if (mesher === "extruded") {
				if (!caseDir) return finish(estimatedExtrudedPlan(spec, bodies, layer), layer);
				const job = extrudeJob(spec, bodies, file, join(caseDir, "mesh.msh"), layer);
				if (surfacePatches?.length) job.surfacePatches = surfacePatches;
				if (opts.strictMesh || surfacePatches?.length) job.strictMesh = { maxCells: spec.mesh.maxCells };
				if (opts.localRefinement) job.localRefinement = opts.localRefinement;
				const result = await worker.extrude(job, this.workDir(), opts);
				return finish(extrudedPlan(spec, bodies, result), layer);
			}
			return tetrahedra({ box: cavityBox(layer), region }, layer);
		}
		const enclosure = enclosureFor(spec, bodies);
		if (mesher === "rectilinear") {
			const grid = await worker.grid(file, bodyIndices(bodies), enclosure?.box, this.workDir(), opts);
			return rectilinearPlan(spec, bodies, grid, enclosure, !!opts.cloudMeshStaging);
		}
		return tetrahedra(enclosure);
	}

	// ------------------------------------------------------------ this computer

	machine(): MachineProfile {
		return (this.opts.machine ??= machineProfile());
	}

	/** Solver speed: the cached benchmark for this machine, running it once if needed. */
	async timing(opts: EstimateOptions = {}): Promise<Timing> {
		opts.signal?.throwIfAborted();
		const m = this.machine();
		if (this.opts.secondsPerCellIteration) {
			return { ...this.opts.secondsPerCellIteration, speedup: defaultTiming(m).speedup, source: "fixed by the caller" };
		}
		const cached = loadCalibration(this.opts.calibrationFile, machineKey(m, this.opts.runtime.description));
		if (cached) return cached.timing;
		if (opts.diagnosticOnly || opts.skipCalibration || !this.opts.calibrationFile || this.opts.calibrate === false) return defaultTiming(m);
		this.calibrating ??= this.calibrate().finally(() => (this.calibrating = undefined));
		const timing = (await this.calibrating).timing;
		opts.signal?.throwIfAborted();
		return timing;
	}

	/**
	 * The speed benchmark: a 3D aluminium plate heated from below in a water channel (~56k
	 * hexahedra), 40 iterations on one process and, if MPI works, on two. About a minute.
	 */
	async calibrate(): Promise<Calibration> {
		const m = this.machine();
		const dir = join(this.opts.projectDir, ".thermal", "benchmark");
		const problem = openfoamPathProblem(dir);
		if (problem) throw new UnsupportedError(problem);
		const { spec, plan } = benchmarkCase();
		const cells = { fluid: plan.regions.filter((r) => r.kind === "fluid").reduce((s, r) => s + r.cells, 0), solid: 0 };
		cells.solid = plan.cells - cells.fluid;

		const prepare = async (caseDir: string) => {
			rmSync(caseDir, { recursive: true, force: true });
			const build = buildCase(spec, plan);
			for (const [rel, content] of Object.entries(build.files)) {
				mkdirSync(dirname(join(caseDir, rel)), { recursive: true });
				writeFileSync(join(caseDir, rel), rel === "system/controlDict" ? content.replace(/endTime\s+\d+;/, "endTime 40;") : content);
			}
			writeJson(caseDir, "case.json", { spec, plan, monitors: build.monitors, maxIterations: 40 });
			const mesh = await this.mesh(caseDir);
			if (mesh.problems.some((p) => /failed/.test(p))) throw new Error(`The benchmark could not be meshed: ${mesh.problems.join(" ")}`);
		};
		const timed = async (caseDir: string, command: string): Promise<number | string> => {
			const r = await this.opts.runtime.run(command, { cwd: caseDir, logFile: join(caseDir, "log.solver") });
			const clock = solverClocks(r.output);
			const a = clock.find((c) => c.iteration >= 10);
			const b = clock.at(-1);
			if (r.code !== 0 || !a || !b || b.iteration <= a.iteration) return fatalLines(r.output).join(" ") || r.output.split("\n").filter(Boolean).slice(-4).join(" ");
			return (b.seconds - a.seconds) / (b.iteration - a.iteration);
		};

		await prepare(join(dir, "serial"));
		const serial = await timed(join(dir, "serial"), "chtMultiRegionSimpleFoam");
		if (typeof serial === "string") throw new Error(`The speed benchmark failed: ${serial}`);

		let parallel: number | undefined;
		let parallelProblem: string | undefined;
		if (m.performanceCores < 2) parallelProblem = "This computer has one core.";
		else if ((await this.opts.runtime.run("command -v mpirun", { cwd: dir })).code !== 0) parallelProblem = "mpirun is not part of this OpenFOAM installation.";
		else {
			const caseDir = join(dir, "parallel");
			await prepare(caseDir);
			const regions = plan.regions.map((r) => r.name);
			writeDecomposeDicts(caseDir, regions, 2);
			const d = await this.opts.runtime.run("decomposePar -allRegions -force", { cwd: caseDir, logFile: join(caseDir, "log.decomposePar") });
			const t = d.code === 0 ? await timed(caseDir, "mpirun -np 2 chtMultiRegionSimpleFoam -parallel") : fatalLines(d.output).join(" ") || "decomposePar failed";
			if (typeof t === "number") parallel = t;
			else parallelProblem = `A two-process test run failed, so runs use one core: ${t.slice(0, 400)}`;
		}
		rmSync(dir, { recursive: true, force: true });
		const c: Calibration = {
			key: machineKey(m, this.opts.runtime.description),
			measuredAt: new Date().toISOString(),
			benchmarkCells: cells,
			serialSecondsPerIteration: serial,
			parallelSecondsPerIteration: parallel,
			parallelProblem,
			timing: timingFrom(m, serial, cells, parallel),
		};
		if (this.opts.calibrationFile) saveCalibration(this.opts.calibrationFile, c);
		return c;
	}

	async memoryBudget(opts: EstimateOptions = {}): Promise<EffectiveMemoryBudget> {
		opts.signal?.throwIfAborted();
		if (opts.diagnosticOnly) {
			if (this.lastMemoryBudget) return { ...this.lastMemoryBudget, localModelSource: `${this.lastMemoryBudget.localModelSource} (last observation; not refreshed for this diagnostic)`, assumptions: [...this.lastMemoryBudget.assumptions, "Local-model occupancy may have changed since this observation; no live memory probe was performed by the diagnostic."] };
			return effectiveMemoryBudget({ totalGB: this.machine().memoryGB, reservedGB: this.opts.reservedMemoryGB, localModelSource: "Not queried: read-only diagnostic has no previous local-model observation" });
		}
		// A failed/unsupported occupancy probe is unknown, not a measured zero.
		const bytes = await (this.opts.localModelBytes ?? ollamaLoadedBytes)().catch(() => undefined);
		opts.signal?.throwIfAborted();
		return this.lastMemoryBudget = effectiveMemoryBudget({ totalGB: this.machine().memoryGB, reservedGB: this.opts.reservedMemoryGB, localModelGB: bytes === undefined ? undefined : bytes / 1e9, localModelSource: this.opts.localModelBytes ? "caller-provided local-model occupancy" : "Ollama /api/ps only; other model runtimes are not observed" });
	}

	/** Processes for a run: the spec's choice, else the fast cores (fewer for small meshes). */
	private coresFor(spec: SimulationSpec, cells: number, timing: Timing): number {
		const available = timing.speedup.length;
		return Math.max(1, Math.min(spec.execution?.cores ?? recommendedCores(cells, available), available));
	}

	// ------------------------------------------------------------ estimates and options

	async estimateResources(spec: SimulationSpec, opts: EstimateOptions = {}): Promise<ResourceEstimate> {
		opts.signal?.throwIfAborted();
		const plan = spec.geometry.kind === "cad" ? await this.cadPlan(spec, spec.geometry, undefined, opts) : meshPlan(spec);
		const timing = await this.timing(opts);
		const fluidCells = plan.regions.filter((r) => r.kind === "fluid").reduce((s, r) => s + r.cells, 0);
		const cores = this.coresFor(spec, plan.cells, timing);
		const memory = memoryGB(plan.cells, cores);
		const budget = await this.memoryBudget(opts);

		const conflicts: string[] = [];
		const regime = await this.regime(spec, opts);
		opts.signal?.throwIfAborted();
		if (regime.refusal) conflicts.push(regime.refusal);
		const cost = { fluid: fluidCells * (regime.turbulenceModel ? TURBULENT_COST : 1), solid: plan.cells - fluidCells };
		const time = spec.physics.time;
		const maxStepS = time.kind === "transient" ? transientMaxStep(time, spec.heatSources) : undefined;
		const transient = time.kind === "transient" && maxStepS ? {
			minimumSteps: Math.ceil(time.endTimeS / maxStepS), maxStepS, courantLimited: fluidCells > 0,
		} : undefined;
		const minimumMinutes = transient ? secondsPerIteration(cost, timing, cores) * transient.minimumSteps / 60 : undefined;
		const minutes: [number, number] = minimumMinutes === undefined ? runtimeMinutes(cost, timing, cores) : [minimumMinutes, minimumMinutes];
		const resourceAssessment = assessResources({ budget, isCad: spec.geometry.kind === "cad", memoryGB: memory, runtimeMinutes: minutes, timingSource: timing.source, cells: plan.cells, maxCells: spec.mesh.maxCells, solverLabel: "OpenFOAM" });
		conflicts.push(...resourceAssessment.findings.filter(f => f.level === "error").map(f => f.message));
		return {
			cells: plan.cells,
			solidCells: plan.cells - fluidCells,
			memoryGB: memory,
			runtimeMinutes: minutes,
			...(transient && { transient }),
			cores,
			timingSource: timing.source,
			fitsBudget: resourceAssessment.solverFits === true,
			resourceAssessment,
			conflicts,
			notes: [...(plan.notes ?? []), ...regime.notes, ...(transient ? [
				`Transient lower bound ${transient.minimumSteps.toLocaleString()} steps from the time-step cap. Runtime uses the steady per-step benchmark${transient.courantLimited ? "; the flow Courant limit may add steps" : ""}.`,
			] : [])],
		};
	}

	async quickEstimate(spec: SimulationSpec): Promise<QuickResult> {
		return quickEstimate(spec, await this.quickContext(spec));
	}

	async quickContext(spec: SimulationSpec): Promise<QuickContext> {
		if (spec.geometry.kind === "cad" && spec.fluidDomain?.kind === "coverPlate") {
			const { file, bodies } = await this.cadBodies(spec.geometry);
			return { layer: await this.caseLayer(spec, bodies, file) };
		}
		return {};
	}

	private async regime(spec: SimulationSpec, opts: WorkerRunOptions = {}) {
		opts.signal?.throwIfAborted();
		let layer: LayerResult | undefined;
		if (spec.geometry.kind === "cad" && spec.fluidDomain?.kind === "coverPlate") {
			const { file, bodies } = await this.cadBodies(spec.geometry, opts);
			layer = await this.caseLayer(spec, bodies, file, opts);
		}
		opts.signal?.throwIfAborted();
		return flowRegime(spec, layer);
	}

	async meshOptions(spec: SimulationSpec, opts: EstimateOptions = {}): Promise<MeshOptionsReport> {
		opts.signal?.throwIfAborted();
		const machine = this.machine();
		const timing = await this.timing(opts);
		const budget = await this.memoryBudget(opts);
		const { budgetGB } = budget;
		const turbulentCost = (await this.regime(spec, opts)).turbulenceModel ? TURBULENT_COST : 1;
		const options: MeshOption[] = [];
		const notes: string[] = [];
		let extruded: MeshOptionsReport["extruded"];

		const option = (o: Omit<MeshOption, "memoryGB" | "runtimeMinutes" | "cores" | "fits"> & { solidCells?: number }): MeshOption => {
			const cores = this.coresFor(spec, o.cells, timing);
			const memory = memoryGB(o.cells, cores);
			const minutes = runtimeMinutes({ fluid: o.fluidCells * turbulentCost, solid: o.solidCells ?? o.cells - o.fluidCells }, timing, cores);
			const resourceAssessment = assessResources({ budget, isCad: spec.geometry.kind === "cad", memoryGB: memory, runtimeMinutes: minutes, timingSource: timing.source, available: o.available, solverLabel: "OpenFOAM" });
			const fits = o.available && resourceAssessment.solverFits === true;
			const { solidCells, ...rest } = o;
			return {
				...rest,
				cores,
				memoryGB: memory,
				runtimeMinutes: minutes,
				fits,
				resourceAssessment,
				reason: o.reason ?? (o.available && !fits ? `Needs about ${memory} GB; the effective solver budget is ${budgetGB} GB after reserve and observed local-model memory.` : undefined),
			};
		};
		const g = spec.geometry;

		if (g.kind !== "cad") {
			for (const level of ["coarse", "medium", "fine"] as const) {
				const plan = meshPlan({ ...spec, mesh: { ...spec.mesh, resolution: level } });
				const fluid = plan.regions.filter((r) => r.kind === "fluid").reduce((s, r) => s + r.cells, 0);
				options.push(option({ id: `rectilinear-${level}`, scheme: "rectilinear", level, label: `Structured hexahedra · ${level}`, detail: "The built-in shape's graded hexahedral mesh.", cells: plan.cells, fluidCells: fluid, available: true }));
			}
		} else {
			const { file, bodies } = await this.cadBodies(g, opts);
			const localPatches = spec.boundaries.some(b => b.where.kind === "cadPatch");
			if (localPatches) this.featureEvidence().meshBindings(spec.boundaries, bodies, await inspectedSource(file, opts.signal));
			const cover = spec.fluidDomain?.kind === "coverPlate" ? spec.fluidDomain : undefined;
			if (cover) {
				const layer = await this.coverLayer(spec, bodies, file, opts);
				const gapMm = layer.minGap !== undefined ? round3(layer.minGap * 1000) : undefined;
				notes.push(
					`Coolant layer ${round3(layer.height * 1000)} mm high between the base (z = ${round3(layer.floorZ * 1000)} mm) and the cover on the pin tips; ${layer.pins} pins` +
						(gapMm !== undefined ? `, narrowest gap ${gapMm} mm.` : "."),
					...layer.notes,
				);
				const model: ExtrudedModel = { counts: layer.counts, baseVolume: layer.baseVolume, baseThickness: layer.floorZ - (layer.baseBottomZ ?? layer.floorZ), cavityArea: layer.cavityArea };
				if (layer.counts.length > 0) extruded = { ...model, minGapMm: gapMm, fluidFraction: 1 - layer.pinArea / layer.cavityArea };
				const problem = layer.problems.join(" ") || undefined;
				for (const l of COVER_LEVELS) {
					const h = layer.minGap !== undefined ? layer.minGap / l.across : undefined;
					for (const quads of [false, true]) {
						const est = h !== undefined && layer.counts.length > 0 ? extrudedEstimate(model, h, l.layers, quads) : undefined;
						const shape = quads ? "hexahedra" : "prisms";
						// Where the quads meet the tetrahedral base, gmsh's pyramid transition still produces a few
						// cells that fail checkMesh (2026-10-22); offered once that is fixed.
						const hexProblem = quads ? "Not available yet: where the quadrilaterals meet the tetrahedral base, a few cells fail OpenFOAM's mesh check. Use extruded prisms." : undefined;
						options.push(
							option({
								id: `${quads ? "extrudedHex" : "extruded"}-${l.level}`,
								scheme: quads ? "extrudedHex" : "extruded",
								level: l.level,
								label: `Extruded ${shape} · ${l.level}`,
								detail:
									h !== undefined
										? `${l.across} cells across the narrowest gap (cell ${round3(h * 1000)} mm), ${l.layers} layers from base to cover, ${quads ? "mostly quadrilaterals in plan view (hexahedra, some prisms)" : "triangles in plan view"}; base in tetrahedra${quads ? " and pyramids" : ""}.`
										: "Needs at least two pins.",
								cellSizeMm: h !== undefined ? round3(h * 1000) : undefined,
								layers: l.layers,
								cells: est?.total ?? 0,
								fluidCells: est?.coolant ?? 0,
								available: !problem && !hexProblem && est !== undefined,
								reason: problem ?? hexProblem,
							}),
						);
					}
					if (h !== undefined) {
						const tetSpec = { ...spec, mesh: { ...spec.mesh, cellSizeMm: h * 1000 } };
						const plan = estimatedTetPlan(tetSpec, bodies, { box: cavityBox(layer), region: cover.material }, layer);
						const fluid = plan.regions.filter((r) => r.kind === "fluid").reduce((s, r) => s + r.cells, 0);
						options.push(
							option({
								id: `gmsh-${l.level}`,
								scheme: "gmsh",
								level: l.level,
								label: `Tetrahedra · ${l.level}`,
								detail: `${round3(h * 1000)} mm tetrahedra in the coolant and pins, coarser in the base; a cross-check for the prism mesh, at several times its cells.`,
								cellSizeMm: round3(h * 1000),
								cells: plan.cells,
								fluidCells: fluid,
								available: true,
							}),
						);
					}
				}
				options.push(
					option({ id: "rectilinear", scheme: "rectilinear", level: "medium", label: "Box grid", detail: "Exact hexahedra for box-shaped parts.", cells: 0, fluidCells: 0, available: false, reason: "The pins are curved and the ports round; a box grid cannot follow them." }),
				);
			} else {
				const enclosure = enclosureFor(spec, bodies);
				const boxy = !localPatches && bodies.every((b) => b.cad.boxShaped);
				let grid: GridResult | undefined;
				if (boxy) grid = await this.geometry().grid(file, bodyIndices(bodies), enclosure?.box, this.workDir(), opts);
				for (const level of ["coarse", "medium", "fine"] as const) {
					const s = { ...spec, mesh: { ...spec.mesh, resolution: level, cellSizeMm: undefined } };
					if (grid) {
						try {
							const plan = rectilinearPlan(s, bodies, grid, enclosure);
							const fluid = plan.regions.filter((r) => r.kind === "fluid").reduce((x, r) => x + r.cells, 0);
							options.push(option({ id: `rectilinear-${level}`, scheme: "rectilinear", level, label: `Box grid · ${level}`, detail: "Exact hexahedra: every face of every part lies on a grid plane.", cells: plan.cells, fluidCells: fluid, available: true }));
						} catch (e) {
							options.push(option({ id: `rectilinear-${level}`, scheme: "rectilinear", level, label: `Box grid · ${level}`, detail: "", cells: 0, fluidCells: 0, available: false, reason: (e as Error).message }));
						}
					}
					const plan = estimatedTetPlan(s, bodies, enclosure);
					const fluid = plan.regions.filter((r) => r.kind === "fluid").reduce((x, r) => x + r.cells, 0);
					options.push(option({ id: `gmsh-${level}`, scheme: "gmsh", level, label: `Tetrahedra · ${level}`, detail: `Sized to each part's thinnest dimension (×${RESOLUTION[level]}).`, cells: plan.cells, fluidCells: fluid, available: true }));
				}
				if (!boxy) {
					options.push(option({ id: "rectilinear", scheme: "rectilinear", level: "medium", label: "Box grid", detail: "", cells: 0, fluidCells: 0, available: false, reason: localPatches ? "The local heating rectangle requires a tetrahedral mesh." : `Curved or slanted faces: ${bodies.filter((b) => !b.cad.boxShaped).map((b) => b.cad.cadName).join(", ")}.` }));
				}
			}
		}

		// Recommend the medium mesh of the most efficient scheme that fits, else the finest that fits.
		const order: Record<string, number> = { rectilinear: 0, extruded: 1, extrudedHex: 2, gmsh: 3 };
		const fitting = options.filter((o) => o.fits).sort((a, b) => order[a.scheme] - order[b.scheme]);
		const pick = fitting.find((o) => o.level === "medium") ?? fitting.find((o) => o.level === "coarse") ?? fitting[0];
		if (pick) pick.recommended = true;
		if (timing.source.startsWith("not measured")) notes.push("Run times use typical speeds; they become specific to this computer after the first speed measurement.");
		opts.signal?.throwIfAborted();
		const resourceAssessment = assessMeshOptions({ budget, isCad: g.kind === "cad", timingSource: timing.source, options, solverLabel: "OpenFOAM" });
		return { machine, timing, memoryBudgetGB: budgetGB, options, notes, extruded, resourceAssessment };
	}

	// ------------------------------------------------------------ case

	async generateCase(spec: SimulationSpec, opts: CaseGenerationOptions = {}): Promise<{ caseDir: string; files: string[] }> {
		const started = performance.now();
		const source = spec.geometry.kind === "cad" ? await inspectedSource(resolve(this.opts.projectDir, spec.geometry.file), opts.signal) : undefined;
		if (spec.mesh.pairedReplacement && (!source || !spec.mesh.cadBoundaryRefinement || spec.mesh.mesher !== "gmsh")) throw new Error("Paired CAD revisions require explicit current-source Gmsh remeshing and material acceptance tolerances.");
		if (spec.mesh.junctionRepairs?.length && !spec.mesh.cadBoundaryRefinement) throw new Error("Junction grafts require explicit source-bound CAD remeshing and material acceptance tolerances.");
		if (spec.mesh.junctionRepairs?.length) await verifyJunctionSelections(this.opts.projectDir, spec, source!.sha256, opts.signal);
		if (spec.mesh.pairedReplacement) await verifyPairedReplacement(this.opts.projectDir, spec.mesh.pairedReplacement, source!.sha256, opts.signal);
		if (spec.mesh.cadBoundaryRefinement) {
			if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" || source?.sha256 !== spec.mesh.cadBoundaryRefinement.sourceSha256 || spec.mesh.mesher !== "gmsh" || opts.receivedMesh || opts.cloudMeshStaging) throw new Error("Local CAD remeshing requires the frozen current STEP and a fresh native Gmsh Case.");
			opts = { ...opts, strictMesh: true };
		}
		assertFaceContacts(spec, source?.sha256);
		opts.onProgress?.({ phase: "mesh-plan", elapsedMs: 0, details: {} });
		const nativeDir = caseDirectory(this.opts.projectDir, spec, opts.caseKey);
		let caseDir = nativeDir;
		if (opts.cloudMeshStaging) {
			const staging = realpathSync(opts.cloudMeshStaging);
			const location = relative(realpathSync(this.opts.projectDir), staging);
			if (staging !== opts.cloudMeshStaging || !location.startsWith(`.thermal${sep}`) || !opts.caseKey || !opts.skipCalibration || !opts.strictMesh || opts.receivedMesh)
				throw new Error("Cloud mesh generation requires a private project staging directory.");
			caseDir = join(staging, basename(nativeDir));
			const problem = openfoamPathProblem(caseDir);
			if (problem) throw new UnsupportedError(problem);
		}
		const regime = await this.regime(spec, opts);
		if (regime.refusal) throw new UnsupportedError(regime.refusal);
		initializeCaseDirectory(caseDir, opts.caseKey);
		let cachedMesh: MeshCacheEntry | undefined;
		let cacheKey: string | undefined;
		if (getAccelerationSettings(this.opts.projectDir).reuseMeshes && !spec.mesh.cadBoundaryRefinement && !opts.receivedMesh && !opts.cloudMeshStaging && !this.opts.cadAssignments) {
			try {
				cacheKey = await meshReuseKey(this.opts.projectDir, spec, opts);
				cachedMesh = await loadMeshCache(this.opts.projectDir, cacheKey, opts.signal);
			} catch (error) {
				opts.signal?.throwIfAborted();
				writeJsonAtomic(join(caseDir, ".thermal", "mesh-cache-fallback.json"), { reason: error instanceof Error ? error.message : String(error) });
			}
		}
		let build: ReturnType<typeof buildCase>;
		let cover: (CoverPortReference & { stepSha256: string }) | undefined;
		try {
			const received = opts.receivedMesh && await this.receiveCoverMesh(spec, caseDir, opts.receivedMesh, opts);
			cover = received?.cover;
			const plan = received?.plan ?? cachedMesh?.plan ?? (spec.geometry.kind === "cad" ? await this.cadPlan(spec, spec.geometry, caseDir, opts) : meshPlan(spec));
			// A locally generated strict mesh needs the same measured port reference as a received mesh.
			// Keep this evidence attached to the frozen source, including when reusing a compatible mesh.
			if (!cover && opts.strictMesh && spec.geometry.kind === "cad" && spec.fluidDomain?.kind === "coverPlate") {
				const { bodies, file } = await this.cadBodies(spec.geometry, opts);
				const layer = await this.layer(spec, bodies, file, [], [], undefined, opts, source!.sha256);
				if (layer.problems.length) throw new UnsupportedError(layer.problems.join(" "));
				if (!layer.portAreas?.length) throw new UnsupportedError("CAD net opening evidence is unavailable for the cover ports.");
				if (!sameInspectedSource(source!, await inspectedSource(file, opts.signal)))
					throw new UnsupportedError("The STEP changed while verifying the net port openings.");
				cover = { z: layer.coverZ, cellSize: coverCellSize(spec, layer), areas: layer.portAreas, stepSha256: source!.sha256 };
			}
			build = buildCase(spec, plan, {
				turbulence: regime.turbulenceModel ? { inlet: regime.inlet } : undefined,
				strictMesh: opts.strictMesh,
				numericalProfile: opts.numericalProfile,
			});
		} catch (e) {
			rmSync(caseDir, { recursive: true, force: true });
			throw e;
		}
		opts.onProgress?.({ phase: "case-write", elapsedMs: Math.round(performance.now() - started), details: {} });
		for (const [rel, content] of Object.entries(build.files)) {
			mkdirSync(dirname(join(caseDir, rel)), { recursive: true });
			writeFileSync(join(caseDir, rel), content);
		}
		const timing = await this.timing({ skipCalibration: opts.skipCalibration, signal: opts.signal });
		const cores = this.coresFor(spec, build.plan.cells, timing);
		if (cores > 1) writeDecomposeDicts(caseDir, build.plan.regions.map((r) => r.name), cores);
		const { blockMeshDict: _omit, ...plan } = build.plan;
		const notes = { ...build.notes, "constant/regionProperties": [...(build.notes["constant/regionProperties"] ?? []), ...regime.notes] };
		const quick = await this.quickEstimate(spec);
		const meta: CaseMeta & { notes: Record<string, string[]> } = { ...(source && { cadSourceIdentityVersion: 1 as const }), ...(opts.numericalProfile && { numericalProfile: opts.numericalProfile }), spec, plan, monitors: build.monitors, maxIterations: build.maxIterations, cores, turbulent: regime.turbulenceModel, notes, ...(quick.applicable ? { quick } : {}) };
		writeJson(caseDir, "case.json", { ...meta, ...(cover && { receivedCover: cover }) });
		if (source && spec.geometry.kind === "cad") {
			const current = await inspectedSource(resolve(this.opts.projectDir, spec.geometry.file), opts.signal);
			if (source.sha256 !== current.sha256 || source.size !== current.size) throw new Error("The CAD source changed during Case generation. Prepare a new Case from the current source.");
			writeJsonAtomic(join(caseDir, ".thermal", "cad-source.json"), { schemaVersion: 1, projectFile: spec.geometry.file, sha256: source.sha256, sizeBytes: source.size, generatedAt: new Date().toISOString() });
		}
		if (cacheKey) writeJsonAtomic(join(caseDir, ".thermal", "mesh-cache-key.json"), { key: cacheKey });
		if (cachedMesh) await applyMeshCache(this.opts.projectDir, caseDir, cachedMesh, opts.signal);
		writeStageCosts(caseDir, { generateMs: performance.now() - started });
		return { caseDir, files: Object.keys(build.files) };
	}

	private async receiveCoverMesh(spec: SimulationSpec, caseDir: string, input: NonNullable<CaseGenerationOptions["receivedMesh"]>, opts: CaseGenerationOptions) {
		if (!opts.caseKey || !opts.strictMesh || !opts.skipCalibration || spec.geometry.kind !== "cad" ||
			spec.fluidDomain?.kind !== "coverPlate" || spec.runtime.distribution !== "esi" || spec.runtime.version !== "v2512" ||
			input.plan.mesher !== "gmshToFoam" || input.plan.mshFile !== "mesh.msh")
			throw new UnsupportedError("Mesh receipt requires a new v2512 CAD cover-plate Case with strict checks.");
		const { bodies, file } = await this.cadBodies(spec.geometry, opts);
		const source = await inspectedSource(file, opts.signal);
		// Geometry-only: no 2D mesh counts or regenerated Gmsh mesh are needed for the port reference.
		const layer = await this.layer(spec, bodies, file, [], [], undefined, opts, source.sha256);
		if (layer.problems.length) throw new UnsupportedError(layer.problems.join(" "));
		if (!layer.portAreas?.length) throw new UnsupportedError("CAD net opening evidence is unavailable for the cover ports.");
		if (!sameInspectedSource(source, await inspectedSource(file, opts.signal)))
			throw new UnsupportedError("The STEP changed while verifying the net port openings.");
		const plan = structuredClone(input.plan);
		const patches = this.featureEvidence().meshBindings(spec.boundaries, bodies, source);
		plan.cadPatchAreasM2 = Object.fromEntries(patches.map(patch => [patch.name, patch.area]));
		const target = join(caseDir, "mesh.msh");
		await copyFile(input.file, target, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
		if ((await inspectedSource(target, opts.signal)).sha256 !== input.sha256)
			throw new Error("The submitted mesh bytes changed before they were staged.");
		return { plan, cover: { z: layer.coverZ, cellSize: coverCellSize(spec, layer), areas: layer.portAreas, stepSha256: source.sha256 } };
	}

	async mesh(caseDir: string, signal?: AbortSignal, onProgress?: WorkerRunOptions["onProgress"], { strictMesh = false, diagnoseMesh = false, verifyExistingBlockMesh = false } = {}): Promise<MeshReport> {
		const started = performance.now();
		const stage = (phase: string) => {
			signal?.throwIfAborted();
			onProgress?.({ phase, elapsedMs: Math.round(performance.now() - started), details: {} });
		};
		const meta = readMeta(caseDir) as CaseMeta & { receivedCover?: CoverPortReference & { stepSha256: string } };
		await this.assertFrozenCadSource(caseDir, meta, signal);
		strictMesh ||= meta.spec.boundaries.some(b => b.where.kind === "cadPatch");
		strictMesh ||= !!meta.spec.mesh.cadBoundaryRefinement;
		const run = (cmd: string, log: string) => this.opts.runtime.run(cmd, { cwd: caseDir, logFile: join(caseDir, log), signal });
		const reusedMesh = await validateReusedMesh(caseDir, meta, signal);

		if (reusedMesh) {
			stage("mesh-reuse");
			rmSync(join(caseDir, "0"), { recursive: true, force: true });
			cpSync(join(caseDir, "0.orig"), join(caseDir, "0"), { recursive: true });
		} else if (verifyExistingBlockMesh) {
			if (!strictMesh || meta.plan.mesher !== "blockMesh" || meta.spec.runtime.distribution !== "esi" || meta.spec.runtime.version !== "v2512")
				throw new UnsupportedError("An existing blockMesh result requires strict OpenCFD v2512 re-acceptance.");
			rmSync(join(caseDir, "0"), { recursive: true, force: true });
			cpSync(join(caseDir, "0.orig"), join(caseDir, "0"), { recursive: true });
		} else {
			if (meta.plan.mesher === "gmshToFoam") {
				stage("mesh-convert");
				const conv = await run(`gmshToFoam ${meta.plan.mshFile}`, "log.gmshToFoam");
				if (conv.code !== 0) return meshFailure(caseDir, "gmshToFoam failed", conv.output, diagnoseMesh ? "mesh-convert" : undefined);
				const boundary = join(caseDir, "constant", "polyMesh", "boundary");
				writeFileSync(boundary, setPatchTypes(readFileSync(boundary, "utf8"), meta.plan.patchTypes));
			} else {
				stage("mesh-block");
				const block = await run("blockMesh", "log.blockMesh");
				if (block.code !== 0) return meshFailure(caseDir, "blockMesh failed", block.output, diagnoseMesh ? "mesh-block" : undefined);
			}
			rmSync(join(caseDir, "0"), { recursive: true, force: true });
			cpSync(join(caseDir, "0.orig"), join(caseDir, "0"), { recursive: true });
			// `-cellZonesOnly`: split strictly along the cell zones the mesher wrote, one region per
			// body. Without it, `splitMeshRegions` also walks the mesh and splits every zone into its
			// connected parts: 1192 pin solids standing on a base become 1192 regions instead of the
			// one `pins` region the case declares (seen as `Number of regions: 1195`), which takes
			// tens of minutes and then fails. Zones are already the regions here, so walking adds
			// nothing.
			stage("mesh-region-split");
			const split = await run("splitMeshRegions -cellZonesOnly -overwrite", "log.splitMeshRegions");
			if (split.code !== 0) return meshFailure(caseDir, "splitMeshRegions failed", split.output, diagnoseMesh ? "mesh-region-split" : undefined);
			// ESI leaves a single cell zone in the default mesh. The multi-region solver
			// still reads its named region; refresh it on every mesh, including retries.
			if (meta.plan.regions.length === 1 && /Only one region\.\s*Doing nothing\./.test(split.output)) {
				// `-cellZonesOnly` writes the single zone in place, so there is nothing to copy then.
				const target = join(caseDir, "constant", meta.plan.regions[0].name, "polyMesh");
				rmSync(target, { recursive: true, force: true });
				cpSync(join(caseDir, "constant", "polyMesh"), target, { recursive: true });
			}
		}
		stage("mesh-check");
		const nativeEvidence = diagnoseMesh && meta.spec.runtime.distribution === "esi" && meta.spec.runtime.version === "v2512";
		const materialBefore = meta.spec.mesh.cadBoundaryRefinement && await materialMeshSnapshot(caseDir, meta.plan.regions.map(region => region.name), signal, false);
		const command = strictMesh ? STRICT_CHECK_MESH : "checkMesh -allRegions";
		const check = await run(command + (nativeEvidence ? " -writeChecks json -writeSets vtk" : ""), "log.checkMesh");

		const quality = strictMesh ? parseStrictMeshQuality(check, meta.plan.regions.map(r => r.name), nativeEvidence) : undefined;
		const problems = quality ? [...quality.problems] : check.output.split("\n").filter((l) => l.includes("***")).map((l) => l.trim());
		if (verifyExistingBlockMesh && (!/\bOpenFOAM.com\b/i.test(check.output) || !/\b(?:OPENFOAM=2512|version=v2512)\b/.test(check.output)))
			problems.push("Local cloud mesh acceptance requires the OpenCFD v2512 runtime.");
		let regions = meta.plan.regions.map((r) => ({ name: r.name, kind: r.kind, cells: r.cells }));
		let cells = meta.plan.cells;
		if (quality) {
			const actual = new Map(quality.regions.map(r => [r.name, r.cells]));
			if (regions.every(r => actual.get(r.name) !== undefined)) {
				regions = regions.map(r => ({ ...r, cells: actual.get(r.name)! }));
				cells = regions.reduce((total, r) => total + r.cells, 0);
			}
		} else {
			const ok = (check.output.match(/^\s*Mesh OK\./gm) ?? []).length;
			if (check.code !== 0) problems.push(...fatalLines(check.output), `checkMesh exited with code ${check.code}; see log.checkMesh.`);
			if (ok !== meta.plan.regions.length) problems.push(`checkMesh confirmed ${ok} of ${meta.plan.regions.length} regions.`);
		}
		let conformalInterfaces: MeshReport["conformalInterfaces"];
		let failedPhase = problems.length ? "mesh-check" : undefined;
		// In strict mode, preserve interface evidence even if a quality criterion fails.
		if (strictMesh || !problems.length) {
			try {
				if (meta.plan.interfaces.length) stage("mesh-conformity");
				conformalInterfaces = await verifySplitInterfaces(caseDir, meta.plan, signal, !!meta.receivedCover || verifyExistingBlockMesh);
			} catch (error) {
				if (signal?.aborted) throw error;
				failedPhase ??= "mesh-conformity";
				problems.push(`Conformal interface check failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (!problems.length && meta.spec.interfaces.some(i => i.resistance.kind === "faceContactResistance")) {
			try { stage("mesh-contacts"); await resolveFaceContacts(caseDir, meta.spec, meta.plan, signal); }
			catch (error) {
				if (signal?.aborted) throw error;
				failedPhase = "mesh-contacts";
				problems.push(`Face contact verification failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const limited = !problems.length ? limitNonOrthogonalCorrection(caseDir, check.output) : [];
		const report: MeshReport = {
			cells, regions,
			...(limited.length ? { notes: limited } : {}),
			checkMeshPassed: problems.length === 0,
			problems,
			...(diagnoseMesh && failedPhase && { failedPhase }),
			...(nativeEvidence && problems.length > 0 && { checks: collectMeshCheckEvidence(caseDir, regions.map(row => row.name), meta.spec) }),
			...(quality ? { quality } : {}),
			...(conformalInterfaces ? { conformalInterfaces } : {}),
		};
		if (meta.spec.mesh.cadBoundaryRefinement) {
			try {
				stage("mesh-material-acceptance");
				const afterInputs = await materialMeshSnapshot(caseDir, meta.plan.regions.map(region => region.name), signal, false);
				if (afterInputs !== materialBefore) throw new Error("The CAD or native material mesh changed during strict acceptance.");
				const evidence = readJson<CadMaterialMesh>(caseDir, "cad-material-mesh.json");
				if (!evidence) throw new Error("No source-bound CAD material mesh measurements are available.");
				if(meta.spec.geometry.kind!=="cad")throw new Error("Native material ownership requires the original CAD source.");
				stage("mesh-original-cad-material-ownership");
				const ownership=await auditNativeMaterialOwnership({caseDir,sourceFile:this.projectFile(meta.spec.geometry.file),sourceSha256:meta.spec.mesh.cadBoundaryRefinement.sourceSha256,regions:report.regions,evidence,worker:this.geometry(),workDir:this.workDir(),runtime:this.opts.runtime,signal,onProgress});
				writeJson(caseDir,"material-ownership.json",ownership);
				report.materialOwnership=ownership;
				if(!ownership.passed)report.problems.push(`Original-CAD material audit: ${ownership.mismatched} definite mismatches, ${ownership.uncertain} uncertain points; ${ownership.coverage.omittedCellCentres} native centres and ${ownership.coverage.omittedNearBoundaryPoints} near-boundary points unexamined.`);
				if(await materialMeshSnapshot(caseDir,meta.plan.regions.map(region=>region.name),signal,false)!==materialBefore)throw new Error("The native mesh changed during original-CAD material classification.");
				const after=await materialMeshSnapshot(caseDir,meta.plan.regions.map(region=>region.name),signal);
				const accepted = assessMaterialMesh(meta.spec, evidence, quality, after, await materialMeshFileHash(join(caseDir, "mesh.msh"), signal));
				if(!ownership.passed)accepted.problems.push("The actual native point classifications against original CAD are incomplete, mismatched or uncertain.");
				if (!report.checkMeshPassed) accepted.problems.push(...report.problems);
				if (!conformalInterfaces || conformalInterfaces.length !== evidence.interfaces.length || evidence.interfaces.some(face => !conformalInterfaces!.some(native => native.faces === face.triangles && face.regions.every(region => native.regions.includes(region))))) accepted.problems.push("Native shared-interface coverage differs from the measured CAD material mesh.");
				accepted.passed = accepted.problems.length === 0;
				writeJson(caseDir, "material-mesh-acceptance.json", accepted);
				report.materialMeshAcceptance = accepted;
				if (!accepted.passed) { report.checkMeshPassed = false; report.failedPhase = "mesh-material-acceptance"; report.problems.push(...accepted.problems); }
			} catch (error) {
				if (signal?.aborted) throw error;
				report.checkMeshPassed = false; report.failedPhase = "mesh-material-acceptance";
				report.problems.push(error instanceof Error ? error.message : String(error));
			}
		}
		if (report.checkMeshPassed && meta.spec.boundaries.some(b => b.condition.kind === "surfacePower")) {
			try {
				stage("mesh-boundaries");
				report.surfacePowerEvidence = await reviewSurfacePowerOnMesh(caseDir, meta.spec, meta.plan, this.opts.runtime, signal);
			} catch (error) {
				if (signal?.aborted) throw error;
				report.checkMeshPassed = false;
				if (diagnoseMesh) report.failedPhase = "mesh-boundaries";
				report.problems.push(`Surface-power review failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (report.checkMeshPassed && meta.receivedCover && meta.spec.fluidDomain?.kind === "coverPlate") {
			try {
				stage("mesh-boundaries");
				const patchNames = Object.fromEntries(meta.spec.fluidDomain.ports.map(port => {
					const bindings = meta.spec.boundaries.filter(boundary => boundary.where.kind === "port" && boundary.where.id === port.id);
					if (bindings.length !== 1) throw new Error(`Port ${port.id} needs exactly one physical boundary binding.`);
					return [port.id, bindings[0].id];
				}));
				const ports = await verifyCoverPortMesh(caseDir, meta.spec.fluidDomain, meta.receivedCover, signal, patchNames);
				report.coverPorts = ports;
				const mm2 = (area: number) => (area * 1e6).toFixed(4);
				for (const { patch, areaM2, comparison } of ports) {
					if (comparison.passed) continue;
					report.checkMeshPassed = false;
					report.failedPhase = "mesh-boundaries";
					const reason = comparison.toleranceM2 >= comparison.openAreaM2
						? "the mesh rim is too coarse to resolve the net opening" : "the area difference exceeds the measured rim allowance";
					report.problems.push(`Port ${patch} failed the CAD net area check because ${reason} (mesh ${mm2(areaM2)} mm², CAD ${mm2(comparison.openAreaM2)} mm², difference ${mm2(comparison.differenceM2)} mm², rim allowance ${mm2(comparison.toleranceM2)} mm²).`);
				}
			} catch (error) {
				if (signal?.aborted) throw error;
				report.checkMeshPassed = false;
				report.failedPhase = "mesh-boundaries";
				report.problems.push(error instanceof Error ? error.message : String(error));
			}
		}
		if (report.checkMeshPassed) report.resolutionEvidence = collectMeshResolution(caseDir, report.regions);
		await this.assertFrozenCadSource(caseDir, meta, signal);
		writeJson(caseDir, "mesh.json", report);
		if (report.checkMeshPassed && getAccelerationSettings(this.opts.projectDir).reuseMeshes) {
			try { await saveMeshCache(this.opts.projectDir, caseDir, meta, signal); }
			catch (error) { signal?.throwIfAborted(); writeJsonAtomic(join(caseDir, ".thermal", "mesh-cache-fallback.json"), { reason: error instanceof Error ? error.message : String(error) }); }
		}
		if (reusedMesh) {
			const receipt = join(caseDir, ".thermal", "mesh-reuse.json");
			writeJsonAtomic(receipt, { ...JSON.parse(readFileSync(receipt, "utf8")), checkedAgain: report.checkMeshPassed });
		}
		writeStageCosts(caseDir, { meshMs: performance.now() - started });
		return report;
	}

	private async assertFrozenCadSource(caseDir: string, meta: CaseMeta, signal?: AbortSignal): Promise<void> {
		if (meta.spec.geometry.kind !== "cad") return;
		const frozen = readJson<{ schemaVersion: number; projectFile: string; sha256: string; sizeBytes: number }>(caseDir, "cad-source.json");
		// Historical working meshes remain usable, but are never retroactively assigned today's
		// STEP identity. Numerical archival still requires frozenGeometryIdentity independently.
		if (!existsSync(join(caseDir, ".thermal", "cad-source.json")) && !meta.cadSourceIdentityVersion) return;
		if (frozen?.schemaVersion !== 1 || frozen.projectFile !== meta.spec.geometry.file || !/^[a-f0-9]{64}$/.test(frozen.sha256) || !Number.isSafeInteger(frozen.sizeBytes)) throw new Error("This CAD Case has no frozen source identity. Generate a new Case before meshing or numerical archival.");
		const current = await inspectedSource(resolve(this.opts.projectDir, meta.spec.geometry.file), signal);
		if (current.sha256 !== frozen.sha256 || current.size !== frozen.sizeBytes) throw new Error("The STEP source no longer matches the generated Case. Prepare a new Case; previous fields must not be reassigned to another geometry.");
	}

	// ------------------------------------------------------------ runs

	async startRun(caseDir: string, signal?: AbortSignal, options: RunStartOptions = {}): Promise<string> {
		validateRunStartOptions(options);
		signal?.throwIfAborted();
		const startedAtMs = Date.now();
		const meta = readMeta(caseDir);
		await this.assertFrozenCadSource(caseDir, meta, signal);
		await assertMaterialMeshAcceptance(caseDir, meta.spec, meta.plan.regions.map(region => region.name), signal);
		await resolveFaceContacts(caseDir, meta.spec, meta.plan, signal, true);
		await assertFaceContactStartTime(caseDir, meta.spec, signal);
		assertSolverPrecheck(await solverPrecheck({ caseDir, signal }));
		signal?.throwIfAborted();
		// A fresh run: drop results, time folders and decompositions from any earlier run.
		rmSync(join(caseDir, "postProcessing"), { recursive: true, force: true });
		for (const d of readdirSync(caseDir)) {
			if ((/^\d+(\.\d+)?$/.test(d) && d !== "0") || /^processor\d+$/.test(d)) rmSync(join(caseDir, d), { recursive: true, force: true });
		}
		rmSync(join(caseDir, "STOP"), { force: true });

		const cores = meta.cores ?? 1;
		const solver = meta.spec.physics.time.kind === "transient" ? "chtMultiRegionFoam" : "chtMultiRegionSimpleFoam";
		let command = solver;
		if (cores > 1) {
			const d = await this.opts.runtime.run("decomposePar -allRegions -force", { cwd: caseDir, logFile: join(caseDir, "log.decomposePar"), signal });
			if (d.code !== 0) throw new Error(`Splitting the mesh for ${cores} processes failed: ${fatalLines(d.output).join(" ") || "see log.decomposePar"}`);
			command = `mpirun -np ${cores} ${solver} -parallel`;
		}

		const runId = `${basename(caseDir)}@${Date.now()}`;
		// Bind the completed fields to the exact inputs used at launch. The seal is evidence,
		// not itself an input, so it is deliberately excluded from caseInputsHash.
		const inputsHash = await caseInputsHash(caseDir, signal);
		signal?.throwIfAborted();
		writeJsonAtomic(join(caseDir, ".thermal", "run-inputs.json"), { schemaVersion: 1, runId, inputsHash, sealedAt: new Date().toISOString() });
		signal?.throwIfAborted();
		const rec: RunRecord = { runId, caseDir, state: "running", iterations: 0, maxResidual: 1, converged: false, cores, startedAtMs, ...(options.maxFieldResidual !== undefined && { startOptions: { maxFieldResidual: options.maxFieldResidual } }) };
		const child = this.opts.runtime.start(command, { cwd: caseDir, logFile: join(caseDir, "log.solver") });
		rec.child = child;
		this.runs.set(runId, rec);
		this.liveRuns.add(runId);
		child.once("error", error => {
			rec.state = "failed";
			rec.message = `The solver process could not start: ${error.message}`;
		});
		rec.timer = setInterval(() => this.poll(rec, meta), this.opts.pollMs ?? 2000);
		rec.done = new Promise((resolveDone) => child.once("close", code => {
			void this.finish(rec, meta, code).catch(error => {
				rec.state = "failed";
				rec.child = undefined;
				rec.message = `The solver finished but its result could not be finalized: ${error instanceof Error ? error.message : String(error)}`;
			}).finally(() => { this.liveRuns.delete(runId); resolveDone(); });
		}));
		return runId;
	}

	/** Includes live runs that have not written their final run.json yet. */
	hasActiveRuns(): boolean { return this.liveRuns.size > 0 || [...this.runs.values()].some(r => ["queued", "meshing", "running"].includes(r.state)); }

	/** After the solver exits: final state, and for parallel runs the results gathered back into one case. */
	private async finish(rec: RunRecord, meta: CaseMeta, code: number | null): Promise<void> {
		clearInterval(rec.timer);
		this.poll(rec, meta);
		// STOP is observed by the solver asynchronously; its final written iteration must still
		// satisfy the launch contract, rather than inheriting an earlier passing observation.
		if (rec.converged && rec.startOptions?.maxFieldResidual !== undefined && !this.fieldResidualsPassed(rec, meta)) rec.converged = false;
		const log = safeTail(join(rec.caseDir, "log.solver"), 200_000);
		if (rec.state === "failed") rec.message ??= "Run failed validity checks.";
		else if (rec.state === "stopped") rec.message ??= "Stopped by request.";
		else if (rec.state === "diverged") rec.message ??= "The solution diverged.";
		else if (rec.converged) rec.state = "converged";
		else if (code !== 0) {
			const diverged = /nan|Floating point exception|sigFpe/i.test(log);
			rec.state = diverged ? "diverged" : "failed";
			rec.message = fatalLines(log).join(" ") || `Solver exited with code ${code}.`;
			if ((rec.cores ?? 1) > 1 && rec.iterations === 0 && /MPI_Init|OPAL ERROR|PMIx|ORTE|mpirun/.test(log)) {
				const problem = log.split("\n").find((l) => /OPAL ERROR|MPI_Init|PMIx/.test(l))?.trim() ?? "MPI did not start";
				markParallelBroken(this.opts.calibrationFile, machineKey(this.machine(), this.opts.runtime.description), problem);
				rec.message = `The parallel solver could not start on this computer (${problem}). Later runs use one core: generate the case again and restart.`;
			}
		} else if (meta.spec.physics.time.kind === "transient") {
			// The solver exits cleanly at its end time: the run is complete.
			const end = meta.spec.physics.time.endTimeS;
			if ((rec.timeS ?? 0) >= end * (1 - 1e-6)) {
				rec.state = "converged";
				rec.converged = true;
			} else {
				rec.state = "stopped";
				rec.message = `Ended at ${rec.timeS ?? 0} s, before the end time ${end} s.`;
			}
		} else {
			rec.state = "stopped";
			rec.message = `Reached the iteration limit (${meta.maxIterations}) before results settled.`;
		}
		if ((rec.cores ?? 1) > 1 && rec.state !== "failed" && rec.state !== "diverged") {
			const r = await this.opts.runtime.run("reconstructPar -allRegions -latestTime", { cwd: rec.caseDir, logFile: join(rec.caseDir, "log.reconstructPar") });
			if (r.code !== 0) {
				rec.state = "failed";
				rec.message = `The run finished but its results could not be gathered from the ${rec.cores} processes: ${fatalLines(r.output).join(" ") || "see log.reconstructPar"}`;
			}
		}
		if (rec.state === "converged" && meta.spec.physics.time.kind === "transient") {
			const end = meta.spec.physics.time.endTimeS;
			const finalDirectory = readdirSync(rec.caseDir, { withFileTypes: true }).find(entry =>
				entry.isDirectory() && Number.isFinite(Number(entry.name)) && Math.abs(Number(entry.name) - end) <= end * 1e-6);
			if (!finalDirectory || !meta.plan.regions.every(region => existsSync(join(rec.caseDir, finalDirectory.name, region.name, "T")))) {
				rec.state = "failed";
				rec.message = "The transient ended without a complete temperature field at the declared end time.";
			}
		}
		rec.child = undefined;
		writeStageCosts(rec.caseDir, { ...(rec.startedAtMs !== undefined && { solverMs: Date.now() - rec.startedAtMs }), iterations: rec.iterations });
		writeJson(rec.caseDir, "run.json", { ...rec, child: undefined, timer: undefined, done: undefined, flowHistory: undefined });
	}

	private fieldResidualsPassed(rec: RunRecord, meta: CaseMeta): boolean {
		const maximum = rec.startOptions?.maxFieldResidual;
		if (maximum === undefined) return true;
		return fullIterationResidualsPassed(meta.plan.regions.map(r => r.name),
			meta.monitors.residuals.map(r => ({ region: r.region, requiredFields: plannedResidualFields(meta, r.region), table: readDat(rec.caseDir, r.region, r.name) })), maximum);
	}

	/** Reads monitors, decides convergence, and asks the solver to write and stop. */
	private poll(rec: RunRecord, meta: CaseMeta): void {
		let iterations = 0;
		let maxResidual = 0;
		// Energy residuals plateau around 1e-3 on unstructured meshes even once every temperature is
		// fixed to 1e-6 K, so only the flow equations count towards the residual limit.
		let flowResidual = 0;
		for (const r of meta.monitors.residuals) {
			const t = readDat(rec.caseDir, r.region, r.name);
			const last = t?.rows.at(-1);
			if (last) iterations = Math.max(iterations, Number(last[0]));
			for (const [field, v] of Object.entries(latestResiduals(t))) {
				const x = Number.isNaN(v) ? Infinity : v;
				maxResidual = Math.max(maxResidual, x);
				if (field !== "h") flowResidual = Math.max(flowResidual, x);
			}
		}
		// A transient run's residual rows are time steps, their first column physical time.
		const transient = meta.spec.physics.time.kind === "transient";
		if (transient) {
			const rows = meta.monitors.residuals.map((r) => readDat(rec.caseDir, r.region, r.name)?.rows ?? []);
			rec.timeS = Math.max(0, ...rows.map((r) => Number(r.at(-1)?.[0] ?? 0)));
			iterations = Math.max(0, ...rows.map((r) => r.length));
		}
		rec.iterations = iterations;
		rec.maxResidual = maxResidual;
		rec.flowResidual = meta.monitors.residuals.length > 0 ? flowResidual : undefined;
		if (rec.state !== "running") return;
		const rangeProblem = fluidRangeViolation(rec.caseDir, meta);
		if (rangeProblem) {
			rec.state = "failed";
			rec.converged = false;
			rec.message = rangeProblem;
			rec.child?.kill("SIGTERM");
			return;
		}
		if (rec.converged) return;

		if (!Number.isFinite(maxResidual) || maxResidual > 1e3) {
			rec.state = "diverged";
			rec.message = "Residuals blew up; the solution diverged.";
			rec.child?.kill("SIGTERM");
			return;
		}
		// A transient run goes to its end time: no settling criterion.
		if (transient) return;
		if (!Number.isFinite(maxResidual) || maxResidual > 1e3) {
			rec.state = "diverged";
			rec.message = "Residuals blew up; the solution diverged.";
			rec.child?.kill("SIGTERM");
			return;
		}
		const { windowIterations, temperatureChangeK } = this.criteria;
		if (rec.startOptions?.maxFieldResidual !== undefined && !this.fieldResidualsPassed(rec, meta)) return;
		if (flowResidual > this.criteria.maxResidual) {
			if (this.stalledButSettled(rec, meta, iterations, flowResidual)) {
				rec.converged = true;
				rec.flowStalled = true;
				requestStop(rec.caseDir);
			}
			return;
		}
		if (iterations < windowIterations) return;
		const settled = meta.monitors.patchAverage
			.filter((m) => m.field === "T")
			.every((m) => {
				const s = series(readDat(rec.caseDir, m.region, m.name));
				const last = s.at(-1);
				const before = [...s].reverse().find(([it]) => it <= (last?.[0] ?? 0) - windowIterations);
				return last && before && Math.abs(last[1] - before[1]) < temperatureChangeK;
			});
		if (settled) {
			rec.converged = true;
			requestStop(rec.caseDir);
			return;
		}
		// Settled at the noise level: low residuals, temperatures oscillating by a fraction of a
		// per mille of the rise but never by less than the strict 1e-4 K per window (a graded
		// closed-channel plate of 131 000 cells wandered by ±8 mK of a 17 K rise for 5000
		// iterations). Over 500 and over 1000 iterations alike: a real drift grows with the window.
		if (iterations >= 1500) {
			const w500 = temperatureWander(rec.caseDir, meta, 500);
			const w1000 = temperatureWander(rec.caseDir, meta, 1000);
			if (w500 && w1000 && w500.wander <= w500.bound && w1000.wander <= w1000.bound) {
				rec.converged = true;
				rec.settledWithinK = Math.max(w500.wander, w1000.wander);
				requestStop(rec.caseDir);
			}
		}
	}

	/**
	 * A flow that never settles (a jet that sheds, Re of order 1000+ at a port) keeps its residuals at
	 * 1e-3..1e-2 forever, while the temperatures stop moving. After 1500 iterations, if the flow
	 * residual has not halved over the last 1000 iterations and no monitored temperature moved more
	 * than 0.2 % of the temperature rise (at least 1e-3 K) over the last 500, the run stops as settled
	 * with a stalled flow; verification says so, with the actual wander. (A Re 12,000 jet in SST wanders
	 * by about 0.07 K of a 34 K rise.)
	 */
	private stalledButSettled(rec: RunRecord, meta: CaseMeta, iterations: number, flowResidual: number): boolean {
		const h = (rec.flowHistory ??= []);
		if (h.length === 0 || iterations >= h.at(-1)![0] + 500) h.push([iterations, flowResidual]);
		if (iterations < 1500) return false;
		const before = [...h].reverse().find(([it]) => it <= iterations - 1000);
		if (!before || flowResidual < 0.5 * before[1]) return false;
		const w = temperatureWander(rec.caseDir, meta, 500);
		if (!w || w.wander > w.bound) return false;
		rec.settledWithinK = w.wander;
		return true;
	}

	async runStatus(runId: string): Promise<RunStatus> {
		const rec = this.record(runId);
		const log = safeTail(join(rec.caseDir, "log.solver"), 64_000).split("\n");
		const residuals: Record<string, number> = {};
		const meta = readMeta(rec.caseDir);
		for (const r of meta.monitors.residuals) {
			for (const [field, v] of Object.entries(latestResiduals(readDat(rec.caseDir, r.region, r.name)))) residuals[`${r.region}/${field}`] = v;
		}
		// Speed measured on this run: solver clock between the first reading and now.
		const time = meta.spec.physics.time;
		const clocks = time.kind === "steady" ? solverClocks(log.join("\n")) : [];
		const clock = clocks.at(-1);
		// The first reading this status saw; without one (nobody polled during the run), the earliest in the log tail.
		if (clock && !rec.clock0) rec.clock0 = clocks.find((c) => c.iteration >= 3 && c.iteration < clock.iteration) ?? (clock.iteration >= 3 ? clock : undefined);
		let speed: Pick<RunStatus, "secondsPerIteration" | "elapsedMinutes" | "remainingMinutes"> = {};
		if (clock && rec.clock0 && clock.iteration > rec.clock0.iteration) {
			const perIt = (clock.seconds - rec.clock0.seconds) / (clock.iteration - rec.clock0.iteration);
			const [lo, hi] = typicalIterations(meta.plan.regions.some((r) => r.kind === "fluid"));
			const left = (n: number) => Number(((Math.max(0, n - clock.iteration) * perIt) / 60).toPrecision(2));
			speed = {
				secondsPerIteration: Number(perIt.toPrecision(3)),
				elapsedMinutes: Number((clock.seconds / 60).toPrecision(3)),
				remainingMinutes: rec.state === "running" ? [left(lo), left(hi)] : undefined,
			};
		}
		return {
			runId,
			state: rec.state,
			iteration: rec.iterations,
			...(time.kind === "transient" && { transient: { timeS: rec.timeS ?? 0, endTimeS: time.endTimeS } }),
			residuals,
			cores: rec.cores,
			...speed,
			logTail: [...(rec.message ? [rec.message] : []), ...log.slice(-15)],
		};
	}

	async stopRun(runId: string): Promise<void> {
		const rec = this.record(runId);
		if (!rec.child) return;
		rec.state = "stopped";
		requestStop(rec.caseDir);
		const child = rec.child;
		setTimeout(() => child.exitCode === null && child.kill("SIGTERM"), 30_000).unref();
	}

	/** Resolves when the run has finished (and, for parallel runs, its results are gathered). */
	async waitForRun(runId: string): Promise<RunStatus> {
		const rec = this.record(runId);
		if (rec.done) await rec.done;
		return this.runStatus(runId);
	}

	async verify(runId: string): Promise<VerificationCheck[]> {
		const rec = this.record(runId);
		const checks = this.verificationChecks(runId);
		if (rec.state === "converged" && getAccelerationSettings(this.opts.projectDir).archiveOnVerify) {
			try {
				const summary = await archiveNumericalSnapshot(this.opts.projectDir, rec.caseDir, runId, checks);
				writeJsonAtomic(join(rec.caseDir, ".thermal", "numerical-snapshot.json"), { id: summary.id, eligibleForTraining: summary.eligibleForTraining });
			} catch (error) { checks.push({ name: "Numerical archive", status: "warning", detail: `Solver verification is unchanged; snapshot was not stored: ${error instanceof Error ? error.message : String(error)}` }); }
		}
		return checks;
	}

	async readVerificationChecks(runId: string): Promise<VerificationCheck[]> { return this.verificationChecks(runId); }

	private verificationChecks(runId: string): VerificationCheck[] {
		const rec = this.record(runId);
		const mesh = readJson<MeshReport>(rec.caseDir, "mesh.json");
		return verify(rec.caseDir, readMeta(rec.caseDir), {
			converged: rec.state === "converged",
			flowStalled: rec.flowStalled,
			settledWithinK: rec.settledWithinK,
			flowResidual: rec.flowResidual,
			iterations: rec.iterations,
			maxResidual: rec.maxResidual,
			meshOk: mesh?.checkMeshPassed ?? false,
			meshProblems: mesh?.problems ?? ["No mesh report."],
		});
	}

	prepareInitialization(caseDir: string, plan?: InitializationPlan, signal?: AbortSignal) { return initializeNumericalFields(this.opts.projectDir, caseDir, plan, signal); }
	captureSnapshot(runId: string, options: CaptureSnapshotOptions = {}, signal?: AbortSignal) { return archiveNumericalSnapshot(this.opts.projectDir, this.record(runId).caseDir, runId, this.verificationChecks(runId), options, signal); }
	listSnapshots() { return listNumericalSnapshots(this.opts.projectDir); }
	exportTrainingDataset(options: TrainingExportOptions) { return exportNumericalDataset(this.opts.projectDir, options); }

	async metrics(runId: string, wanted: string[]): Promise<MetricValue[]> {
		const rec = this.record(runId);
		return metrics(rec.caseDir, readMeta(rec.caseDir), wanted);
	}

	async sensors(runId: string): Promise<ProbeReading[]> {
		const rec = this.record(runId);
		const meta = readMeta(rec.caseDir);
		return runSensors(rec.caseDir, meta.spec.outputs.probes ?? [], meta.plan.regions);
	}

	/**
	 * Samples T at the points from the run's last time folder with postProcess (one call per region,
	 * cell-point interpolation as during the run) and keeps the readings with the run.
	 */
	async readSensors(runId: string, probes: Probe[]): Promise<ProbeReading[]> {
		const rec = this.record(runId);
		if (rec.state === "running" || rec.state === "queued" || rec.state === "meshing") throw new Error("The run has not finished; read sensors once it has.");
		if (!probes.length) return [];
		const meta = readMeta(rec.caseDir);
		const pointsM = probes.map((p) => p.pointMm.map((x) => x * 1e-3));
		// One dictionary per region: postProcess -region loads only that region's mesh. fixedLocations
		// true (the mesh does not move) is what lets ESI's probes interpolate; with false they take the
		// containing cell's value.
		for (const r of meta.plan.regions) {
			const name = `sensors_${r.name}`;
			rmSync(join(rec.caseDir, "postProcessing", name), { recursive: true, force: true });
			const fn: FoamDict = { type: "probes", libs: ["sampling"], region: r.name, fields: ["T"], probeLocations: pointsM, fixedLocations: "true", interpolationScheme: "cellPoint" };
			writeFileSync(join(rec.caseDir, "system", `sensorProbes.${r.name}`), dictionary("system", `sensorProbes.${r.name}`, { functions: { [name]: fn } }));
			const run = await this.opts.runtime.run(`postProcess -region ${r.name} -dict system/sensorProbes.${r.name} -fields '(T)' -latestTime`, { cwd: rec.caseDir, logFile: join(rec.caseDir, `log.sensors.${r.name}`) });
			if (run.code !== 0) throw new Error(`postProcess could not sample region ${r.name}:\n${run.output.slice(-1200)}`);
		}
		const readings = readProbeOutput(rec.caseDir, probes, meta.plan.regions, "sensors", "after");
		saveSensors(rec.caseDir, readings);
		return readings;
	}

	async annotateCaseFile(caseDir: string, relativePath: string): Promise<string> {
		const file = resolve(caseDir, relativePath);
		if (!file.startsWith(resolve(caseDir) + sep)) throw new Error("Only files inside the case folder can be opened.");
		const notes = readJson<{ notes: Record<string, string[]> }>(caseDir, "case.json")?.notes ?? {};
		const rel = relative(caseDir, file);
		const key = rel.startsWith(`0${sep}`) ? rel.replace(/^0/, "0.orig") : rel;
		const lines = notes[key] ?? ["No notes for this file."];
		return `${lines.map((l) => `// ${l}`).join("\n")}\n\n${readFileSync(file, "utf8")}`;
	}

	/**
	 * Cells and temperatures (cell values, and interpolated to the points) of the given solid regions
	 * at the run's last iteration, for mapping onto another solver's mesh.
	 */
	async regionFields(runId: string, regions: string[]): Promise<Map<string, LegacyVtk>> {
		const rec = this.record(runId);
		const dir = "VTK-map";
		rmSync(join(rec.caseDir, dir), { recursive: true, force: true });
		const r = await this.opts.runtime.run(`foamToVTK -allRegions -latestTime -legacy -ascii -fields '(T)' -no-boundary -name ${dir}`, {
			cwd: rec.caseDir,
			logFile: join(rec.caseDir, "log.foamToVTK-map"),
		});
		if (r.code !== 0) throw new Error(`foamToVTK failed:\n${r.output.slice(-1500)}`);
		const out = new Map<string, LegacyVtk>();
		for (const region of regions) {
			const regionDir = join(rec.caseDir, dir, region);
			const file = existsSync(regionDir) ? readdirSync(regionDir).find((f) => f.endsWith(".vtk")) : undefined;
			if (!file) throw new Error(`foamToVTK wrote nothing for region '${region}'.`);
			out.set(region, parseLegacyVtk(readFileSync(join(regionDir, file), "utf8")));
		}
		return out;
	}

	/** Heat into each wall and interface patch of a region at the last recorded iteration, W (negative: out of the region). */
	heatFlows(runId: string, region: string): Record<string, number> {
		return latestHeatFlows(readDat(this.record(runId).caseDir, region, `heatFlux_${region}`));
	}

	/** The case a run belongs to. */
	caseDirOf(runId: string): string {
		return this.record(runId).caseDir;
	}

	private record(runId: string): RunRecord {
		const rec = this.runs.get(runId);
		if (rec) return rec;
		const caseDir = join(this.opts.projectDir, "cases", runId.split("@")[0]);
		const saved = readJson<RunRecord>(caseDir, "run.json");
		if (saved?.runId === runId) {
			// The folder may have moved since (another computer, an imported case): trust where it is now.
			const rec = { ...saved, caseDir };
			this.runs.set(runId, rec);
			return rec;
		}
		throw new Error(`Unknown run '${runId}'.`);
	}
}

// ---------------------------------------------------------------- helpers

const round3 = (v: number) => Number(v.toPrecision(3));

const bodyIndices = (bodies: CadBody[]) => bodies.flatMap((b) => b.indices.map((index) => ({ index })));

/** A '*' pattern that matches exactly these names among all of them, if a simple one exists. */
function patternFor(names: string[], all: string[]): string | undefined {
	if (names.length < 2) return undefined;
	let prefix = names[0];
	for (const n of names) while (!n.startsWith(prefix)) prefix = prefix.slice(0, -1);
	if (!prefix) return undefined;
	const pattern = `${prefix}*`;
	const set = new Set(names);
	return all.every((n) => set.has(n) === n.startsWith(prefix)) ? pattern : undefined;
}

/** decomposeParDict for the whole case and each region (decomposePar -allRegions reads both). */
function writeDecomposeDicts(caseDir: string, regions: string[], cores: number): void {
	const dict = (location: string) => dictionary(location, "decomposeParDict", { numberOfSubdomains: cores, method: "scotch" });
	writeFileSync(join(caseDir, "system", "decomposeParDict"), dict("system"));
	for (const r of regions) {
		mkdirSync(join(caseDir, "system", r), { recursive: true });
		writeFileSync(join(caseDir, "system", r, "decomposeParDict"), dict(`system/${r}`));
	}
}

/** (iteration, cumulative seconds) pairs from a solver log: "Time = N" followed by "ExecutionTime = S s". */
function solverClocks(log: string): Array<{ iteration: number; seconds: number }> {
	const out: Array<{ iteration: number; seconds: number }> = [];
	let iteration: number | undefined;
	for (const line of log.split("\n")) {
		const t = /^Time = (\d+(?:\.\d+)?)\s*$/.exec(line);
		if (t) iteration = Number(t[1]);
		const e = /ExecutionTime = ([\d.eE+-]+) s/.exec(line);
		if (e && iteration !== undefined) out.push({ iteration, seconds: Number(e[1]) });
	}
	return out;
}

/**
 * The benchmark case for calibrate(): a 20 × 10 × 2 mm aluminium plate on the floor of a
 * 40 × 10 × 6 mm water channel, heated from below; a box grid built without any CAD file.
 */
function benchmarkCase(): { spec: SimulationSpec; plan: MeshPlan } {
	const spec: SimulationSpec = {
		schemaVersion: "0.1",
		title: "speed benchmark",
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: "benchmark.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "PLATE", role: "solid", material: "aluminium" }] },
		fluidDomain: { kind: "enclosure", material: "water", paddingMm: { xMin: 10, xMax: 10, yMin: 0, yMax: 0, zMin: 0, zMax: 4 } },
		materials: {
			aluminium: { kind: "solid", name: "aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 200 }, source: { kind: "library", libraryId: "aluminium" } },
			water: { kind: "fluid", name: "water", preset: "water" },
		},
		heatSources: [],
		boundaries: [
			{ id: "inlet", where: { kind: "domainFace", face: "xMin" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "velocity", mPerS: 0.05 } } },
			{ id: "outlet", where: { kind: "domainFace", face: "xMax" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 1e4 } },
		],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "rectilinear", resolution: "medium", maxCells: 1_000_000, boundaryLayers: false, cellSizeMm: 0.35 },
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [],
	};
	const mm = (v: number) => v / 1000;
	const grid: GridResult = { x: [0, 10, 30, 40].map(mm), y: [0, 10].map(mm), z: [0, 2, 6].map(mm), owner: [] };
	for (let k = 0; k < 2; k++) for (let i = 0; i < 3; i++) grid.owner.push(k === 0 && i === 1 ? 0 : -1);
	const body: CadBody = {
		id: "plate", indices: [0], role: "solid", material: "aluminium",
		cad: { cadName: "PLATE", volumeMm3: 400, minMm: [10, 0, 0], maxMm: [30, 10, 2], thinnestMm: 2, boxShaped: true },
	};
	const plan = rectilinearPlan(spec, [body], grid, { box: { min: [0, 0, 0], max: [mm(40), mm(10), mm(6)] }, region: "water" });
	return { spec, plan };
}

function meshFailure(caseDir: string, what: string, output: string, failedPhase?: string): MeshReport {
	const report: MeshReport = { cells: 0, regions: [], checkMeshPassed: false, problems: [what, ...fatalLines(output)], ...(failedPhase && { failedPhase }) };
	writeJson(caseDir, "mesh.json", report);
	return report;
}

/** The case's abort function object sees this file at the next iteration, writes results and exits. */
function requestStop(caseDir: string): void {
	writeFileSync(join(caseDir, "STOP"), "");
}

function writeJson(caseDir: string, name: string, value: unknown): void {
	mkdirSync(join(caseDir, ".thermal"), { recursive: true });
	writeFileSync(join(caseDir, ".thermal", name), JSON.stringify(value, null, 2));
}

function readJson<T>(caseDir: string, name: string): T | undefined {
	const file = join(caseDir, ".thermal", name);
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
}

/**
 * How far the monitored temperatures moved over the last `window` iterations (the largest change),
 * and the bound a settled run stays within: 0.2 % of the spread of the monitored temperatures, at
 * least 1 mK. Undefined until every monitor has that much history.
 */
export function temperatureWander(caseDir: string, meta: CaseMeta, window: number): { wander: number; bound: number } | undefined {
	const changes: number[] = [];
	const latest: number[] = [];
	for (const m of meta.monitors.patchAverage.filter((x) => x.field === "T")) {
		const s = series(readDat(caseDir, m.region, m.name));
		const last = s.at(-1);
		const prev = [...s].reverse().find(([it]) => it <= (last?.[0] ?? 0) - window);
		if (!last || !prev) return undefined;
		changes.push(Math.abs(last[1] - prev[1]));
		latest.push(last[1]);
	}
	if (changes.length === 0) return undefined;
	const span = Math.max(...latest) - Math.min(...latest);
	return { wander: Math.max(...changes), bound: Math.max(1e-3, 0.002 * span) };
}

/** Largest non-orthogonality per region from `checkMesh -allRegions` output (regions in its order). */
export function nonOrthogonalityByRegion(output: string): Map<string, number> {
	const names = output.match(/Using all regions: \(([^)]*)\)/)?.[1].trim().split(/\s+/) ?? [];
	const values = [...output.matchAll(/Mesh non-orthogonality Max: ([\d.eE+-]+)/g)].map((m) => Number(m[1]));
	return new Map(names.length === values.length ? names.map((n, i) => [n, values[i]]) : []);
}

/**
 * Tetrahedral regions with faces above 60° non-orthogonality: the full explicit correction
 * (Gauss linear corrected) can then go non-monotone, so a solid's temperature undershoots every
 * boundary value and grows without bound (a closed-channel plate, 68°, diverged in 12 iterations
 * with the flow frozen). Those regions get the standard limited correction (0.5) instead; the
 * note says so. Other regions keep the full correction.
 */
export function limitNonOrthogonalCorrection(caseDir: string, checkMeshOutput: string, limitDeg = 60): string[] {
	const notes: string[] = [];
	for (const [region, max] of nonOrthogonalityByRegion(checkMeshOutput)) {
		if (!(max > limitDeg)) continue;
		const file = join(caseDir, "system", region, "fvSchemes");
		if (!existsSync(file)) continue;
		const text = readFileSync(file, "utf8");
		const next = text.replace(/(laplacianSchemes\s*\{\s*default\s+)Gauss linear corrected;/, "$1Gauss linear limited corrected 0.5;").replace(/(snGradSchemes\s*\{\s*default\s+)corrected;/, "$1limited corrected 0.5;");
		if (next === text) continue;
		writeFileSync(file, next);
		notes.push(`Region '${region}' has faces up to ${max.toFixed(1)}° non-orthogonal: its diffusion terms use the limited correction (0.5), which stays bounded on such cells; the full correction can make temperatures overshoot there.`);
	}
	return notes;
}

/**
 * Each face group's meshed area against the area recorded when it was picked: within 1 % the
 * faces are the same; less means some were not found (moved or changed by a repair), so the
 * mesh is refused rather than heating the wrong area.
 */
export function checkFaceGroupAreas(groups: Array<{ boundary: string; group: string; evidence: FaceGroupEvidence }>, areas: Record<string, number>, covered: Record<string, number> = {}): string[] {
	const notes: string[] = [];
	for (const g of groups) {
		const meshed = areas[g.boundary] ?? 0;
		const touching = covered[g.boundary] ?? 0;
		const recorded = g.evidence.areaMm2;
		const dev = recorded > 0 ? (meshed + touching - recorded) / recorded : 1;
		if (meshed <= 0 && touching <= 0) throw new UnsupportedError(`Face group '${g.group}' (boundary '${g.boundary}') was not found on the model: its faces moved or changed since they were picked${g.evidence.file ? ` on ${g.evidence.file}` : ""}. Pick them again.`);
		if (meshed <= 0) throw new UnsupportedError(`Face group '${g.group}' (boundary '${g.boundary}') lies entirely against other parts, so it is no outer surface and the condition cannot act on it.`);
		if (Math.abs(dev) > 0.01) throw new UnsupportedError(`Face group '${g.group}' (boundary '${g.boundary}') was found with ${(meshed + touching).toPrecision(4)} mm², but ${recorded.toPrecision(4)} mm² were picked (${(100 * dev).toFixed(1)} %): part of it changed or was matched twice. Pick the faces again.`);
		notes.push(`Face group '${g.group}' on boundary '${g.boundary}': ${g.evidence.faces.length} face(s), ${meshed.toPrecision(5)} mm² of outer surface${touching > 0 ? `; ${touching.toPrecision(4)} mm² of it touches another part and is an interface there, without this condition` : ""} (${recorded.toPrecision(5)} mm² picked).`);
	}
	return notes;
}

function readMeta(caseDir: string): CaseMeta {
	const meta = readJson<CaseMeta>(caseDir, "case.json");
	if (!meta) throw new Error(`No generated case in ${caseDir}. Call generate_case first.`);
	return meta;
}

/** The last `bytes` of a file (solver logs of long runs reach hundreds of MB). */
function safeTail(file: string, bytes: number): string {
	if (!existsSync(file)) return "";
	const size = statSync(file).size;
	const start = Math.max(0, size - bytes);
	const buf = Buffer.alloc(size - start);
	const fd = openSync(file, "r");
	try {
		readSync(fd, buf, 0, buf.length, start);
	} finally {
		closeSync(fd);
	}
	const text = buf.toString("utf8");
	return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
}

/** The lines of an OpenFOAM fatal error that explain it. */
function fatalLines(output: string): string[] {
	const lines = output.split("\n");
	const i = lines.findIndex((l) => l.includes("FOAM FATAL"));
	return i < 0 ? [] : lines.slice(i, i + 6).map((l) => l.trim()).filter(Boolean);
}

/** Bytes reported by Ollama only. An unreachable/malformed response leaves occupancy unknown. */
async function ollamaLoadedBytes(): Promise<number | undefined> {
	try {
		const res = await fetch("http://127.0.0.1:11434/api/ps", { signal: AbortSignal.timeout(500) });
		if (!res.ok) return undefined;
		const body = (await res.json()) as { models?: Array<{ size?: number }> };
		if (!Array.isArray(body.models) || body.models.some(m => typeof m?.size !== "number" || !Number.isFinite(m.size) || m.size < 0)) return undefined;
		return body.models.reduce((s, m) => s + m.size!, 0);
	} catch {
		return undefined;
	}
}

