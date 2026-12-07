/**
 * One engine for the agent tools, studies and the app: OpenFOAM for heat transfer with fluids,
 * CalculiX for solids with deformation and stress (see solver.ts). New cases are routed by their
 * spec; existing cases and runs by the solver recorded in their case.json.
 *
 * Coupled cases (warpage with a fluid, e.g. a lid stack in air) are an OpenFOAM case whose
 * case.json names a stress step: the run is the OpenFOAM run, and when it has settled the solid
 * temperatures are mapped onto CalculiX's mesh and the stress step runs in <case>/mechanics.
 * Both steps share the run id; status, checks and numbers combine them.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { CadGeometry, LidStack, Probe, SimulationSpec } from "../spec/schema.ts";
import type { ProbeReading } from "./probes.ts";
import type { ThermalSource } from "./calculix/analysis.ts";
import { CalculixEngine, isCalculixCase, type CalculixEstimateOptions } from "./calculix/engine.ts";
import { feMeshFromFoam } from "./calculix/femesh.ts";
import { mapTemperatures } from "./calculix/mapping.ts";
import { hexMeshFor } from "./calculix/mesh.ts";
import type { WorkerRunOptions } from "./cad/worker.ts";
import type { ThermalDomainPreviewOptions } from "./cad/thermal-domain-preview.ts";
import type { CadValidityJob } from "./cad/cad-validity.ts";
import type { ExteriorProtectionJob } from "./cad/exterior-protection.ts";
import type { LocalOverlapJob } from "./cad/local-overlap.ts";
import type { LocalBoundaryJob } from "./cad/local-boundary.ts";
import type { FeatureEnvelopeJob, SurfacePatchJob } from "./cad/feature-envelope.ts";
import type { GeometryProbeJob } from "./cad/diagnostics.ts";
import type { MeshPreparationOptions } from "./cad/mesh-preparation.ts";
import type { ApplyGeometrySplit, SplitGeometryJob } from "./cad/revisions.ts";
import type { OverlapRepairJob } from "./cad/overlap-repair.ts";
import type { ReconstructionJob } from "./cad/reconstruction.ts";
import type { PcurveRepairJob } from "./cad/pcurve-repair.ts";
import type { ProtectedHealingJob } from "./cad/protected-healing.ts";
import type { StandaloneShellInspectJob, StandaloneShellSewJob } from "./cad/standalone-shell-sewing.ts";
import type { SurfaceBundle } from "./surfaces.ts";
import type { LocalEngine } from "./local-engine.ts";
import { assessMeshOptions, assessResources } from "./resource-assessment.ts";
import { solverFor } from "./solver.ts";
import type { QuickContext, QuickResult } from "./quick.ts";
import { lidLayout } from "../spec/lidstack.ts";
import type { CaseGenerationOptions, EstimateOptions, GeometryReport, MeshOptionsReport, MeshReport, MetricValue, ResourceEstimate, RunState, RunStatus, SimulationEngine, VerificationCheck } from "./types.ts";
import type { CaptureSnapshotOptions, InitializationPlan, TrainingExportOptions } from "./acceleration/contracts.ts";

/**
 * Numbers the stress step gives (CalculiX, on the mapped temperatures); the rest come from OpenFOAM.
 * The TIM resistance stays with OpenFOAM: its interface faces give the 0.05 K drop across a thin TIM
 * exactly, while mapping onto a coarse stress mesh shifted it by up to 9 % (25 µm gap).
 */
const STRESS_METRICS = new Set(["junctionToCaseResistance", "bondLineThickness", "warpage", "vonMisesStress", "interfaceStress", "heatTransferCoefficient", "residualWarpage", "residualStress", "plasticStrain"]);
const MECHANICS_DIR = "mechanics";

interface CoupledRecord {
	runId: string;
	caseDir: string;
	stage: "heat" | "mapping" | "stress" | "done";
	state: RunState;
	stressRunId?: string;
	message?: string;
	done?: Promise<void>;
}

const readJson = <T>(file: string): T | undefined => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined);

/** True when a case folder holds a coupled (OpenFOAM, then CalculiX) case. */
export const isCoupledCase = (caseDir: string) => !!readJson<{ coupled?: unknown }>(join(caseDir, ".thermal", "case.json"))?.coupled;

