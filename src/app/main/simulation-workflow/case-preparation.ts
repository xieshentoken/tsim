import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { cadNameMatches } from "../../../engine/cad/plan.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker.ts";
import type { SimulationEngine } from "../../../engine/types.ts";
import type { CasePreparationControl, CasePreparationReceipt } from "../../shared/case-preparation.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import type { CadRepairAction } from "../../shared/cad-workflow.ts";
import { CasePreparationCad, type PreparationBasis } from "./case-preparation-cad.ts";
import type { CasePreparationMesh } from "./case-preparation-mesh.ts";
import { CasePreparationStore, type PreparationRecord } from "./case-preparation-store.ts";
import type { TaskSimulationExecution } from "./execution.ts";
import { jsonHash } from "./execution-store.ts";

interface PreparationOptions {
	projectDir: string;
	taskId: string;
	readBasis(): PreparationBasis;
	verifyEvidence(signal?: AbortSignal): Promise<unknown>;
	engine: Pick<SimulationEngine, "inspectGeometry">;
	execution: TaskSimulationExecution;
	cad?: CasePreparationCad;
	meshRepair?: CasePreparationMesh;
	onProgress?: WorkerRunOptions["onProgress"];
}

const appClosed = new Error("ThermalSim closed while preparing the Case.");

/** Coordinates the existing native Case operations. The chat interface has no approval action. */
export class TaskCasePreparation implements CasePreparationControl {
	private readonly store: CasePreparationStore;
	private readonly options: PreparationOptions;
	private operation?: { controller: AbortController; done: Promise<CasePreparationReceipt> };

	constructor(options: PreparationOptions) {
		this.options = options;
		this.store = new CasePreparationStore(options.projectDir, options.taskId);
	}

	get busy(): boolean { return !!this.operation; }

	status(): CasePreparationReceipt | undefined {
		const record = this.store.read();
		if (!record) return undefined;
		try {
			if (record.stage !== "adopting_candidate" && record.stage !== "applying_mesh_repair") {
				const review = record.stage === "domain_review" || record.stage === "separation_review";
				const basis = review ? this.options.readBasis() : this.boundBasis(record);
				if (review && (basis.sourceSha256 !== record.sourceSha256 || basis.geometry.file !== record.sourceFile ||
					basis.workflowRevision !== record.cadAdoption?.workflowRevision)) throw new Error("The adopted STEP changed. Reopen the current review.");
				const pending = this.options.cad?.pending(basis);
				if (pending && this.canLinkCad(record)) return this.publicRecord({ ...record, ...pending });
			}
		}
		catch (error) {
			if (record.stage !== "cancelled") {
				return { ...this.publicRecord(record), stage: "blocked", case: undefined, message: this.message(error) };
			}
		}
		return this.publicRecord(record);
	}

	async start(signal?: AbortSignal): Promise<CasePreparationReceipt> {
		signal?.throwIfAborted();
		if (this.operation) throw new Error("A Case preparation operation is already running.");
		const basis = this.options.readBasis();
		const previous = this.store.read();
		const pending = this.options.cad?.pending(basis);
		if (previous?.setupFingerprint === basis.setupFingerprint && pending && this.canLinkCad(previous)) {
			return this.publicRecord(this.store.write({ ...previous, ...pending }));
		}
		if (previous?.setupFingerprint === basis.setupFingerprint &&
			!["cancelled", "blocked"].includes(previous.stage)) {
			return (await this.resume()) ?? this.publicRecord(previous);
		}
		const record = this.store.write({
			version: 1, taskId: this.options.taskId, id: randomUUID(), stage: "checking_geometry",
			sourceFile: basis.geometry.file, sourceSha256: basis.sourceSha256, setupFingerprint: basis.setupFingerprint,
			message: "Checking the selected STEP.",
			...pending,
		});
		if (pending) return this.publicRecord(record);
		return this.run(record, controllerSignal => this.inspect(record, controllerSignal), signal);
	}

