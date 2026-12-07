import { TaskCloudMesh, type ExpectedCloudMesh, type ExpectedResidentMesh } from "./cloud-mesh.ts";
import { TaskCloudSolve, importedCloudAuthority, verifyImportedCloud, type ExpectedCloudResult } from "./cloud-solve.ts";
import { bindRunPlan, PlanStore } from "../../../workflow/analysis-plan.ts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { caseDirectory } from "../../../engine/case-directory.ts";
import { valueHash, writeJsonAtomic } from "../../../engine/acceleration/dataset.ts";
import { repairedMeshProblems, type CadRepairMeshRequirements } from "../../../engine/cad/repair-mesh.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker.ts";
import type { CaseMeta } from "../../../engine/analysis.ts";
import { solverPrecheck, type SolverPrecheckResult } from "../../../engine/solver-precheck.ts";
import { GeometryWorkerError } from "../../../engine/cad/worker-process.ts";
import { readGmshFailure, type GmshLocalRefinement } from "../../../engine/cad/gmsh-failure.ts";
import { readSourceShellEvidence } from "../../../engine/cad/source-shell-evidence.ts";
import { readOwnedPatchEvidence } from "../../../engine/cad/owned-patch-evidence.ts";
import { readMeshPartitionEvidence } from "../../../engine/cad/mesh-partition-evidence.ts";
import { RectilinearGeometryError, type MeshFailureEvidence } from "../../../engine/mesh-failure.ts";
import { meshPreviewEvidenceHash } from "../../../engine/foam/mesh-preview-evidence.ts";
import { memoryGB } from "../../../engine/estimate.ts";
import type { MeshReport, MetricValue, ResourceEstimate, RunStatus, SimulationEngine, VerificationCheck } from "../../../engine/types.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import { validateSpec } from "../../../spec/validate.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import type { HistoricalSectionRequest } from "../../shared/historical-section.ts";
import type { HistoricalSectionReader } from "../../../engine/foam/historical-section.ts";
import { loadHistoricalSectionWindow } from "./historical-section-window.ts";
import type { HistoricalMeshSelection } from "../../shared/model-window.ts";
import type { PreparedCase } from "../../shared/case-preparation.ts";
import { cadUuid } from "../../../engine/cad/repair-path.ts";
import { readReceivedMesh } from "./received-mesh.ts";
import { listHistoricalMeshRunIds, loadHistoricalMeshWindow } from "./historical-mesh-window.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { caseInputsHash, digestPattern, isRunId, isTerminal, jsonHash, readNativeJson, savedWorkflowRun, SimulationExecutionStore, type ExecutionRecord } from "./execution-store.ts";

export interface SimulationExecutionSetup {
	fingerprint: string;
	spec: SimulationSpec;
	cadSha256?: string;
	revision?: number;
	strictMesh?: boolean;
	repairRequirements?: CadRepairMeshRequirements;
}

interface ExecutionOptions {
	projectDir: string;
	taskId: string;
	engine: Pick<SimulationEngine, "estimateResources" | "generateCase" | "mesh" | "startRun" | "runStatus" | "stopRun" | "verify" | "metrics" | "prepareInitialization">;
	readSetup(): SimulationExecutionSetup | Promise<SimulationExecutionSetup>;
	onProgress?: WorkerRunOptions["onProgress"];
	cloudJobBlocksLocalStart?(attemptId: string): boolean;
}

function publicReceipt(record: ExecutionRecord, run?: RunStatus): SimulationExecutionReceipt {
	const { attemptId, fingerprint, stage, message, updatedAt, mesh, meshFailure, estimate, verification, metrics } = record;
	return { attemptId, fingerprint, stage, message, updatedAt, mesh, meshFailure, estimate, run, verification, metrics };
}

function problem(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 3000);
}

function ensureResourceFit(spec: SimulationSpec, estimate: ResourceEstimate, mesh?: MeshReport, cores?: number): void {
	if (!estimate.fitsBudget || estimate.conflicts.length) {
		throw new Error(estimate.conflicts.join(" ") || "Resource estimate exceeds the solver budget.");
	}
	if (!Number.isSafeInteger(estimate.cells) || estimate.cells < 1 || estimate.cells > spec.mesh.maxCells) throw new Error("The resource estimate exceeds the approved cell limit or has no usable cell count.");
	if (!mesh) return;
	if (mesh.cells > spec.mesh.maxCells) throw new Error(`The checked mesh has ${mesh.cells} cells, above the approved limit of ${spec.mesh.maxCells}.`);
	const actualMemory = memoryGB(mesh.cells, cores ?? estimate.cores);
	const budget = estimate.resourceAssessment?.budget.budgetGB;
	if (budget !== undefined && actualMemory > budget) throw new Error(`The checked mesh needs an estimated ${actualMemory.toFixed(2)} GB for the solver. Current budget is ${budget.toFixed(2)} GB.`);
}

export class TaskSimulationExecution {
	private readonly store: SimulationExecutionStore;
	private readonly options: ExecutionOptions;
	private readonly cloud: TaskCloudSolve;
	private readonly cloudMesh: TaskCloudMesh;
	private operation?: AbortController;
	private refresh?: Promise<SimulationExecutionReceipt | undefined>;
	private stopping = false;
	private lastVerifiedSavedRun?: string;
	private lastPrecheck?: SolverPrecheckResult;

	constructor(options: ExecutionOptions) {
		this.options = options;
		this.store = new SimulationExecutionStore(options.projectDir, options.taskId);
		this.cloud = new TaskCloudSolve(this.store, options.taskId);
		this.cloudMesh = new TaskCloudMesh(this.store, options.taskId, options.engine);
	}

