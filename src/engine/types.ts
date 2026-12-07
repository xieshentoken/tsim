import type { ThermalDomainPreview, ThermalDomainPreviewOptions } from "./cad/thermal-domain-preview.ts";
import type { ModelReviewStep } from "../app/shared/model-operation-review.ts";
import type { MeshResolutionEvidence } from "./foam/mesh-resolution.ts";
import type { CadGap, FeatureLimits, FeatureList, GapClosure, Lineage, StlInspection, StlUnit } from "./cad/simplify.ts";
import type { GeometryValidityIssue, OverlapCheck } from "./cad/inspection-result.ts";
import type { StrictMeshQuality } from "./foam/mesh-quality.ts";
/**
 * The deterministic simulation engine. Everything here is plain code with
 * tests; no LLM is involved. Agent tools are thin adapters over this interface.
 *
 * Runs in Electron's main process (or a utilityProcess) and drives OpenFOAM
 * through a RuntimeAdapter: native OpenFOAM.app by default, Docker as fallback.
 */
import type { WorkerRunOptions } from "./cad/worker.ts";
import type { GeometryProbeJob, GeometryProbeResult } from "./cad/diagnostics.ts";
import type { ConformalMeshPreparation, MeshPreparationOptions } from "./cad/mesh-preparation.ts";
import type { CadGeometry } from "../spec/schema.ts";
import type { CadValidityEvidence, ProjectGeometryEvidence, ProjectSplitPreview } from "./cad/project-diagnostics.ts";
import type { ApplyGeometrySplit, GeometrySplitApplied, SplitGeometryJob } from "./cad/revisions.ts";
import type { OverlapRepairCandidate, OverlapRepairJob } from "./cad/overlap-repair.ts";
import type { CadValidityJob } from "./cad/cad-validity.ts";
import type { ExteriorProtectionJob, ExteriorProtectionMeasurement } from "./cad/exterior-protection.ts";
import type { LocalOverlapEvidence, LocalOverlapJob } from "./cad/local-overlap.ts";
import type { LocalBoundaryEvidence, LocalBoundaryJob } from "./cad/local-boundary.ts";
import type { FeatureEnvelopeEvidence, FeatureEnvelopeJob, SurfacePatchEvidence, SurfacePatchJob } from "./cad/feature-envelope.ts";
import type { ReconstructionCandidate, ReconstructionJob } from "./cad/reconstruction.ts";
import type { PcurveRepairCandidate, PcurveRepairJob } from "./cad/pcurve-repair.ts";
import type { ProtectedHealingJob, ProtectedHealingCandidate } from "./cad/protected-healing.ts";
import type { StandaloneShellInspectJob, StandaloneShellSewJob, StandaloneShellInspection, StandaloneShellSewCandidate } from "./cad/standalone-shell-sewing.ts";
import type { SurfaceBundle } from "./surfaces.ts";
import type { Probe, SimulationSpec } from "../spec/schema.ts";
import type { ProbeReading } from "./probes.ts";
import type { FaceGroupStore, FacesResult } from "./cad/face-groups.ts";
import type { ExtrudedModel, Timing } from "./estimate.ts";
import type { MachineProfile } from "./machine.ts";
import type { QuickContext, QuickResult } from "./quick.ts";
import type { SurfacePowerEvidence } from "./surface-power.ts";
import type { ResourceAssessment } from "./resource-assessment.ts";
import type { MeshCheckEvidence } from "./foam/mesh-check-evidence.ts";
import type { GmshLocalRefinement } from "./cad/gmsh-failure.ts";
import type { CaptureSnapshotOptions, InitializationPlan, InitializationReceipt, SnapshotSummary, TrainingExportOptions } from "./acceleration/contracts.ts";
export type { ResourceAssessment, EffectiveMemoryBudget, StageResourceEstimate, ResourceFinding, ResourceRecommendation } from "./resource-assessment.ts";

export type { MachineProfile, Timing };

/** Resource-only checks may read cached evidence, but must never run a speed benchmark. */
export interface EstimateOptions extends WorkerRunOptions {
	diagnosticOnly?: boolean;
	/** Refresh live resource evidence without launching a solver speed benchmark. */
	skipCalibration?: boolean;
}