export class Engines implements SimulationEngine {
	readonly openfoam: LocalEngine;
	readonly calculix: CalculixEngine;
	private readonly projectDir: string;
	private readonly coupled = new Map<string, CoupledRecord>();
	hasActiveRuns(): boolean { return this.openfoam.hasActiveRuns() || this.calculix.hasActiveRuns() || [...this.coupled.values()].some(r => r.stage !== "done"); }

	constructor(projectDir: string, openfoam: LocalEngine, calculix: CalculixEngine) {
		this.projectDir = projectDir;
		this.openfoam = openfoam;
		this.calculix = calculix;
	}

	private bySpec(spec: SimulationSpec) {
		return solverFor(spec) === "calculix" ? this.calculix : this.openfoam;
	}

	private caseOfRun(runId: string) {
		return join(this.projectDir, "cases", runId.split("@")[0]);
	}

	isCalculixRun(runId: string): boolean {
		return isCalculixCase(this.caseOfRun(runId));
	}

	isCoupledRun(runId: string): boolean {
		return isCoupledCase(this.caseOfRun(runId));
	}

	/** The run whose results carry deformation and stress: itself, a coupled run's stress step, or none. */
	stressRunOf(runId: string): string | undefined {
		if (this.isCalculixRun(runId)) return runId;
		if (!this.isCoupledRun(runId)) return undefined;
		const rec = this.coupledRecord(runId);
		return rec.state === "converged" ? rec.stressRunId : undefined;
	}

	private byCase(caseDir: string) {
		return isCalculixCase(caseDir) ? this.calculix : this.openfoam;
	}

	private byRun(runId: string) {
		return this.isCalculixRun(runId) ? this.calculix : this.openfoam;
	}

	prepareInitialization(caseDir: string, plan?: InitializationPlan, signal?: AbortSignal) {
		if (isCalculixCase(caseDir)) return Promise.resolve({ schemaVersion: 1 as const, requested: plan ?? { kind: "fresh" as const }, applied: "fresh" as const, accepted: !plan || plan.kind === "fresh", reasons: ["OpenFOAM field initialisation does not apply to a CalculiX-only case."], createdAt: new Date().toISOString(), elapsedMs: 0, pdeCorrectionRequired: true, fluxPolicy: "regenerate-from-target-velocity-and-density" as const });
		return this.openfoam.prepareInitialization(caseDir, plan, signal);
	}
	captureSnapshot(runId: string, options?: CaptureSnapshotOptions, signal?: AbortSignal) {
		if (this.isCalculixRun(runId)) throw new Error("The numerical training archive currently accepts OpenFOAM heat/flow fields only.");
		return this.openfoam.captureSnapshot(runId, options, signal);
	}
	listSnapshots() { return this.openfoam.listSnapshots(); }
	exportTrainingDataset(options: TrainingExportOptions) { return this.openfoam.exportTrainingDataset(options); }