	async exportCloudSolve(destination: string, fingerprint: string) {
		if (this.refresh) await this.refresh;
		if (this.busy) throw new Error("Wait for the current simulation operation.");
		const controller = this.operation = new AbortController();
		try { await this.setup(fingerprint, controller.signal); return await this.cloud.export(destination, fingerprint, () => this.setup(fingerprint, controller.signal)); }
		finally { this.operation = undefined; }
	}

	async importCloudSolve(source: string, fingerprint: string) {
		if (this.refresh) await this.refresh;
		if (this.busy) throw new Error("Wait for the current simulation operation.");
		const controller = this.operation = new AbortController();
		try { await this.setup(fingerprint, controller.signal); await this.cloud.import(source, fingerprint, () => this.setup(fingerprint, controller.signal), undefined, controller.signal); this.lastVerifiedSavedRun = undefined; }
		finally { this.operation = undefined; }
		return this.status();
	}

	private async withCloudJobEvidence<T>(fingerprint: string, signal: AbortSignal,
		work: (active: AbortSignal, validate: () => Promise<SimulationExecutionSetup>) => Promise<T>): Promise<T> {
		if (this.refresh) await this.refresh;
		if (this.busy) throw new Error("Wait for the current simulation operation.");
		const controller = this.operation = new AbortController();
		const active = AbortSignal.any([signal, controller.signal]);
		const validate = () => this.setup(fingerprint, active);
		try { await validate(); return await work(active, validate); }
		finally { this.operation = undefined; }
	}

	cloudJobPackage(jobId: string, fingerprint: string, attemptId: string, signal: AbortSignal, create: boolean, purpose?: "mpi-trial") {
		return this.withCloudJobEvidence(fingerprint, signal,
			(active, validate) => this.cloud.jobPackage(jobId, fingerprint, attemptId, validate, active, create, purpose));
	}

	cloudMpiMesh(fingerprint: string, attemptId: string, signal: AbortSignal) {
		return this.withCloudJobEvidence(fingerprint, signal, active => this.cloud.mpiMeshEvidence(fingerprint, attemptId, active));
	}

	checkCloudJobSource(fingerprint: string, attemptId: string, signal: AbortSignal) {
		return this.withCloudJobEvidence(fingerprint, signal, active => this.cloud.checkJobSource(fingerprint, attemptId, active));
	}

	async importCloudJob(source: string, fingerprint: string, expected: ExpectedCloudResult, signal: AbortSignal): Promise<string> {
		const result = await this.withCloudJobEvidence(fingerprint, signal, (active, validate) => this.cloud.import(source, fingerprint, validate, expected, active));
		this.lastVerifiedSavedRun = undefined;
		if (!result.runId) throw new Error("The verified cloud result has no native run identity.");
		return result.runId;
	}

	cloudMeshSourceProblem() { return this.cloudMesh.problem(); }

	checkCloudMeshJobSource(fingerprint: string, signal: AbortSignal, jobId?: string, revision?: number) {
		return this.withCloudJobEvidence(fingerprint, signal, async (active, validate) => {
			const setup = await validate();
			if (revision !== undefined && setup.revision !== revision) throw new Error("The cloud mesh setup revision changed.");
			return this.cloudMesh.checkSource(setup, active, jobId);
		});
	}

	cloudMeshJobPackage(jobId: string, fingerprint: string, signal: AbortSignal, create: boolean, retainOnTarget?: boolean) {
		return this.withCloudJobEvidence(fingerprint, signal,
			async (active, validate) => this.cloudMesh.jobPackage(jobId, await validate(), validate, active, create, retainOnTarget));
	}

	checkCloudResidentReceipt(raw: unknown, fingerprint: string, expected: ExpectedResidentMesh, signal: AbortSignal) {
		return this.withCloudJobEvidence(fingerprint, signal, async (active, validate) => this.cloudMesh.checkResidentReceipt(raw, await validate(), expected, active));
	}

	checkCloudResidentSource(fingerprint: string, expected: ExpectedResidentMesh, signal: AbortSignal, recoveryExport?: string) {
		return this.withCloudJobEvidence(fingerprint, signal, async (active, validate) => {
			await this.cloudMesh.residentSource(await validate(), expected, active, recoveryExport);
		});
	}

	cloudResidentJobPackage(jobId: string, fingerprint: string, expected: ExpectedResidentMesh, signal: AbortSignal, create: boolean) {
		return this.withCloudJobEvidence(fingerprint, signal, async (active, validate) => {
			const check = async () => this.cloudMesh.residentSource(await validate(), expected, active);
			return this.cloud.residentJobPackage(jobId, fingerprint, await check(), check, active, create);
		});
	}

	async importCloudResidentJob(source: string, fingerprint: string, expected: ExpectedCloudResult, mesh: ExpectedResidentMesh, signal: AbortSignal): Promise<string> {
		const result = await this.withCloudJobEvidence(fingerprint, signal, async (active, validate) => {
			const setup = await validate();
			const check = async () => this.cloudMesh.residentSource(await validate(), mesh, active, expected.exportId);
			return this.cloud.import(source, fingerprint, check, expected, active, {
				source: await check(),
				checkMesh: async (stage, meshSignal) => {
					const checked = await this.cloudMesh.verifyResidentResultMesh(stage, await check(), meshSignal);
					this.ensureMeshPassed({ ...setup, strictMesh: true }, checked);
					return checked;
				},
			});
		});
		this.lastVerifiedSavedRun = undefined;
		if (!result.runId) throw new Error("The verified resident cloud result has no native run identity.");
		return result.runId;
	}