export interface GeometryReport {
	geometryIssues?: GeometryValidityIssue[];
	overlapCheck?: OverlapCheck;
	format: "step";
	/** Length unit declared in the file; sizes below are converted to mm. */
	lengthUnit: string;
	bodies: Array<{
		cadName: string;
		volumeMm3: number;
		minMm: [number, number, number];
		maxMm: [number, number, number];
		thinnestMm: number;
		/** Only flat, axis-aligned faces: gets an exact hexahedral mesh. */
		boxShaped: boolean;
	}>;
	/** Identical bodies grouped, e.g. 1192 pins; listed instead of `bodies` for large assemblies. */
	families: Array<{ count: number; names: string; pattern?: string; sizeMm: [number, number, number]; volumeMm3: number; boxShaped: boolean }>;
	/** Bodies in the file; for large assemblies only the first few (see `families`). */
	bodyCount: number;
	overlaps: Array<{ a: string; b: string; aIndex?: number; bIndex?: number; volumeMm3: number }>;
	mesher: "rectilinear" | "gmsh";
	notes: string[];
}

export interface ResourceEstimate {
	/** Scope, uncertainty, effective memory budget and actionable findings. Legacy producers may omit it. */
	resourceAssessment?: ResourceAssessment;
	cells: number;
	/** Cells in the solid parts (the stress mesh of CAD parts in a coupled run). */
	solidCells?: number;
	memoryGB: number;
	/** Solver runtime range using measured or typical speed; excludes unestimated preparation and processing. */
	runtimeMinutes: [low: number, high: number];
	transient?: { minimumSteps: number; maxStepS: number; courantLimited: boolean };
	/** Solver processes the run will use. */
	cores: number;
	/** Where the speed numbers come from (measured or typical). */
	timingSource: string;
	fitsBudget: boolean;
	/** e.g. a local LLM holding 18 GB that should be unloaded before the solve. */
	conflicts: string[];
	/** Flow regime and other things the user should know. */
	notes: string[];
}

export type MeshScheme = "extruded" | "extrudedHex" | "gmsh" | "rectilinear";

export interface MeshOption {
	resourceAssessment?: ResourceAssessment;
	id: string;
	scheme: MeshScheme;
	level: "coarse" | "medium" | "fine";
	label: string;
	/** What the resolution means physically, e.g. "4 cells across the narrowest gap (0.99 mm)". */
	detail: string;
	cellSizeMm?: number;
	layers?: number;
	cells: number;
	fluidCells: number;
	memoryGB: number;
	runtimeMinutes: [number, number];
	cores: number;
	/** Can be built for this geometry at all. */
	available: boolean;
	/** Fits this computer's memory. */
	fits: boolean;
	/** Why it is unavailable, or why it does not fit. */
	reason?: string;
	recommended?: boolean;
}

export interface MeshOptionsReport {
	resourceAssessment?: ResourceAssessment;
	machine: MachineProfile;
	timing: Timing;
	memoryBudgetGB: number;
	options: MeshOption[];
	notes: string[];
	/** For estimating a custom extruded mesh as the user types. */
	extruded?: ExtrudedModel & { minGapMm?: number; fluidFraction: number };
}

export type MeshDecision =
	| { optionId: string }
	| { custom: { scheme: "extruded" | "extrudedHex" | "gmsh"; cellSizeMm: number; layers?: number } }
	| { cancelled: true; feedback?: string; /** Stop the assistant and return control to the user without another model request. */ returnToSetup?: true };

export interface MeshInterfaceEvidence {
	regions: [string, string];
	faces: number;
}

export interface CoverPortMeshEvidence {
	region: string;
	patch: string;
	/** Actual area of the OpenFOAM patch. */
	areaM2: number;
	/** Absent from older, measurement-only receipts. */
	comparison?: {
		nominalAreaM2: number;
		openAreaM2: number;
		differenceM2: number;
		rimOutsideM2: number;
		rimUnassignedM2: number;
		toleranceM2: number;
		passed: boolean;
	};
}

export interface MeshReport {
	materialOwnership?: import("./cad/native-material-ownership.ts").NativeMaterialOwnership;
	materialMeshAcceptance?: import("./cad/material-mesh-acceptance.ts").MaterialMeshAcceptance;
	resolutionEvidence?: MeshResolutionEvidence;
	failedPhase?: string;
	checks?: MeshCheckEvidence;
	/** Actual per-region results from the requested extended OpenFOAM checks. */
	quality?: StrictMeshQuality;
	/** Shared faces verified against the original unsplit OpenFOAM mesh. */
	conformalInterfaces?: MeshInterfaceEvidence[];
	coverPorts?: CoverPortMeshEvidence[];
	/** Resolved selected area and applied total power, available before the solve. */
	surfacePowerEvidence?: SurfacePowerEvidence[];
	cells: number;
	regions: Array<{ name: string; kind: "solid" | "fluid"; cells: number }>;
	checkMeshPassed: boolean;
	problems: string[];
	/** Settings the app adapted to the mesh it got (e.g. limited non-orthogonal correction), in words. */
	notes?: string[];
}