	probeGeometry(job: GeometryProbeJob, opts: WorkerRunOptions = {}) { return this.openfoam.probeGeometry(job, opts); }
	measureFeatureEnvelope(job: FeatureEnvelopeJob, opts: WorkerRunOptions = {}) { return this.openfoam.measureFeatureEnvelope(job, opts); }
	previewThermalDomains(spec: SimulationSpec, opts: ThermalDomainPreviewOptions = {}) { return this.openfoam.previewThermalDomains(spec, opts); }
	previewSurfacePatch(job: SurfacePatchJob, opts: WorkerRunOptions = {}) { return this.openfoam.previewSurfacePatch(job, opts); }
	diagnoseCadValidity(job: CadValidityJob, opts: WorkerRunOptions = {}) { return this.openfoam.diagnoseCadValidity(job, opts); }
	measureExteriorProtection(job: ExteriorProtectionJob, opts: WorkerRunOptions = {}) { return this.openfoam.measureExteriorProtection(job, opts); }
	measureLocalOverlap(job: LocalOverlapJob, opts: WorkerRunOptions = {}) { return this.openfoam.measureLocalOverlap(job, opts); }
	measureLocalBoundary(job: LocalBoundaryJob, opts: WorkerRunOptions = {}) { return this.openfoam.measureLocalBoundary(job, opts); }
	prepareConformalMesh(spec: SimulationSpec & { geometry: CadGeometry }, opts: MeshPreparationOptions = {}) { return this.openfoam.prepareConformalMesh(spec, opts); }
	inspectCadInventory(file: string, opts: WorkerRunOptions = {}) { return this.openfoam.inspectCadInventory(file, opts); }
	probeCadTopology(file: string, opts: WorkerRunOptions = {}) { return this.openfoam.probeCadTopology(file, opts); }
	previewGeometrySplit(job: SplitGeometryJob, opts: WorkerRunOptions = {}) { return this.openfoam.previewGeometrySplit(job, opts); }
	applyGeometrySplit(job: ApplyGeometrySplit, opts: WorkerRunOptions = {}) { return this.openfoam.applyGeometrySplit(job, opts); }
	createOverlapRepairCandidate(job: OverlapRepairJob, opts: WorkerRunOptions = {}) { return this.openfoam.createOverlapRepairCandidate(job, opts); }
	createPcurveRepairCandidate(job: PcurveRepairJob, opts: WorkerRunOptions = {}) { return this.openfoam.createPcurveRepairCandidate(job, opts); }
	createProtectedHealingCandidate(job: ProtectedHealingJob, opts: WorkerRunOptions = {}) { return this.openfoam.createProtectedHealingCandidate(job, opts); }
	inspectStandaloneShell(job: StandaloneShellInspectJob, opts: WorkerRunOptions = {}) { return this.openfoam.inspectStandaloneShell(job,opts); }
	sewStandaloneShell(job: StandaloneShellSewJob, opts: WorkerRunOptions = {}) { return this.openfoam.sewStandaloneShell(job,opts); }
	createReconstructionCandidate(job: ReconstructionJob, opts: WorkerRunOptions = {}) { return this.openfoam.createReconstructionCandidate(job, opts); }
	inspectGeometry(file: string, opts: WorkerRunOptions = {}): Promise<GeometryReport> {
		return this.openfoam.inspectGeometry(file, opts);
	}

	/** The stress step's size and cost: the box grid from the spec, or for CAD parts OpenFOAM's solid cells. */
	private async stressEstimate(spec: SimulationSpec, solidCells: number, opts: CalculixEstimateOptions = {}) {
		if (spec.geometry.kind === "cad") {
			const e = await this.calculix.estimateCad(solidCells, spec, opts);
			return { cells: e.elements, memoryGB: e.memory, runtimeMinutes: e.minutes, conflicts: [] as string[], fitsBudget: true };
		}
		return this.calculix.estimateResources(spec, opts);
	}

	/** The networks need no solver; cover plates need OpenFOAM's engine for the layer analysis. */
	quickEstimate(spec: SimulationSpec): Promise<QuickResult> {
		return this.openfoam.quickEstimate(spec);
	}

	quickContext(spec: SimulationSpec): Promise<QuickContext> {
		return this.openfoam.quickContext(spec);
	}

	async estimateResources(spec: SimulationSpec, opts: EstimateOptions = {}): Promise<ResourceEstimate> {
		opts.signal?.throwIfAborted();
		const solver = solverFor(spec);
		if (solver === "openfoam") return this.openfoam.estimateResources(spec, opts);
		if (solver === "calculix") {
			const estimate = await this.calculix.estimateResources(spec, { ...opts, timing: await this.openfoam.timing(opts) });
			const budget = await this.openfoam.memoryBudget(opts);
			opts.signal?.throwIfAborted();
			const resourceAssessment = assessResources({ ...estimate, budget, isCad: false, maxCells: spec.mesh.maxCells, solverLabel: "CalculiX" });
			return { ...estimate, fitsBudget: estimate.fitsBudget && resourceAssessment.solverFits === true, resourceAssessment, conflicts: [...new Set([...estimate.conflicts, ...resourceAssessment.findings.filter(f => f.level === "error").map(f => f.message)])] };
		}
		const heat = await this.openfoam.estimateResources(spec, opts);
		const stress = await this.stressEstimate(spec, heat.solidCells ?? heat.cells, { ...opts, timing: await this.openfoam.timing(opts) });
		const budget = heat.resourceAssessment?.budget ?? await this.openfoam.memoryBudget(opts);
		opts.signal?.throwIfAborted();
		const memoryGB = Math.max(heat.memoryGB, stress.memoryGB);
		const minutes = [heat.runtimeMinutes[0] + stress.runtimeMinutes[0], heat.runtimeMinutes[1] + stress.runtimeMinutes[1]].map((m) => Number(m.toPrecision(2))) as [number, number];
		const resourceAssessment = assessResources({ budget, isCad: spec.geometry.kind === "cad", memoryGB, runtimeMinutes: minutes, timingSource: heat.timingSource, cells: heat.cells, maxCells: spec.mesh.maxCells, solverLabel: "Sequential OpenFOAM heat transfer and CalculiX stress" });
		resourceAssessment.solverFits = resourceAssessment.solverFits === true && heat.fitsBudget && stress.fitsBudget;
		resourceAssessment.stages.find(s => s.stage === "solver")!.assumptions.push("Heat and stress run sequentially: memory uses the larger solver estimate and runtime is summed. Temperature mapping and mesh conversion are unestimated.");
		return {
			...heat,
			memoryGB,
			runtimeMinutes: minutes,
			fitsBudget: resourceAssessment.solverFits === true,
			resourceAssessment,
			conflicts: [...new Set([...heat.conflicts, ...stress.conflicts, ...resourceAssessment.findings.filter(f => f.level === "error").map(f => f.message)])],
			notes: [
				...heat.notes,
				`Two steps: OpenFOAM solves the heat transfer with the ${heat.cells.toLocaleString("en")}-cell mesh, then CalculiX computes warpage and stress at those temperatures (${stress.cells.toLocaleString("en")} quadratic ${spec.geometry.kind === "cad" ? "elements: OpenFOAM's solid cells" : "bricks"}, about ${stress.runtimeMinutes.join("–")} min).`,
			],
		};
	}