	async importCloudMeshJob(source: string, fingerprint: string, expected: ExpectedCloudMesh, signal: AbortSignal): Promise<SimulationExecutionReceipt> {
		const result = await this.withCloudJobEvidence(fingerprint, signal, async (active, validate) => {
			const setup = await validate();
			return this.cloudMesh.accept(source, setup, expected, validate, mesh => this.ensureMeshPassed({ ...setup, strictMesh: true }, mesh), active);
		});
		return this.receipt(result);
	}

	modelWindowRecord() { return this.store.read(); }
	historicalMeshRunIds() { return listHistoricalMeshRunIds(this.store); }
	readHistoricalSection(reader: HistoricalSectionReader, scope: WorkflowScope, runId: string, request: HistoricalSectionRequest, signal: AbortSignal) {
		return loadHistoricalSectionWindow(reader, this.store, scope, runId, request, signal);
	}

	previewHistoricalMesh(scope: WorkflowScope, runId: string, signal: AbortSignal, selection?: HistoricalMeshSelection) {
		return loadHistoricalMeshWindow(this.store, scope, runId, signal, selection);
	}

	savedCaseId(attemptId?: string): string | undefined {
		const record = this.store.read();
		return record && (attemptId === undefined || record.attemptId === attemptId) ? record.caseName : undefined;
	}

	savedMeshFailure(): SimulationExecutionReceipt | undefined {
		const record = this.store.read();
		return record?.stage === "failed" && record.meshFailure && !record.runId ? this.receipt(record) : undefined;
	}

	hasStartClaim(attemptId: string, fingerprint: string): boolean {
		const record = this.store.read();
		return !!record && record.attemptId === attemptId && record.fingerprint === fingerprint && this.store.hasClaim(record);
	}

	async verifyReportSetup(attemptId: string, fingerprint: string): Promise<void> {
		const setup = await this.setup(fingerprint, new AbortController().signal);
		const record = this.store.read();
		if (!record || record.attemptId !== attemptId || record.fingerprint !== fingerprint ||
			jsonHash(setup.spec) !== record.specHash) throw new Error("The current setup differs from the verified Case.");
		if (await caseInputsHash(this.store.caseDir(record)) !== record.inputsHash)
			throw new Error("The saved Case inputs differ from the verified solver inputs.");
	}

	verifiedReportSource(attemptId: string, fingerprint: string) {
		const record = this.store.read();
		if (!record || record.attemptId !== attemptId || record.fingerprint !== fingerprint ||
			record.stage !== "verified" || !record.savedRunHash || !record.runId || !record.verification?.length ||
			record.verification.some(check => check.status === "fail") ||
			!record.metrics?.length || record.metrics.some(metric => !Number.isFinite(metric.value)) ||
			!this.store.hasClaim(record) && !importedCloudAuthority(this.store.caseDir(record), record)) throw new Error("The run is no longer verified for this analysis.");
		const caseDir = this.store.caseDir(record);
		if (this.caseMeta(record).hash !== record.caseHash ||
			readNativeJson(join(caseDir, ".thermal", "mesh.json")).hash !== record.meshHash)
			throw new Error("The checked Case or mesh changed before reporting.");
		const saved = savedWorkflowRun(caseDir, record);
		if (!saved || saved.state !== "converged") throw new Error("The verified result is unavailable.");
		return { attemptId, runId: saved.runId, savedRunSha256: saved.hash, specSha256: record.specHash };
	}

	/** Cloud runs retain their own local provenance; they do not inherit a native solver approval. */
	cloudReportSource() {
		const record = this.store.read();
		if (!record?.importedCloud || record.stage !== "verified") return undefined;
		return { fingerprint: record.fingerprint, source: this.verifiedReportSource(record.attemptId, record.fingerprint) };
	}

	/** Immutable setup for a specific saved result, independent of the current draft. */
	savedResultSpec(attemptId: string, runId: string): SimulationSpec {
		const record = this.store.read();
		if (!record || record.attemptId !== attemptId || record.runId !== runId || !["verified", "failed", "uncertain"].includes(record.stage))
			throw new Error("The saved result setup no longer matches this run.");
		const saved = savedWorkflowRun(this.store.caseDir(record), record);
		if (!saved || saved.runId !== runId || record.savedRunHash && record.savedRunHash !== saved.hash)
			throw new Error("The saved result identity is unavailable or changed.");
		return this.caseMeta(record).spec;
	}

	/** Re-read only this saved terminal run; never prepare, restart or change solver inputs. */
	async reverify(attemptId: string, runId: string): Promise<SimulationExecutionReceipt | undefined> {
		if (this.busy) throw new Error("Wait for the current simulation operation.");
		const record = this.store.read();
		if (!record || record.attemptId !== attemptId || record.runId !== runId || !["verified", "failed", "uncertain"].includes(record.stage))
			throw new Error("This verification request no longer matches the current saved run.");
		this.lastVerifiedSavedRun = undefined;
		return this.status();
	}

	get busy(): boolean {
		return this.executing || !!this.refresh;
	}
	get executing(): boolean { return !!(this.operation || this.stopping); }

	private receipt(record: ExecutionRecord, run?: RunStatus): SimulationExecutionReceipt {
		const receipt = publicReceipt(record, run);
		if (this.lastPrecheck?.attemptId === record.attemptId && this.lastPrecheck.fingerprint === record.fingerprint)
			receipt.precheck = this.lastPrecheck;
		return receipt;
	}