	resume(): Promise<CasePreparationReceipt | undefined> {
		if (this.operation) return this.operation.done;
		const record = this.store.read();
		if (!record) return Promise.resolve(undefined);
		if (record.stage === "checking_geometry") return this.run(record, signal => this.inspect(record, signal));
		if (record.stage === "preparing_case") return this.run(record, signal => this.prepare(record, signal));
		if (record.stage === "applying_mesh_repair") return this.run(record, signal => this.applyMeshRepair(record, signal));
		if (["creating_candidate", "adopting_candidate", "checking_repaired_mesh"].includes(record.stage)) return this.advanceCad(record);
		if (record.stage === "mesh_ready" && record.case && this.options.execution.hasStartClaim(record.case.attemptId, record.setupFingerprint))
			return Promise.resolve(this.status());
		if (record.stage === "mesh_ready") return this.run(record, async signal => {
			await this.verifySource(record, signal);
			const saved = await this.options.execution.checkedCase(record.setupFingerprint, record.case?.attemptId, signal);
			if (saved?.inputsSha256 !== record.case?.inputsSha256) throw new Error("The checked Case could not be verified after reopening.");
			return record;
		});
		return Promise.resolve(this.status());
	}

	approveCad(action: Extract<CadRepairAction, { kind: "cad-create-candidate" | "cad-adopt" | "cad-prepare-mesh" }>): Promise<CasePreparationReceipt> | undefined {
		const cad = this.options.cad;
		let record = this.store.read();
		if (!record || !cad || ["cancelled", "mesh_ready"].includes(record.stage)) return undefined;
		if (record.cadPlanId === action.planId && this.operation) return this.operation.done;
		if (record.cadPlanId !== action.planId) {
			if (!this.canLinkCad(record)) return undefined;
			let basis;
			try { basis = this.boundBasis(record); } catch { return undefined; }
			const pending = cad.pending(basis);
			if (pending?.cadPlanId !== action.planId) return undefined;
			record = { ...record, ...pending };
		}
		if (!["cad_review", "candidate_review", "domain_review", "separation_review"].includes(record.stage)) return undefined;
		if (action.kind === "cad-prepare-mesh" && (record.stage === "domain_review" || record.stage === "separation_review")) {
			const current = this.options.readBasis();
			if (current.geometry.file !== record.sourceFile || current.sourceSha256 !== record.sourceSha256 ||
				current.specHash !== action.specHash || current.workflowRevision !== record.cadAdoption?.workflowRevision)
				throw new Error("The adopted STEP or mesh review changed.");
			record = { ...record, setupFingerprint: current.setupFingerprint };
		} else this.boundBasis(record);
		return this.advanceCad(this.store.write({ ...record, ...cad.approval(record, action) }));
	}

	cadDismissed(planId: string): void {
		const record = this.store.read();
		if (!this.operation && record?.cadPlanId === planId && ["cad_review", "candidate_review"].includes(record.stage)) {
			this.store.write({ ...record, stage: "blocked", message: "The associated CAD review was dismissed. A new matching review can continue this Case preparation." });
		}
	}

	private canLinkCad(record: PreparationRecord): boolean {
		return ["setup_review", "blocked"].includes(record.stage);
	}

	private advanceCad(record: PreparationRecord) {
		return this.run(record, async signal => {
			const cad = this.options.cad;
			if (!cad) throw new Error("The native CAD review is unavailable in this session.");
			if (record.stage === "adopting_candidate") await this.options.verifyEvidence(signal);
			else await this.verifySource(record, signal);
			return cad.advance(record, (current, changes) => this.finish(current, changes, signal), signal);
		});
	}

	/** Called after the existing setup-card checks and only from the native workflow. */
	approveSetup(fingerprint: string): Promise<CasePreparationReceipt> | undefined {
		const record = this.store.read();
		if (!record || record.setupFingerprint !== fingerprint || record.stage === "cancelled") return undefined;
		if (record.stage === "preparing_case") return this.resume() as Promise<CasePreparationReceipt>;
		if (record.stage === "mesh_ready") return Promise.resolve(this.publicRecord(record));
		if (record.stage !== "setup_review") throw new Error(record.message);
		this.boundBasis(record);
		const approved = this.store.write({ ...record, approvedAttemptId: randomUUID(), stage: "preparing_case",
			message: "The setup was approved. Preparing and checking the OpenFOAM Case." });
		return this.run(approved, signal => this.prepare(approved, signal));
	}