	async meshOptions(spec: SimulationSpec, opts: EstimateOptions = {}): Promise<MeshOptionsReport> {
		opts.signal?.throwIfAborted();
		const solver = solverFor(spec);
		if (solver === "calculix") {
			const budget = await this.openfoam.memoryBudget(opts);
			const report = await this.calculix.meshOptions(spec, budget.budgetGB, { ...opts, timing: await this.openfoam.timing(opts) });
			opts.signal?.throwIfAborted();
			const options = report.options.map(o => {
				const resourceAssessment = assessResources({ ...o, budget, isCad: false, timingSource: report.timing.source, solverLabel: "CalculiX" });
				const fits = o.available && o.fits && resourceAssessment.solverFits === true;
				return { ...o, fits, recommended: o.recommended && fits, resourceAssessment, reason: o.reason ?? (o.available && !fits ? `Needs about ${o.memoryGB} GB; the effective solver budget is ${budget.budgetGB} GB.` : undefined) };
			});
			if (!options.some(o => o.recommended)) { const pick = options.find(o => o.fits && o.level === "medium") ?? options.find(o => o.fits); if (pick) pick.recommended = true; }
			return { ...report, memoryBudgetGB: budget.budgetGB, options, resourceAssessment: assessMeshOptions({ budget, isCad: false, timingSource: report.timing.source, options, solverLabel: "CalculiX" }) };
		}
		const heat = await this.openfoam.meshOptions(spec, opts);
		if (solver !== "coupled") return heat;
		const budget = heat.resourceAssessment?.budget ?? await this.openfoam.memoryBudget(opts);
		const stressOpts = { ...opts, timing: heat.timing };
		// The stress mesh follows the same resolution level (CAD parts: it is the option's solid cells).
		const stress = spec.geometry.kind === "cad" ? undefined : await this.calculix.meshOptions(spec, budget.budgetGB, stressOpts);
		const options = await Promise.all(
			heat.options.map(async (o) => {
				if (!o.available) return o;
				const cad = stress ? undefined : await this.calculix.estimateCad(o.cells - o.fluidCells, spec, stressOpts);
				const s = stress ? stress.options.find((x) => x.level === o.level) : cad && { cells: cad.elements, memoryGB: cad.memory, runtimeMinutes: cad.minutes };
				if (!s) return o;
				const memoryGB = Math.max(o.memoryGB, s.memoryGB);
				const minutes = [o.runtimeMinutes[0] + s.runtimeMinutes[0], o.runtimeMinutes[1] + s.runtimeMinutes[1]].map((m) => Number(m.toPrecision(2))) as [number, number];
				const resourceAssessment = assessResources({ budget, isCad: spec.geometry.kind === "cad", memoryGB, runtimeMinutes: minutes, timingSource: heat.timing.source, available: o.available, solverLabel: "Sequential OpenFOAM heat transfer and CalculiX stress" });
				resourceAssessment.stages.find(s => s.stage === "solver")!.assumptions.push("Sequential solvers use the larger memory estimate and summed runtime; mapping and conversion remain unestimated.");
				const fits = o.fits && resourceAssessment.solverFits === true;
				return {
					...o,
					detail: `${o.detail} Then ${s.cells.toLocaleString("en")} quadratic ${stress ? "bricks" : "elements"} for the stress step.`,
					memoryGB,
					runtimeMinutes: minutes,
					fits,
					recommended: o.recommended && fits,
					resourceAssessment,
					reason: !fits ? `Sequential solvers need about ${memoryGB} GB at peak; the effective solver budget is ${budget.budgetGB} GB.` : o.reason,
				};
			}),
		);
		opts.signal?.throwIfAborted();
		if (!options.some(o => o.recommended)) { const pick = options.find(o => o.fits && o.level === "medium") ?? options.find(o => o.fits); if (pick) pick.recommended = true; }
		return { ...heat, memoryBudgetGB: budget.budgetGB, options, resourceAssessment: assessMeshOptions({ budget, isCad: spec.geometry.kind === "cad", timingSource: heat.timing.source, options, solverLabel: "Sequential OpenFOAM heat transfer and CalculiX stress" }), notes: [...heat.notes, "Times include the stress step (CalculiX) after the heat transfer (OpenFOAM)."] };
	}