	/** Reads the same native Case as Start, without claiming approval or changing files. */
	async precheck(attemptId: string, fingerprint: string, signal?: AbortSignal): Promise<SolverPrecheckResult> {
		if (this.refresh) await this.refresh;
		if (this.busy) throw new Error("Wait for the current simulation operation.");
		const controller = this.operation = new AbortController();
		try {
			const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
			const setup = await this.setup(fingerprint, active);
			const record = this.store.read();
			if (!record || record.attemptId !== attemptId || record.fingerprint !== fingerprint || record.stage !== "mesh_ready" || this.store.hasClaim(record)) throw new Error("This precheck no longer refers to an unused checked Case attempt.");
			return await this.checkNativeInputs(record, setup, active);
		} finally { this.operation = undefined; }
	}

	private async checkNativeInputs(record: ExecutionRecord, setup: SimulationExecutionSetup, signal: AbortSignal): Promise<SolverPrecheckResult> {
		const caseDir = this.store.caseDir(record);
		const report = await solverPrecheck({ caseDir, signal });
		report.attemptId = record.attemptId;
		report.fingerprint = record.fingerprint;
		try {
			this.caseMeta(record);
			if (jsonHash(setup.spec) !== record.specHash) throw new Error("The approved setup changed.");
			this.ensureMeshPassed(setup, record.mesh);
			if (readNativeJson(join(caseDir, ".thermal", "mesh.json")).hash !== record.meshHash) throw new Error("The checked mesh receipt changed.");
			report.inputsHash = await caseInputsHash(caseDir, signal);
			if (report.inputsHash !== record.inputsHash) throw new Error("The saved Case inputs differ from the checked version. Restore the original inputs or prepare and approve a fresh Case.");
		} catch (error) {
			signal.throwIfAborted();
			report.issues.push({ code: "workflow_identity", severity: "error", stage: "inputs", message: "The current Case is not the approved checked input.", evidence: problem(error).replaceAll(caseDir, report.caseDir), recommendation: "Review the original Case and confirmed setup; precheck never reseals changed inputs." });
		}
		report.passed = !report.issues.some(issue => issue.severity === "error");
		this.lastPrecheck = report;
		return report;
	}

	async status(): Promise<SimulationExecutionReceipt | undefined> {
		if (this.refresh) return this.refresh;
		const record = this.store.read();
		if (!record) return undefined;
		if (this.operation || this.stopping) return this.receipt(record);
		this.refresh = this.reconcile(record).finally(() => { this.refresh = undefined; });
		return this.refresh;
	}