export type RunState = "queued" | "meshing" | "running" | "converged" | "stopped" | "diverged" | "failed";

export interface RunStatus {
	runId: string;
	state: RunState;
	iteration: number;
	transient?: { timeS: number; endTimeS: number };
	/** Latest initial residual per field and region, e.g. { "fluid/h": 2e-5 }. */
	residuals: Record<string, number>;
	/** Heat in vs. heat out, %. Should approach 0 at convergence. */
	energyImbalancePercent?: number;
	/** Solver processes. */
	cores?: number;
	/** Measured on this run. */
	secondsPerIteration?: number;
	elapsedMinutes?: number;
	/** Remaining time if the run needs a typical number of iterations (low, high). */
	remainingMinutes?: [number, number];
	logTail: string[];
}

export interface VerificationCheck {
	name: string;
	/**
	 * notApplicable: no rule exists for this setup, e.g. no textbook case matches.
	 * warning: the result is usable, with a stated limitation (e.g. a slightly unsteady flow).
	 */
	status: "pass" | "warning" | "fail" | "notApplicable";
	detail: string;
}

export interface MetricValue {
	metric: string;
	value: number;
	unit: string;
	where?: string;
}

export interface ViewRequest {
	runId: string;
	field: "T" | "U" | "p" | "wallHeatFlux" | "displacement" | "vonMises";
	display: "surface" | "slice" | "streamlines";
	region?: string;
	slice?: { normal: [number, number, number]; originMm: [number, number, number] };
	markHotspot?: boolean;
}

export interface CaseGenerationOptions extends WorkerRunOptions {
	/** Explicit confirmed steady CHT policy, applied before initialization and input sealing. */
	numericalProfile?: import("./steady-cht-profile.ts").SteadyChtNumericalProfile;
	/** Project-local grid with a plan from the task's own earlier native attempt. */
	receivedMesh?: { file: string; sha256: string; plan: import("./templates/blockmesh.ts").MeshPlan };
	/** An app-issued key gives this generation a fresh directory and preserves earlier runs. */
	caseKey?: string;
	/** A private project directory for a reviewed BlockMesh recipe, before any meshing. */
	cloudMeshStaging?: string;
	/** A confirmed preparation may build a mesh before the user authorizes any solver process. */
	skipCalibration?: boolean;
	/** Prepare tetrahedra for the extended mesh checks. Call mesh with strictMesh as well. */
	strictMesh?: boolean;
	/** A native approval authorizes one STEP-bound local refinement. */
	localRefinement?: GmshLocalRefinement;
}