	async generateCase(spec: SimulationSpec, opts: CaseGenerationOptions = {}): Promise<{ caseDir: string; files: string[] }> {
		if (solverFor(spec) !== "coupled") return this.bySpec(spec).generateCase(spec, opts);
		// Refuse what the stress step cannot do before spending an OpenFOAM run on it (CAD parts: the
		// stress mesh comes from OpenFOAM's, so only the materials can be checked; validation does).
		if (spec.geometry.kind !== "cad") this.calculix.checkMappedCase(spec);
		const out = await this.openfoam.generateCase(spec, opts);
		const file = join(out.caseDir, ".thermal", "case.json");
		const meta = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> & { notes?: Record<string, string[]> };
		meta.coupled = { stressDir: MECHANICS_DIR, solver: "calculix" };
		meta.notes = {
			...meta.notes,
			"constant/regionProperties": [
				...(meta.notes?.["constant/regionProperties"] ?? []),
				`After this run, the solid temperatures are mapped onto CalculiX's mesh for warpage and stress (folder '${MECHANICS_DIR}').`,
			],
		};
		writeFileSync(file, JSON.stringify(meta, null, 2));
		return out;
	}

	previewGeometry(file: string, opts: WorkerRunOptions = {}): Promise<SurfaceBundle> {
		return this.openfoam.previewGeometry(file, opts);
	}

	async previewMesh(caseDir: string, opts: WorkerRunOptions = {}): Promise<SurfaceBundle> {
		// CalculiX-only cases write no OpenFOAM mesh at all; coupled ones do, and their stress mesh
		// is built inside the deck.
		if (isCalculixCase(caseDir) && !existsSync(join(caseDir, "mesh.msh"))) {
			throw new Error("A CalculiX-only case has no OpenFOAM mesh to preview; open its results instead.");
		}
		return this.openfoam.previewMesh(caseDir, opts);
	}

	async mesh(caseDir: string, signal?: AbortSignal, onProgress?: WorkerRunOptions["onProgress"], options?: Parameters<SimulationEngine["mesh"]>[3]): Promise<MeshReport> {
		if (isCalculixCase(caseDir)) return this.calculix.mesh(caseDir);
		const report = await this.openfoam.mesh(caseDir, signal, onProgress, options);
		if (!isCoupledCase(caseDir)) return report;
		// The stress mesh is built later from the spec; its quality limits are known now.
		const spec = (readJson<{ spec: SimulationSpec }>(join(caseDir, ".thermal", "case.json")) as { spec: SimulationSpec }).spec;
		const problems = [...report.problems, ...(spec.geometry.kind === "cad" ? [] : stressMeshProblems(spec))];
		const out = { ...report, checkMeshPassed: report.checkMeshPassed && problems.length === report.problems.length, problems };
		writeFileSync(join(caseDir, ".thermal", "mesh.json"), JSON.stringify(out, null, 2));
		return out;
	}