	async prepare(fingerprint: string, signal?: AbortSignal, attemptId: string = randomUUID(), diagnoseMesh = false,
		localRefinement?: GmshLocalRefinement): Promise<SimulationExecutionReceipt> {
		if (this.busy) throw new Error("This task already has a simulation operation in progress.");
		if (!cadUuid.test(attemptId)) throw new Error("Invalid Case preparation attempt.");
		const controller = this.operation = new AbortController();
		const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		let record: ExecutionRecord | undefined;
		let phase = "mesh-resource-check";
		let source: { sha256: string; sizeBytes: number } | undefined;
		let caseDirectoryVerified: string | undefined;
		try {
			const latest = this.store.read();
			const current = latest && await this.reconcile(latest);
			if (current) {
				if (["starting", "running", "uncertain"].includes(current.stage)) throw new Error("Resolve the previous solver start before preparing another simulation.");
				if (current.stage === "mesh_ready" && current.fingerprint === fingerprint) {
					throw new Error("This setup already has a checked mesh. Review the mesh and select Start Solver.");
				}
			}
			const setup = await this.setup(fingerprint, abort);
			if (diagnoseMesh && setup.spec.geometry.kind === "cad" && setup.cadSha256) {
				const inspected = await inspectedSource(projectStepFile(this.store.projectDir, setup.spec.geometry.file), abort);
				source = { sha256: inspected.sha256, sizeBytes: inspected.size };
			}
			projectGeometryDirectory(this.store.projectDir, "cases");
			const caseDir = caseDirectory(this.store.projectDir, setup.spec, attemptId);
			abort.throwIfAborted();
			const previous = this.store.read();
			if (previous?.attemptId !== current?.attemptId) throw new Error("The previous execution changed during Case preparation.");
			if (previous?.runId && previous.savedRunHash) {
				if (previous.attemptId === attemptId) throw new Error("This attempt already has a saved run.");
				this.store.archive(previous);
			}
			if (previous?.stage === "failed" && previous.attemptId !== attemptId) this.store.archive(previous);
			record = this.store.write({
				version: 1, taskId: this.options.taskId, attemptId, fingerprint, caseName: basename(caseDir),
				specHash: jsonHash(setup.spec), ...(setup.spec.geometry.kind === "cad" && setup.cadSha256 && { sourceSha256: setup.cadSha256 }),
				stage: "preparing", message: "Checking resources and preparing the case.",
				updatedAt: new Date().toISOString(),
			});
			const opts = { signal: abort, onProgress: this.options.onProgress, skipCalibration: true };
			const estimate = await this.options.engine.estimateResources(setup.spec, opts);
			record = this.update(record, { estimate });
			ensureResourceFit(setup.spec, estimate);
			phase = "mesh-case-preparation";
			const generated = await this.options.engine.generateCase(setup.spec, {
				...opts, caseKey: attemptId, strictMesh: setup.strictMesh, ...(localRefinement && { localRefinement }),
			});
			if (realpathSync(generated.caseDir) !== caseDir) throw new Error("Case generation returned a different directory from the task allocation.");
			caseDirectoryVerified = relative(this.store.projectDir, caseDir);
			const { spec, hash: caseHash, cores } = this.caseMeta(record);
			record = this.update(record, { caseHash });
			phase = "mesh-check";
			const mesh = await this.options.engine.mesh(caseDir, abort, this.options.onProgress, { strictMesh: setup.strictMesh, diagnoseMesh });
			record = this.update(record, { mesh });
			this.ensureMeshPassed(setup, mesh);
			phase = "mesh-resource-check";
			ensureResourceFit(spec, estimate, mesh, cores);
			phase = "case-verification";
			const meshFile = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
			if (jsonHash(meshFile.value) !== jsonHash(mesh)) throw new Error("The saved mesh check disagrees with its reported result.");
			writeJsonAtomic(join(caseDir, ".thermal", "dataset-context.json"), { trajectoryId: `task-${valueHash(this.options.taskId).slice(0, 24)}` });
			phase = "case-initialization";
			await this.options.engine.prepareInitialization?.(caseDir, undefined, abort);
			phase = "case-verification";
			const inputsHash = await caseInputsHash(caseDir, abort);
			const final = await this.setup(fingerprint, abort);
			if (jsonHash(final.spec) !== record.specHash) throw new Error("The setup changed during case preparation. Review the current setup again.");
			const ready = this.update(record, {
				caseHash, meshHash: meshFile.hash, inputsHash, stage: "mesh_ready",
				message: "Mesh quality and resource checks passed. Review the mesh and select Start Solver.",
			});
			return this.receipt(ready);
		} catch (error) {
			if (!record) throw error;
			const message = abort.aborted ? "Case preparation stopped. Review the setup to try again." : problem(error);
			const native = error instanceof GeometryWorkerError ? error : undefined;
			const meshFailure: MeshFailureEvidence | undefined = diagnoseMesh && !abort.aborted ? {
				phase: native?.phase ?? record.mesh?.failedPhase ?? phase, message, sourceSha256: source?.sha256,
				caseDirectory: caseDirectoryVerified,
				rectilinearRegions: error instanceof RectilinearGeometryError ? error.regions.slice(0, 32) : undefined,
				sourceShell: source && native ? readSourceShellEvidence(native.details.sourceShellPartition,source.sha256) : undefined,
				ownedPatches: source && native ? readOwnedPatchEvidence(native.details.ownedPatchGraft,source.sha256) : undefined,
				meshPartition: source && native ? readMeshPartitionEvidence(native.details.meshPartition, source) : undefined,
				gmsh: native && readGmshFailure(native, this.store.projectDir, source?.sha256),
				checks: record.mesh?.checks,
			} : undefined;
			let meshPreviewHash: string | undefined;
			if (!abort.aborted && record.caseHash && record.mesh?.regions.length) {
				try { meshPreviewHash = await meshPreviewEvidenceHash(this.store.caseDir(record), record.mesh, abort); }
				catch { /* The mesh failure still publishes; unsealed geometry is unavailable for inspection. */ }
			}
			return this.receipt(this.update(record, { stage: "failed", message, meshFailure, meshPreviewHash }));
		} finally { this.operation = undefined; }
	}

	receivedResult() {
		const record = this.store.read();
		return record?.receivedMesh && record.inputsHash && record.mesh
			? { execution: this.receipt({ ...record, stage: "mesh_ready" }), caseId: record.caseName, sourceCaseId: record.receivedMesh.caseId }
			: undefined;
	}

	receivableAttempt(): string | undefined {
		const record = this.store.read();
		return record?.stage === "failed" && record.meshFailure?.sourceSha256 &&
			record.meshFailure.caseDirectory === `cases/${record.caseName}` && !record.runId && !this.store.hasClaim(record)
			? record.attemptId : undefined;
	}