	/** Direct setup confirmation can discover a local retry before a managed Case task exists. */
	offerLocalMeshRetry(result: SimulationExecutionReceipt): CasePreparationReceipt | undefined {
		if (result.stage !== "failed") return;
		const basis = this.options.readBasis();
		if (result.fingerprint !== basis.setupFingerprint) return;
		const previous = this.store.read();
		if (previous?.setupFingerprint === basis.setupFingerprint && previous.stage !== "cancelled") return;
		const record: PreparationRecord = {
			version: 1, taskId: this.options.taskId, id: randomUUID(), stage: "blocked",
			sourceFile: basis.geometry.file, sourceSha256: basis.sourceSha256, setupFingerprint: basis.setupFingerprint,
			message: result.message, approvedAttemptId: result.attemptId,
		};
		const proposed = this.options.meshRepair?.failure(record, result);
		if (proposed?.meshRepair) return this.publicRecord(this.store.write({ ...record, ...proposed }));
	}

	/** Complete a native preparation with a separately staged mesh verified by the execution host. */
	async acceptReturnedCase(execution: SimulationExecutionReceipt): Promise<CasePreparationReceipt | undefined> {
		if (this.busy || execution.stage !== "mesh_ready") return;
		const basis = this.options.readBasis();
		if (basis.setupFingerprint !== execution.fingerprint) return;
		const previous = this.store.read();
		if (previous?.case?.attemptId === execution.attemptId && previous.stage === "mesh_ready") return this.publicRecord(previous);
		const saved = await this.options.execution.checkedCase(execution.fingerprint, execution.attemptId);
		if (!saved || this.options.readBasis().setupFingerprint !== execution.fingerprint) return;
		const current = this.store.read();
		if (current?.id !== previous?.id || current?.stage !== previous?.stage) return;
		const record: PreparationRecord = {
			version: 1, taskId: this.options.taskId,
			id: previous?.setupFingerprint === execution.fingerprint && previous.stage !== "cancelled" ? previous.id : randomUUID(),
			stage: "mesh_ready", sourceFile: basis.geometry.file, sourceSha256: basis.sourceSha256,
			setupFingerprint: execution.fingerprint, approvedAttemptId: execution.attemptId, case: saved,
			message: execution.message,
		};
		return this.publicRecord(this.store.write(record));
	}

	async confirmedExecution(receipt: CasePreparationReceipt): Promise<SimulationExecutionReceipt | undefined> {
		if (!["blocked", "mesh_ready", "mesh_repair_review"].includes(receipt.stage)) return;
		const record = this.store.read();
		if (record?.id !== receipt.id || record.stage !== receipt.stage) return;
		const execution = await this.options.execution.status();
		const attemptId = record.case?.attemptId ?? record.approvedAttemptId;
		if (execution && execution.attemptId === attemptId && execution.fingerprint === record.setupFingerprint) return execution;
	}

	approveMeshRepair(fingerprint: string, id: string, sizingScale = 1): Promise<CasePreparationReceipt> {
		const record = this.store.read();
		const repair = this.options.meshRepair;
		if (!record || record.stage !== "mesh_repair_review" || record.setupFingerprint !== fingerprint ||
			record.meshRepair?.id !== id || !repair || this.operation) throw new Error("This mesh repair approval no longer matches the current Case preparation.");
		const meshRepairIntent = repair.intent(record, this.boundBasis(record), sizingScale);
		const approved = this.store.write({ ...record, stage: "applying_mesh_repair", meshRepairIntent, approvedAttemptId: randomUUID(),
			message: "Applying the approved Gmsh change and checking one fresh Case." });
		return this.run(approved, signal => this.applyMeshRepair(approved, signal));
	}