	async startRun(caseDir: string, signal?: AbortSignal, options?: import("./run-convergence.ts").RunStartOptions): Promise<string> {
		signal?.throwIfAborted();
		if (!isCoupledCase(caseDir)) return isCalculixCase(caseDir) ? this.calculix.startRun(caseDir) : this.openfoam.startRun(caseDir, signal, options);
		const runId = await this.openfoam.startRun(caseDir, signal, options);
		const rec: CoupledRecord = { runId, caseDir, stage: "heat", state: "running" };
		this.coupled.set(runId, rec);
		this.save(rec);
		rec.done = this.continueCoupled(rec);
		return runId;
	}

	/** After the OpenFOAM run: map, then run the stress step. */
	private async continueCoupled(rec: CoupledRecord): Promise<void> {
		const heat = await this.openfoam.waitForRun(rec.runId);
		if (rec.state === "stopped" || heat.state !== "converged") {
			rec.state = rec.state === "stopped" ? "stopped" : heat.state;
			rec.message = rec.state === "stopped" ? "Stopped by request." : `The heat-transfer run ended ${heat.state}; the stress step did not run.`;
			rec.stage = "done";
			this.save(rec);
			return;
		}
		try {
			rec.stage = "mapping";
			this.save(rec);
			const spec = this.specOf(rec.caseDir);
			const stressDir = join(rec.caseDir, MECHANICS_DIR);
			const thermal: ThermalSource = { solver: "openfoam", runId: rec.runId, inputW: spec.heatSources.reduce((s, h) => s + h.powerW, 0), bypassW: this.bypass(rec.runId, spec) };
			if (spec.geometry.kind === "cad") {
				// CAD parts: OpenFOAM's own solid cells become the stress mesh.
				const solids = this.solidRegions(rec.caseDir);
				await this.calculix.generateFeCase(stressDir, spec, feMeshFromFoam(await this.openfoam.regionFields(rec.runId, solids)), thermal);
			} else {
				const mesh = hexMeshFor(spec);
				const { temperatures, report } = mapTemperatures(mesh, await this.openfoam.regionFields(rec.runId, mesh.parts));
				await this.calculix.generateMappedCase(stressDir, spec, temperatures, { ...thermal, mapping: report });
			}
			const mesh2 = await this.calculix.mesh(stressDir);
			if (!mesh2.checkMeshPassed) throw new Error(`The stress mesh failed its checks: ${mesh2.problems.join(" ")}`);
			if (this.isStopped(rec)) return;
			rec.stressRunId = await this.calculix.startRun(stressDir);
			rec.stage = "stress";
			this.save(rec);
			const stress = await this.calculix.waitForRun(rec.stressRunId);
			// A stop may arrive while CalculiX runs.
			rec.state = (rec.state as RunState) === "stopped" ? "stopped" : stress.state;
			if (stress.state !== "converged") rec.message = `The stress step ended ${stress.state}: ${stress.logTail[0] ?? ""}`;
		} catch (e) {
			rec.state = "failed";
			rec.message = `The stress step could not run: ${(e as Error).message}`;
		}
		rec.stage = "done";
		this.save(rec);
	}

	private isStopped(rec: CoupledRecord): boolean {
		if (rec.state !== "stopped") return false;
		rec.stage = "done";
		rec.message = "Stopped by request.";
		this.save(rec);
		return true;
	}

	/** Lid stack: heat leaving the die and the TIM straight into the air, W. */
	private bypass(runId: string, spec: SimulationSpec): number | undefined {
		if (spec.geometry.kind !== "lidStack") return undefined;
		const g = spec.geometry as LidStack;
		const parts = new Set(lidLayout(g).parts.map(([id]) => id));
		let out = 0;
		for (const region of [g.die.id, g.tim.id]) {
			for (const [patch, q] of Object.entries(this.openfoam.heatFlows(runId, region))) {
				const m = /^(.+)_to_(.+)$/.exec(patch);
				// Every face that is not an interface to another part: air, or the enclosure's walls.
				if (!m || !parts.has(m[2])) out -= q;
			}
		}
		return out;
	}

	private solidRegions(caseDir: string): string[] {
		const meta = readJson<{ plan: { regions: Array<{ name: string; kind: string }> } }>(join(caseDir, ".thermal", "case.json"));
		return (meta?.plan.regions ?? []).filter((r) => r.kind === "solid").map((r) => r.name);
	}