	async receiveMesh(fingerprint: string, previousAttemptId: string, candidateId: string, signal?: AbortSignal): Promise<SimulationExecutionReceipt> {
		// Status reads may reconcile a receipt as the renderer polls for the return.
		if (this.refresh) await this.refresh;
		if (this.busy) throw new Error("This task already has a simulation operation in progress.");
		const controller = this.operation = new AbortController();
		const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		try {
			const previous = this.store.read();
			if (previous?.fingerprint === fingerprint && previous.receivedMesh?.caseId === candidateId &&
				previous.receivedMesh.previousAttemptId === previousAttemptId && previous.stage === "mesh_ready") {
				await this.checkedCase(fingerprint, previous.attemptId, abort);
				return this.receipt(previous);
			}
			if (!previous || previous.fingerprint !== fingerprint || this.receivableAttempt() !== previousAttemptId)
				throw new Error("The mesh return no longer matches the current failed attempt.");
			const setup = await this.setup(fingerprint, abort);
			const receivedMesh = await readReceivedMesh(this.store.projectDir, candidateId, this.store.caseDir(previous), previous,
				setup.spec, setup.cadSha256 ?? "", abort);
			const opts = { signal: AbortSignal.any([abort, AbortSignal.timeout(30 * 60_000)]), onProgress: this.options.onProgress,
				skipCalibration: true, strictMesh: true };
			const estimate = await this.options.engine.estimateResources(setup.spec, opts);
			ensureResourceFit(setup.spec, estimate);
			const attemptId = randomUUID();
			const caseDir = caseDirectory(this.store.projectDir, setup.spec, attemptId);
			const record: ExecutionRecord = { version: 1, taskId: this.options.taskId, attemptId, fingerprint, caseName: basename(caseDir),
				specHash: jsonHash(setup.spec), stage: "preparing", message: "Checking the returned mesh.", updatedAt: new Date().toISOString(),
				estimate, sourceSha256: setup.cadSha256, receivedMesh: { caseId: candidateId, sha256: receivedMesh.sha256, previousAttemptId } };
			const generated = await this.options.engine.generateCase(setup.spec, { ...opts, caseKey: attemptId, receivedMesh });
			if (realpathSync(generated.caseDir) !== caseDir) throw new Error("The returned mesh was staged in an unexpected Case directory.");
			const { spec, hash: caseHash, cores } = this.caseMeta(record);
			const mesh = await this.options.engine.mesh(caseDir, opts.signal, opts.onProgress, { strictMesh: true, diagnoseMesh: true });
			this.ensureMeshPassed({ ...setup, strictMesh: true }, mesh);
			const expectedRegions = new Set(receivedMesh.plan.regions.map(region => region.name));
			const cover = spec.fluidDomain;
			const portChecks = new Set(mesh.coverPorts?.filter(port =>
				cover?.kind === "coverPlate" && port.region === cover.material && port.comparison?.passed).map(port => port.patch));
			if (!mesh.quality || mesh.quality.exitCode !== 0 || mesh.quality.regions.length !== expectedRegions.size ||
				mesh.quality.regions.some(region => region.status !== "passed" || !expectedRegions.delete(region.name)) ||
				cover?.kind !== "coverPlate" || !cover.ports.length || mesh.coverPorts?.length !== cover.ports.length ||
				!cover.ports.every(port => portChecks.has(port.id)))
				throw new Error("The returned mesh lacks complete region and CAD net port area verification.");
			ensureResourceFit(spec, estimate, mesh, cores);
			const meshFile = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
			if (jsonHash(meshFile.value) !== jsonHash(mesh)) throw new Error("The saved mesh differs from its verification result.");
			writeJsonAtomic(join(caseDir, ".thermal", "dataset-context.json"), { trajectoryId: `task-${valueHash(this.options.taskId).slice(0, 24)}` });
			await this.options.engine.prepareInitialization?.(caseDir, undefined, opts.signal);
			const inputsHash = await caseInputsHash(caseDir, opts.signal);
			await this.setup(fingerprint, opts.signal);
			if (this.receivableAttempt() !== previousAttemptId) throw new Error("The failed attempt changed during mesh verification.");
			opts.signal.throwIfAborted();
			this.store.archive(previous);
			return this.receipt(this.update(record, { mesh, caseHash, meshHash: meshFile.hash, inputsHash, stage: "mesh_ready",
				message: "Returned mesh passed strict checks. Review the new Case and select Start solver." }));
		} finally { this.operation = undefined; }
	}

	async checkedCase(fingerprint: string, attemptId?: string, signal?: AbortSignal): Promise<PreparedCase | undefined> {
		const record = this.store.read();
		if (!record || record.fingerprint !== fingerprint || (attemptId !== undefined && record.attemptId !== attemptId) ||
			record.stage !== "mesh_ready" || !record.inputsHash || !record.meshHash || !record.caseHash) return undefined;
		const checked = await this.setup(fingerprint, signal ?? new AbortController().signal);
		const caseDir = this.store.caseDir(record);
		const { hash } = this.caseMeta(record);
		const mesh = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
		this.ensureMeshPassed(checked, record.mesh);
		if (realpathSync(caseDir) !== caseDir || hash !== record.caseHash || mesh.hash !== record.meshHash ||
			await caseInputsHash(caseDir, signal) !== record.inputsHash) throw new Error("The saved Case inputs changed after mesh verification.");
		return { directory: relative(this.store.projectDir, caseDir), attemptId: record.attemptId, inputsSha256: record.inputsHash };
	}