export interface SimulationEngine {
	/** CAD partition display only; never generates a volume mesh or runs a solver. */
	previewThermalDomains?(spec: SimulationSpec, opts?: ThermalDomainPreviewOptions): Promise<ThermalDomainPreview>;
	/** Acceleration preparation is allowed only before inputs are sealed; it never starts a solver. */
	prepareInitialization?(caseDir: string, plan?: InitializationPlan, signal?: AbortSignal): Promise<InitializationReceipt>;
	captureSnapshot?(runId: string, options?: CaptureSnapshotOptions, signal?: AbortSignal): Promise<SnapshotSummary>;
	listSnapshots?(): Promise<SnapshotSummary[]>;
	exportTrainingDataset?(options: TrainingExportOptions): Promise<{ manifestPath: string; datasetHash: string; samples: number; train: number; validation: number }>;
	/** Build and verify a project-local CAD mesh snapshot without approving a simulation. */
	prepareConformalMesh?(spec: SimulationSpec & { geometry: CadGeometry }, opts?: MeshPreparationOptions): Promise<ConformalMeshPreparation>;
	/** Bounded project-local diagnostics. Optional for engines without CAD support. */
	probeGeometry?(job: GeometryProbeJob, opts?: WorkerRunOptions): Promise<ProjectGeometryEvidence>;
	measureFeatureEnvelope?(job: FeatureEnvelopeJob, opts?: WorkerRunOptions): Promise<FeatureEnvelopeEvidence>;
	previewSurfacePatch?(job: SurfacePatchJob, opts?: WorkerRunOptions): Promise<SurfacePatchEvidence>;
	previewGeometrySplit?(job: SplitGeometryJob, opts?: WorkerRunOptions): Promise<ProjectSplitPreview>;
	applyGeometrySplit?(job: ApplyGeometrySplit, opts?: WorkerRunOptions): Promise<GeometrySplitApplied>;
	createOverlapRepairCandidate?(job: OverlapRepairJob, opts?: WorkerRunOptions): Promise<OverlapRepairCandidate>;
	diagnoseCadValidity?(job: CadValidityJob, opts?: WorkerRunOptions): Promise<CadValidityEvidence>;
	measureExteriorProtection?(job: ExteriorProtectionJob, opts?: WorkerRunOptions): Promise<ExteriorProtectionMeasurement>;
	measureLocalOverlap?(job: LocalOverlapJob, opts?: WorkerRunOptions): Promise<LocalOverlapEvidence>;
	measureLocalBoundary?(job: LocalBoundaryJob, opts?: WorkerRunOptions): Promise<LocalBoundaryEvidence>;
	createPcurveRepairCandidate?(job: PcurveRepairJob, opts?: WorkerRunOptions): Promise<PcurveRepairCandidate>;
	createProtectedHealingCandidate?(job: ProtectedHealingJob, opts?: WorkerRunOptions): Promise<ProtectedHealingCandidate>;
	inspectStandaloneShell?(job: StandaloneShellInspectJob, opts?: WorkerRunOptions): Promise<StandaloneShellInspection>;
	sewStandaloneShell?(job: StandaloneShellSewJob, opts?: WorkerRunOptions): Promise<StandaloneShellSewCandidate>;
	createReconstructionCandidate?(job: ReconstructionJob, opts?: WorkerRunOptions): Promise<ReconstructionCandidate>;
	inspectGeometry(file: string, opts?: WorkerRunOptions): Promise<GeometryReport>;
	/** Coarse surface of a STEP file in the project, for the model preview. */
	previewGeometry(file: string, opts?: WorkerRunOptions): Promise<SurfaceBundle>;
	/** Surface triangles of a case's mesh, for the mesh preview. */
	previewMesh(caseDir: string, opts?: WorkerRunOptions): Promise<SurfaceBundle>;
	estimateResources(spec: SimulationSpec, opts?: EstimateOptions): Promise<ResourceEstimate>;
	/** Hand estimate (1D network + correlations) in about a second, without a mesh; see quick.ts. */
	quickEstimate(spec: SimulationSpec): Promise<QuickResult>;
	/** What the hand estimate needs besides the spec (a cover plate's layer analysis), for many estimates in a row. */
	quickContext(spec: SimulationSpec): Promise<QuickContext>;
	/** Meshing schemes and resolutions for this geometry, with cells, memory and time on this computer. */
	meshOptions(spec: SimulationSpec, opts?: EstimateOptions): Promise<MeshOptionsReport>;
	/** Writes the ESI case from templates. Returns the case directory. */
	generateCase(spec: SimulationSpec, opts?: CaseGenerationOptions): Promise<{ caseDir: string; files: string[] }>;
	mesh(caseDir: string, signal?: AbortSignal, onProgress?: WorkerRunOptions["onProgress"], options?: { strictMesh?: boolean; diagnoseMesh?: boolean; verifyExistingBlockMesh?: boolean }): Promise<MeshReport>;
	/** Starts already-prepared fields; never reinitializes a confirmed Case. */
	startRun(caseDir: string, signal?: AbortSignal, options?: import("./run-convergence.ts").RunStartOptions): Promise<string>;
	runStatus(runId: string): Promise<RunStatus>;
	stopRun(runId: string): Promise<void>;
	verify(runId: string): Promise<VerificationCheck[]>;
	/** Inspect checks without archival, file writes, repair or execution. */
	readVerificationChecks?(runId: string): Promise<VerificationCheck[]>;
	metrics(runId: string, metrics: string[]): Promise<MetricValue[]>;
	/**
	 * Temperatures at sensor points of a finished run, without solving again; kept with the run (same
	 * name replaces) and included in its Sensors check, metrics and report from then on.
	 */
	readSensors?(runId: string, probes: Probe[]): Promise<ProbeReading[]>;
	/** Every B-rep face of a project STEP file with its triangles and the file's hash (face groups). */
	listFaces?(file: string, opts?: WorkerRunOptions, bodyIndices?: number[]): Promise<FacesResult & { fileSha256: string }>;
	boundCadFaces?(file: string, sha256: string, bodyIndices: number[], opts?: WorkerRunOptions): Promise<import("./cad/face-revision-binding.ts").BoundFaceInventory>;
	/** Heat into each wall and interface patch of a region, W (OpenFOAM runs). */
	heatFlows?(runId: string, region: string): Record<string, number>;
	/** Writes an RVE STEP into the project (rve.ts). */
	generateRve?(name: string, job: { sizeMm: number; radiusMm: number; volumeFraction: number; minGapMm?: number; seed?: number }, opts?: WorkerRunOptions): Promise<{ file: string; particles: number; volumeFraction: number; requested: number; complete: boolean; fillerOnFaces?: Record<string, boolean> }>;
	/** Round openings into a body's internal channels (internalChannels ports). */
	channelPorts?(g: CadGeometry, hostBody: string, opts?: WorkerRunOptions): Promise<Array<{ centerMm: [number, number, number]; normal: [number, number, number]; diameterMm: number; body: string }>>;
	/** The project's saved face groups (evidence). */
	faceGroups?(): FaceGroupStore;
	/** Model simplification (cad/simplify.ts): find, then write a candidate STEP with a lineage file. */
	findFeatures?(file: string, limits: FeatureLimits, opts?: WorkerRunOptions): Promise<FeatureList>;
	simplifyGeometry?(file: string, limits: FeatureLimits, featureIds: string[], opts?: WorkerRunOptions): Promise<{ candidate: string; lineage: Lineage }>;
	findGaps?(file: string, maxGapMm: number, opts?: WorkerRunOptions): Promise<{ gaps: CadGap[]; bodies: string[] }>;
	closeGaps?(file: string, maxGapMm: number, closures: GapClosure[], opts?: WorkerRunOptions): Promise<{ candidate: string; lineage: Lineage }>;
	inspectStl?(file: string, opts?: WorkerRunOptions): Promise<StlInspection & { fileSha256: string }>;
	importStl?(file: string, units: StlUnit, name: string, remeshMm: number | undefined, opts?: WorkerRunOptions): Promise<{ candidate: string; lineage: Lineage }>;
	geometryLineage?(file: string): Lineage[];
	/** Every sensor of a run: the spec's probes and those read after the run. */
	sensors?(runId: string): Promise<ProbeReading[]>;
	/** Plain-language notes for each setting in a case file, for guided mode. */
	annotateCaseFile(caseDir: string, relativePath: string): Promise<string>;
}