	private async applyMeshRepair(record: PreparationRecord, signal: AbortSignal): Promise<PreparationRecord> {
		const repair = this.options.meshRepair;
		if (!repair) throw new Error("Mesh repair is unavailable in the current task.");
		const source = projectStepFile(this.options.projectDir, record.sourceFile);
		if ((await inspectedSource(source, signal)).sha256 !== record.sourceSha256) throw new Error("The STEP changed before the mesh retry.");
		await this.options.verifyEvidence(signal);
		const failed = await this.options.execution.status();
		if (failed?.attemptId !== record.meshRepair?.failedAttemptId || failed?.stage !== "failed") {
			throw new Error("The saved mesh failure no longer matches the approved retry.");
		}
		const local = record.meshRepair?.localRefinement;
		if (local && (failed.meshFailure?.gmsh?.sourceSha256 !== local.sourceSha256 || local.surfaces.some(target =>
			!failed.meshFailure?.gmsh?.surfaces?.some(saved => jsonHash(saved) === jsonHash(target))))) {
			throw new Error("The saved Gmsh evidence no longer matches the approved faces.");
		}
		if (record.meshRepair?.sizing) {
			if (!repair.matchesSizing(record, failed))
				throw new Error("The saved bad-set evidence no longer matches the approved local sizing.");
		}
		signal.throwIfAborted();
		const comparison = record.meshComparison ?? repair.comparison(record, failed, record.approvedAttemptId!);
		if (!record.meshComparison) record = this.finish(record, { meshComparison: comparison }, signal);
		repair.apply(record, this.options.readBasis());
		const retry = this.finish(record, { setupFingerprint: this.options.readBasis().setupFingerprint, stage: "preparing_case", meshComparison: comparison }, signal);
		return this.prepare(retry, signal);
	}

	cancel(id: string): CasePreparationReceipt {
		const record = this.store.read();
		if (!record || record.id !== id || record.stage === "mesh_ready") throw new Error("That Case preparation action is no longer current.");
		this.operation?.controller.abort();
		return this.publicRecord(this.store.write({ ...record, stage: "cancelled", message: "Case preparation cancelled." }));
	}

	async stopActive(): Promise<void> {
		const operation = this.operation;
		if (!operation) return;
		operation.controller.abort(appClosed);
		await operation.done;
	}

	async checkedFolder(id: string): Promise<string> {
		const record = this.store.read();
		if (!record || record.id !== id || record.stage !== "mesh_ready" || !record.case) throw new Error("The checked Case is unavailable.");
		await this.verifySource(record);
		const current = await this.options.execution.checkedCase(record.setupFingerprint, record.case.attemptId);
		if (!current || current.inputsSha256 !== record.case.inputsSha256) throw new Error("The checked Case no longer matches its preparation receipt.");
		return join(this.options.projectDir, current.directory);
	}

	private run(record: PreparationRecord, work: (signal: AbortSignal) => Promise<PreparationRecord>, signal?: AbortSignal) {
		const controller = new AbortController();
		const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const done = Promise.resolve().then(() => work(combined)).catch(error => {
			const current = this.store.read();
			if (current?.id !== record.id || current.stage === "cancelled") return current ?? record;
			if (controller.signal.reason === appClosed) return current;
			return this.store.write({ ...current, stage: combined.aborted ? "cancelled" : "blocked",
				message: combined.aborted ? "Case preparation cancelled." : this.message(error) });
		}).then(result => this.publicRecord(result)).finally(() => { this.operation = undefined; });
		this.operation = { controller, done };
		return done;
	}