	async start(attemptId: string, fingerprint: string): Promise<SimulationExecutionReceipt> {
		if (this.busy) throw new Error("This task already has a simulation operation in progress.");
		this.assertLocalStartAllowed(attemptId);
		let record = this.store.read();
		if (!record || record.stage !== "mesh_ready" || record.attemptId !== attemptId || record.fingerprint !== fingerprint || this.store.hasClaim(record)) {
			throw new Error("The start confirmation no longer refers to an unused checked mesh.");
		}
		const controller = this.operation = new AbortController();
		let claimed = false;
		let runId: string | undefined;
		try {
			const setup = await this.setup(fingerprint, controller.signal);
			if (jsonHash(setup.spec) !== record.specHash) throw new Error("The approved setup changed. Prepare the current revision before starting.");
			const caseDir = this.store.caseDir(record);
			const estimate = await this.options.engine.estimateResources(setup.spec, { signal: controller.signal, skipCalibration: true });
			const precheck = await this.checkNativeInputs(record, setup, controller.signal);
			if (!precheck.passed) return this.receipt({ ...record, message: "Solver precheck blocked launch. Review the localized findings and check again." });
			let cores: number | undefined;
			try {
				({ cores } = this.caseMeta(record));
				const meshFile = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
				this.ensureMeshPassed(setup, record.mesh);
				if (meshFile.hash !== record.meshHash || await caseInputsHash(caseDir, controller.signal) !== record.inputsHash) throw new Error("The saved case inputs do not match the checked version.");
			} catch (error) {
				controller.signal.throwIfAborted();
				return this.receipt(this.update(record, { stage: "failed", message: `${problem(error)} Prepare a fresh mesh before starting.` }));
			}
			ensureResourceFit(setup.spec, estimate, record.mesh, cores);
			const final = await this.setup(fingerprint, controller.signal);
			const current = this.store.read();
			if (jsonHash(final.spec) !== record.specHash || current?.attemptId !== record.attemptId || current.stage !== "mesh_ready") {
				throw new Error("The setup or checked mesh changed before launch. Review the current workflow.");
			}
			controller.signal.throwIfAborted();
			this.assertLocalStartAllowed(attemptId);
			const plan = new PlanStore(this.store.projectDir, this.options.taskId).latest();
			bindRunPlan(caseDir, this.options.taskId, record.specHash, plan);
			this.store.claim(record);
			claimed = true;
			record = this.update(record, { estimate, stage: "starting", message: "Starting the solver for the confirmed case." });
			runId = await this.options.engine.startRun(caseDir, controller.signal);
			if (!isRunId(record.caseName, runId)) throw new Error("The solver launch returned a different case identity.");
			record = this.update(record, { runId, stage: "running", message: "Solver running in the confirmed case." });
			if (controller.signal.aborted) await this.options.engine.stopRun(runId);
			return this.receipt(record, await this.options.engine.runStatus(runId));
		} catch (error) {
			if (!claimed) throw error;
			const knownId = isRunId(record.caseName, runId) ? runId : undefined;
			return this.receipt(this.update(record, {
				runId: knownId, stage: "uncertain", message: `Solver start was recorded. Check its status before preparing another run. ${problem(error)}`,
			}));
		} finally { this.operation = undefined; }
	}

	assertLocalStartAllowed(attemptId: string): void {
		if (this.options.cloudJobBlocksLocalStart?.(attemptId))
			throw new Error("This checked mesh already has an approved cloud job. Resolve it before starting a local solver.");
	}

	async stop(expectedAttemptId?: string): Promise<SimulationExecutionReceipt | undefined> {
		if (this.refresh) await this.refresh;
		const record = this.store.read();
		if (!expectedAttemptId || record?.attemptId !== expectedAttemptId) return record ? this.receipt(record) : undefined;
		if (this.operation) {
			if (record.stage === "preparing" || record.stage === "mesh_ready" || record.stage === "starting" || record.stage === "running") this.operation.abort();
			return this.receipt(record);
		}
		if (!record?.runId || !["running", "uncertain"].includes(record.stage)) return record ? this.receipt(record) : undefined;
		if (this.stopping) return this.receipt(record);
		this.stopping = true;
		try {
			this.caseMeta(record);
			if (!this.store.hasClaim(record)) throw new Error("The solver start claim could not be found.");
			const run = await this.options.engine.runStatus(record.runId);
			if (run.runId !== record.runId) throw new Error("The current solver does not match the workflow attempt.");
			if (!isTerminal(run.state)) await this.options.engine.stopRun(record.runId);
		} finally { this.stopping = false; }
		return this.status();
	}

	private async setup(fingerprint: string, signal: AbortSignal): Promise<SimulationExecutionSetup> {
		const setup = structuredClone(await this.options.readSetup());
		signal.throwIfAborted();
		if (!digestPattern.test(fingerprint) || setup.fingerprint !== fingerprint) throw new Error("The setup has changed. Review and confirm the current revision.");
		const errors = validateSpec(setup.spec).filter(issue => issue.level === "error");
		if (errors.length) throw new Error(errors.map(issue => `${issue.path} ${issue.message}`).join(" "));
		if (setup.spec.mechanics || setup.spec.sweep || setup.spec.rve || (setup.spec.physics.time.kind === "transient" && setup.spec.physics.radiation === "fvDOM")) {
			throw new Error("The conversation workflow supports a single thermal Case. Transient Cases support thermal-only operation without fvDOM.");
		}
		if (setup.spec.geometry.kind === "cad") {
			if (setup.spec.geometry.format !== "step" || !setup.cadSha256 || !digestPattern.test(setup.cadSha256)) {
				throw new Error("Select a frozen STEP attachment that matches the reviewed CAD source.");
			}
			const file = projectStepFile(this.store.projectDir, setup.spec.geometry.file);
			if ((await inspectedSource(file, signal)).sha256 !== setup.cadSha256) throw new Error("The STEP file no longer matches the reviewed attachment.");
		}
		const current = await this.options.readSetup();
		if (current.fingerprint !== fingerprint || current.revision !== setup.revision || current.cadSha256 !== setup.cadSha256 || jsonHash(current.spec) !== jsonHash(setup.spec)) {
			throw new Error("The setup changed while it was being checked. Review the current revision.");
		}
		signal.throwIfAborted();
		return setup;
	}

	private ensureMeshPassed(setup: SimulationExecutionSetup, mesh?: MeshReport): void {
		if (setup.strictMesh && (mesh?.quality?.mode !== "strict" || !mesh.quality.passed)) throw new Error("Strict mesh acceptance evidence is unavailable.");
		if (!mesh || mesh.checkMeshPassed !== true || mesh.problems.length > 0 || !Number.isSafeInteger(mesh.cells) || mesh.cells < 1 || !mesh.regions.length) {
			throw new Error(mesh?.problems.join(" ") || "Mesh quality or conformity checks did not pass.");
		}
		const { expectedInterfaces, separatedRegions } = setup.repairRequirements ?? { expectedInterfaces: [], separatedRegions: undefined };
		const problems = repairedMeshProblems(mesh, { expectedInterfaces: [...setup.spec.interfaces.map(item => item.between), ...expectedInterfaces], separatedRegions });
		if (problems.length) throw new Error(problems.join(" "));

	}