	private specOf(caseDir: string): SimulationSpec {
		const meta = readJson<{ spec: SimulationSpec }>(join(caseDir, ".thermal", "case.json"));
		if (!meta) throw new Error(`No case in ${caseDir}.`);
		return meta.spec;
	}

	private save(rec: CoupledRecord): void {
		const { done: _d, ...rest } = rec;
		writeFileSync(join(rec.caseDir, ".thermal", "coupled-run.json"), JSON.stringify(rest, null, 2));
	}

	private coupledRecord(runId: string): CoupledRecord {
		const rec = this.coupled.get(runId);
		if (rec) return rec;
		const caseDir = this.caseOfRun(runId);
		const saved = readJson<CoupledRecord>(join(caseDir, ".thermal", "coupled-run.json"));
		if (!saved || saved.runId !== runId) throw new Error(`Unknown run '${runId}'.`);
		// A run that was still going when the app closed did not finish its steps.
		const r: CoupledRecord = { ...saved, caseDir, ...(saved.stage !== "done" ? { state: "stopped", stage: "done", message: "The app was closed while this ran." } : {}) };
		this.coupled.set(runId, r);
		return r;
	}

	async runStatus(runId: string): Promise<RunStatus> {
		if (!this.isCoupledRun(runId)) return this.byRun(runId).runStatus(runId);
		const rec = this.coupledRecord(runId);
		const heat = await this.openfoam.runStatus(runId);
		if (rec.stage === "heat" || (rec.stage === "done" && !rec.stressRunId)) {
			return { ...heat, state: rec.stage === "done" ? rec.state : heat.state === "converged" ? "running" : heat.state, logTail: [...(rec.message ? [rec.message] : []), "Step 1 of 2: heat transfer (OpenFOAM).", ...heat.logTail] };
		}
		if (!rec.stressRunId) return { ...heat, state: "running", remainingMinutes: undefined, logTail: ["Step 2 of 2: mapping the temperatures onto the stress mesh."] };
		const stress = await this.calculix.runStatus(rec.stressRunId);
		return {
			...heat,
			state: rec.stage === "done" ? rec.state : "running",
			remainingMinutes: undefined,
			elapsedMinutes: Number(((heat.elapsedMinutes ?? 0) + (stress.elapsedMinutes ?? 0)).toPrecision(3)),
			logTail: [...(rec.message ? [rec.message] : []), "Step 2 of 2: warpage and stress (CalculiX) at the temperatures from OpenFOAM.", ...stress.logTail],
		};
	}

	async stopRun(runId: string): Promise<void> {
		if (!this.isCoupledRun(runId)) return this.byRun(runId).stopRun(runId);
		const rec = this.coupledRecord(runId);
		if (rec.stage === "done") return;
		rec.state = "stopped";
		if (rec.stage === "heat") await this.openfoam.stopRun(runId);
		if (rec.stage === "stress" && rec.stressRunId) await this.calculix.stopRun(rec.stressRunId);
	}

	async waitForRun(runId: string): Promise<RunStatus> {
		if (!this.isCoupledRun(runId)) return this.byRun(runId).waitForRun(runId);
		const rec = this.coupledRecord(runId);
		if (rec.done) await rec.done;
		return this.runStatus(runId);
	}

	async verify(runId: string): Promise<VerificationCheck[]> {
		if (!this.isCoupledRun(runId)) return this.byRun(runId).verify(runId);
		const rec = this.coupledRecord(runId);
		const checks = await this.openfoam.verify(runId);
		if (!rec.stressRunId) {
			checks.push({ name: "Stress step", status: "fail", detail: rec.message ?? "The stress step has not run." });
			return checks;
		}
		const names = new Set(checks.map((c) => c.name));
		const renamed: Record<string, string> = { Solved: "Stress step solved", "Mesh quality": "Stress mesh quality" };
		for (const c of await this.calculix.verify(rec.stressRunId)) {
			const name = renamed[c.name] ?? c.name;
			if (!names.has(name)) checks.push({ ...c, name });
		}
		return checks;
	}

	async readVerificationChecks(runId: string): Promise<VerificationCheck[]> {
		if (this.isCalculixRun(runId)) return [{ name: "Read-only verification", status: "warning", detail: "Read-only check inspection is unavailable for this solver; diagnosis does not invoke verify or archival." }];
		const checks = await this.openfoam.readVerificationChecks(runId);
		if (this.isCoupledRun(runId)) checks.push({ name: "Stress verification", status: "warning", detail: "These read-only checks cover the OpenFOAM heat step only; the coupled stress step has not been assessed here." });
		return checks;
	}