	private async inspect(record: PreparationRecord, signal: AbortSignal): Promise<PreparationRecord> {
		const { geometry } = await this.verifySource(record, signal);
		const existing = await this.options.execution.checkedCase(record.setupFingerprint, undefined, signal);
		if (existing) return this.finish(record, { stage: "mesh_ready", case: existing, message: "The saved OpenFOAM Case passed mesh and input verification." }, signal);
		const result = await this.options.engine.inspectGeometry(record.sourceFile, { signal, onProgress: this.options.onProgress });
		await this.verifySource(record, signal);
		if (result.geometryIssues?.length) {
			const first = result.geometryIssues[0]!;
			throw new Error(`${first.cadName} has a non-positive signed CAD volume (${first.volumeMm3} mm³). Review the native geometry before preparing the Case.`);
		}
		if (result.overlapCheck?.complete !== true) throw new Error(`STEP overlap verification is incomplete. ${result.overlapCheck?.reason ?? ""}`.trim());
		const used = (name: string) => {
			const body = geometry.bodies.find(row => cadNameMatches(row.cadName, name));
			return body !== undefined && body.role !== "ignore";
		};
		const overlap = result.overlaps.find(row => used(row.a) && used(row.b));
		if (overlap) throw new Error(`${overlap.a} and ${overlap.b} have a measured overlap of ${overlap.volumeMm3} mm³. Review a CAD repair before preparing the Case.`);
		return this.finish(record, { stage: "setup_review", message: "STEP checks completed. Confirm the current setup to prepare the Case." }, signal);
	}

	private async prepare(record: PreparationRecord, signal: AbortSignal): Promise<PreparationRecord> {
		await this.verifySource(record, signal);
		const attemptId = record.approvedAttemptId!;
		const previous = await this.options.execution.status();
		const fail = (result: NonNullable<typeof previous>) => this.finish(record, this.options.meshRepair?.failure(record, result) ??
			{ stage: "blocked", message: result.message, meshFailure: result.meshFailure }, signal);
		if (previous?.attemptId === attemptId && previous.stage !== "mesh_ready") return fail(previous);
		const verified = await this.options.execution.checkedCase(record.setupFingerprint, undefined, signal);
		if (verified) return this.finish(record, { stage: "mesh_ready", case: verified, message: "The OpenFOAM Case passed mesh and input verification." }, signal);
		const local = record.meshRepairIntent ? record.meshRepair?.localRefinement : undefined;
		const result = await this.options.execution.prepare(record.setupFingerprint, signal, attemptId, true, local);
		if (result.stage !== "mesh_ready" || result.attemptId !== attemptId) return fail(result);
		const prepared = await this.options.execution.checkedCase(record.setupFingerprint, attemptId, signal);
		if (!prepared) throw new Error("The Case completion could not be verified.");
		return this.finish(record, { stage: "mesh_ready", case: prepared, message: "The OpenFOAM Case passed mesh and input verification.",
			...this.options.meshRepair?.completion(record, result),
			...(record.meshComparison && { meshComparison: { ...record.meshComparison, ...this.options.meshRepair?.completion(record, result).meshComparison,
				retryCaseDirectory: prepared.directory } }) }, signal);
	}

	private boundBasis(record: PreparationRecord): PreparationBasis {
		const basis = this.options.readBasis();
		if (basis.setupFingerprint !== record.setupFingerprint || basis.sourceSha256 !== record.sourceSha256 || basis.geometry.file !== record.sourceFile) {
			throw new Error("The selected STEP or setup changed. Start Case preparation for the current revision.");
		}
		return basis;
	}

	private async verifySource(record: PreparationRecord, signal?: AbortSignal): Promise<PreparationBasis> {
		this.boundBasis(record);
		const file = projectStepFile(this.options.projectDir, record.sourceFile);
		if ((await inspectedSource(file, signal)).sha256 !== record.sourceSha256) throw new Error("The STEP bytes changed since this request.");
		await this.options.verifyEvidence(signal);
		return this.boundBasis(record);
	}

	private finish(record: PreparationRecord, changes: Partial<PreparationRecord>, signal: AbortSignal): PreparationRecord {
		signal.throwIfAborted();
		const next = { ...record, ...changes };
		this.boundBasis(next);
		const current = this.store.read();
		if (current?.id !== record.id || current.stage !== record.stage) throw new Error("The Case preparation stage changed while it was running.");
		return this.store.write(next);
	}

	private message(error: unknown): string {
		return (error instanceof Error ? error.message : String(error)).slice(0, 3000);
	}

	private publicRecord({ version: _version, taskId: _task, approvedAttemptId: _attempt, cadAdoption: _adoption,
		separated: _separated, meshRepairIntent: _meshIntent, ...receipt }: PreparationRecord): CasePreparationReceipt {
		return receipt;
	}
}