	private caseMeta(record: ExecutionRecord): { spec: SimulationSpec; cores?: number; hash: string } {
		const file = readNativeJson(join(this.store.caseDir(record), ".thermal", "case.json"));
		const meta = file.value as CaseMeta;
		if (jsonHash(meta?.spec) !== record.specHash || (record.caseHash && record.caseHash !== file.hash)) {
			throw new Error("The saved case no longer matches the approved simulation setup.");
		}
		return { spec: meta.spec, cores: meta.cores, hash: file.hash };
	}

	private update(record: ExecutionRecord, patch: Partial<ExecutionRecord>): ExecutionRecord {
		const next = { ...record, ...patch, updatedAt: record.updatedAt };
		// A fresh host still verifies saved evidence; identical terminal results must
		// preserve the historical receipt, including its bytes and modification time.
		// Compare JSON persistence semantics so absent and undefined fields agree.
		if ((record.stage === "verified" || record.stage === "failed") &&
			isDeepStrictEqual(JSON.parse(JSON.stringify(next)), record)) return record;
		return this.store.write({ ...next, updatedAt: new Date().toISOString() });
	}

	private async reconcile(record: ExecutionRecord): Promise<SimulationExecutionReceipt> {
		if (record.stage === "preparing") return this.receipt(this.update(record, {
			stage: "failed", message: "Case preparation was interrupted. Review the setup and prepare a new case.",
		}));
		if (record.stage === "failed" && !record.runId) return this.receipt(record);
		try {
			const claimed = this.store.hasClaim(record) || importedCloudAuthority(this.store.caseDir(record), record);
			if (record.importedCloud) await verifyImportedCloud(this.store.caseDir(record), record);
			if (!claimed && record.stage === "mesh_ready") return this.receipt(record);
			if (!claimed) throw new Error("The solver start claim could not be found.");
			const { spec } = this.caseMeta(record);
			const caseDir = this.store.caseDir(record);
			const meshFile = readNativeJson(join(caseDir, ".thermal", "mesh.json"));
			if (meshFile.hash !== record.meshHash) throw new Error("The checked mesh report no longer belongs to this workflow run.");
			const saved = savedWorkflowRun(caseDir, record);
			if (record.savedRunHash && !saved) throw new Error("The verified solver result is missing.");
			const runId = saved?.runId ?? record.runId;
			if (!runId) throw new Error("No saved result can yet be linked to the recorded start.");
			const run = await this.options.engine.runStatus(runId);
			if (run.runId !== runId || (saved && saved.state !== run.state)) throw new Error("The reported solver state disagrees with the recorded case or result.");
			if (!isTerminal(run.state)) {
				const active = record.stage === "running" ? record : this.update(record, { runId, stage: "running", message: "Solver running in the confirmed case." });
				return this.receipt(active, run);
			}
			if (!saved) return this.receipt(record, run);
			if (this.lastVerifiedSavedRun === saved.hash && record.savedRunHash === saved.hash && (record.stage === "verified" || record.stage === "failed")) return this.receipt(record, run);

			let verification: VerificationCheck[];
			let metrics: MetricValue[];
			try {
				verification = await this.options.engine.verify(runId);
				metrics = await this.options.engine.metrics(runId, spec.outputs.metrics);
				if (!verification.length || metrics.some(metric => !Number.isFinite(metric.value))) throw new Error("Result verification or the reported metrics are incomplete.");
			} catch (error) {
				// A matching terminal result can lack usable output fields.
				if (run.state === "converged" || savedWorkflowRun(caseDir, record)?.hash !== saved.hash) throw error;
				const failed = this.update(record, { runId, savedRunHash: saved.hash, stage: "failed", verification: undefined, metrics: undefined,
					message: `Solver ended with status ${run.state}. Result checks unavailable. ${problem(error)}`.slice(0, 3000) });
				this.lastVerifiedSavedRun = saved.hash;
				return this.receipt(failed, run);
			}
			if (savedWorkflowRun(caseDir, record)?.hash !== saved.hash) throw new Error("The saved run changed while its result was being verified.");
			const verified = run.state === "converged" && metrics.length > 0 &&
				verification.some(check => check.status === "pass" || check.status === "warning") && !verification.some(check => check.status === "fail");
			const final = this.update(record, {
				runId, savedRunHash: saved.hash, verification, metrics,
				stage: verified ? "verified" : "failed",
				message: verified ? "Saved solver results passed verification. Review the metrics and any warnings."
					: !metrics.length ? "The saved run has no result metrics. Review the solver output fields before using or reporting the result."
					: !verification.some(check => check.status === "pass" || check.status === "warning") && !verification.some(check => check.status === "fail")
						? "The saved run has no applicable result verification. Review the checks before using or reporting the result."
						: `Solver result did not pass verification (solver state: ${run.state}). Review the checks before using the result.`,
			});
			this.lastVerifiedSavedRun = saved.hash;
			return this.receipt(final, run);
		} catch (error) {
			const message = `ThermalSim could not establish the current solver result. ${problem(error)}`;
			if (record.stage === "uncertain" && record.message === message) return this.receipt(record);
			return this.receipt(this.update(record, { stage: "uncertain", message, verification: undefined, metrics: undefined }));
		}
	}
}