	async metrics(runId: string, wanted: string[]): Promise<MetricValue[]> {
		if (!this.isCoupledRun(runId)) return this.byRun(runId).metrics(runId, wanted);
		const rec = this.coupledRecord(runId);
		const out = await this.openfoam.metrics(runId, wanted.filter((m) => !STRESS_METRICS.has(m)));
		if (rec.stressRunId && rec.state === "converged") out.push(...(await this.calculix.metrics(rec.stressRunId, wanted.filter((m) => STRESS_METRICS.has(m)))));
		return out;
	}

	listFaces(file: string, opts?: WorkerRunOptions, bodyIndices?: number[]) {
		return this.openfoam.listFaces(file, opts, bodyIndices);
	}

	faceGroups() {
		return this.openfoam.faceGroups();
	}

	boundCadFaces(...args: Parameters<LocalEngine["boundCadFaces"]>) {
		return this.openfoam.boundCadFaces(...args);
	}

	/** Heat into each wall and interface patch of a region of an OpenFOAM run, W. */
	heatFlows(runId: string, region: string): Record<string, number> {
		return this.openfoam.heatFlows(runId, region);
	}

	generateRve(name: string, job: Parameters<LocalEngine["generateRve"]>[1], opts?: WorkerRunOptions) {
		return this.openfoam.generateRve(name, job, opts);
	}

	channelPorts(g: CadGeometry, hostBody: string, opts?: WorkerRunOptions) {
		return this.openfoam.channelPorts(g, hostBody, opts);
	}

	findFeatures(...a: Parameters<LocalEngine["findFeatures"]>) { return this.openfoam.findFeatures(...a); }
	simplifyGeometry(...a: Parameters<LocalEngine["simplifyGeometry"]>) { return this.openfoam.simplifyGeometry(...a); }
	findGaps(...a: Parameters<LocalEngine["findGaps"]>) { return this.openfoam.findGaps(...a); }
	closeGaps(...a: Parameters<LocalEngine["closeGaps"]>) { return this.openfoam.closeGaps(...a); }
	inspectStl(...a: Parameters<LocalEngine["inspectStl"]>) { return this.openfoam.inspectStl(...a); }
	importStl(...a: Parameters<LocalEngine["importStl"]>) { return this.openfoam.importStl(...a); }
	geometryLineage(file: string) { return this.openfoam.geometryLineage(file); }

	/** Coupled runs: the temperatures come from OpenFOAM, so its case holds the sensors. */
	async sensors(runId: string): Promise<ProbeReading[]> {
		const engine = this.isCoupledRun(runId) ? this.openfoam : this.byRun(runId);
		return engine.sensors ? engine.sensors(runId) : [];
	}

	async readSensors(runId: string, probes: Probe[]): Promise<ProbeReading[]> {
		const engine = this.isCoupledRun(runId) ? this.openfoam : this.byRun(runId);
		if (!engine.readSensors) throw new Error("This solver cannot read sensor points.");
		return engine.readSensors(runId, probes);
	}

	annotateCaseFile(caseDir: string, relativePath: string): Promise<string> {
		const parts = relativePath.split(/[\\/]/);
		if (isCoupledCase(caseDir) && parts[0] === MECHANICS_DIR) return this.calculix.annotateCaseFile(join(caseDir, MECHANICS_DIR), parts.slice(1).join(sep));
		return this.byCase(caseDir).annotateCaseFile(caseDir, relativePath);
	}

	caseDirOf(runId: string): string {
		return this.byRun(runId).caseDirOf(runId);
	}
}

/** The stress mesh's limits (see CalculixEngine.mesh), known from the spec before any run. */
function stressMeshProblems(spec: SimulationSpec): string[] {
	const mesh = hexMeshFor(spec);
	const problems: string[] = [];
	for (const l of mesh.layers) if (l.n < 2) problems.push(`Stress mesh: only ${l.n} element through ${l.parts.join("+")}.`);
	for (const [p, ar] of Object.entries(mesh.maxAspectRatio)) if (ar > 500) problems.push(`Stress mesh: ${p} aspect ratio ${ar.toFixed(0)} (over 500).`);
	return problems;
}