export type ReviewDecision = { confirmed: true } | { confirmed: false; feedback: string };

/** Things only the Electron UI can do; injected into the agent tools. */
export interface AppUi {
	/** Source-bound issue discovery and navigation; preparation only stages a native confirmation. */
	cadPreprocessing?(request: { action: "list"; identity?: string } | { action: "select" | "prepare"; identity: string; issueId: string }, signal?: AbortSignal): Promise<import("../app/shared/cad-preprocessing.ts").CadPreprocessingView>;
	/** Runs one native check for the same selected STEP and shares its evidence with the desktop review. */
	inspectSelectedModelGeometry?(file: string, signal?: AbortSignal): Promise<GeometryReport | undefined>;
	/** Read-only navigation. Never records a confirmation, inspects CAD or generates a mesh. */
	proposeInterfaceRepair?(proposal:import("../app/shared/interface-repair.ts").InterfaceProposal):Promise<{identity:string;step:ModelReviewStep}>;
	openWorkflowModelReview?(request: { step: ModelReviewStep; identity?: string; targetId?: string }): Promise<{
		identity: string; step: ModelReviewStep; targetId?: string; available: boolean; problems: string[];
	} | undefined>;
	/** Opens the managed setup panel and reports whether it can currently be confirmed. */
	openWorkflowSetupReview?(): Promise<{ available: boolean; problems: string[] } | undefined>;
	/** Shows the spec review card. Resolves when the user confirms or asks for changes. */
	reviewSpec(spec: SimulationSpec, summary: string): Promise<ReviewDecision>;
	reviewGeometry?(title: string, summary: string): Promise<ReviewDecision>;
	/** Opens an independently checked project STEP in the ordinary model viewer. */
	showGeometry?(projectRelativePath: string): Promise<void>;
	showView(view: ViewRequest): Promise<void>;
	/** Shows the mesh options with time and memory on this computer. Resolves with the user's choice. */
	chooseMesh(report: MeshOptionsReport, summary: string): Promise<MeshDecision>;
}
