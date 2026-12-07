import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectGeometryDirectory, projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { ReportScope, ReportService, WorkflowReportSource } from "../../../report/service.ts";
import type { ReportLanguage } from "../../../report/model.ts";
import type { ReportEntry } from "../../../report/store.ts";
import type { CasePreparationReceipt } from "../../shared/case-preparation.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import type { CheckedMeshReference } from "../../shared/simulation-workflow.ts";
import type { AnalysisBasis, AnalysisDiagnostic, AnalysisFinding, AnalysisWorkflowControl, AnalysisWorkflowReceipt } from "../../shared/analysis-workflow.ts";
import { meshDiagnosis, solverDiagnosis } from "./analysis-mesh-diagnosis.ts";
import { digestPattern, readNativeJson, writeWorkflowRecord } from "./execution-store.ts";

interface AnalysisRecord {
	version: 1;
	taskId: string;
	id: string;
	basis: AnalysisBasis;
	phase: "checking" | "handoff" | "evaluated" | "cancelled";
	message: string;
	findings: AnalysisFinding[];
	geometryBlocked?: boolean;
	setupBlocked?: boolean;
	preparationId?: string;
	solverAttemptId?: string;
	diagnostics?: AnalysisDiagnostic[];
	reportId?: string;
	inspectionFailed?: boolean;
}

interface Options {
	projectDir: string;
	taskId: string;
	readBasis(): AnalysisBasis;
	setupReady(): boolean;
	residentOutcomePending?(): boolean;
	geometryDisposition?(): { stage: "blocked" | "awaiting_cad"; message: string } | undefined;
	checkedMesh?(execution: SimulationExecutionReceipt | undefined): Promise<CheckedMeshReference | undefined>;
	investigate(basis: AnalysisBasis, signal: AbortSignal): Promise<{ findings: AnalysisFinding[]; geometryBlocked: boolean; setupBlocked: boolean }>;
	preparation: {
		status(): CasePreparationReceipt | undefined;
		start(signal?: AbortSignal): Promise<CasePreparationReceipt>;
		cancel(id: string): CasePreparationReceipt;
	};
	execution: {
		status(): Promise<SimulationExecutionReceipt | undefined>;
		stop(attemptId: string): Promise<SimulationExecutionReceipt | undefined>;
		savedCaseId?(attemptId: string): string | undefined;
		verifyReportSetup?(attemptId: string, fingerprint: string): Promise<void>;
		verifiedReportSource?(attemptId: string, fingerprint: string): Omit<WorkflowReportSource, "analysisId">;
		cloudReportSource?(): { fingerprint: string; source: Omit<WorkflowReportSource, "analysisId"> } | undefined;
	};
}

function sameSource(a: AnalysisBasis, b: AnalysisBasis): boolean {
	return a.sourceFile === b.sourceFile && a.sourceSha256 === b.sourceSha256 && a.draftRevision === b.draftRevision;
}
const sameBasis = (a: AnalysisBasis, b: AnalysisBasis) => sameSource(a, b) && a.specHash === b.specHash;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1500);

function receipt(record: AnalysisRecord, stage: AnalysisWorkflowReceipt["stage"], extras: Partial<AnalysisWorkflowReceipt> = {}): AnalysisWorkflowReceipt {
	return { id: record.id, basis: record.basis, stage, message: record.message, findings: record.findings,
		preparationId: record.preparationId, diagnostics: record.diagnostics, reportId: record.reportId, ...extras };
}

/** Owns the analysis intent and its evidence. Native CAD, mesh and solver gates remain in their existing controllers. */
export class TaskAnalysisWorkflow implements AnalysisWorkflowControl {
	private readonly folder: string;
	private readonly file: string;
	private readonly options: Options;
	private operation?: { controller: AbortController; done: Promise<AnalysisWorkflowReceipt> };
	private reports?: Pick<ReportService, "generateWorkflowReport" | "generateCompletedReport">;
	private reportOperation?: Promise<ReportEntry>;
	private closed = false;

	constructor(options: Options) {
		this.options = { ...options, projectDir: realpathSync(options.projectDir) };
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.taskId)) throw new Error("Invalid analysis workflow task.");
		this.folder = `.thermal/simulation-workflow/${options.taskId}`;
		this.file = join(this.options.projectDir, this.folder, "analysis.json");
	}

	get busy() { return this.operation !== undefined || this.reportOperation !== undefined; }

	setReports(reports?: Pick<ReportService, "generateWorkflowReport" | "generateCompletedReport">): void { this.reports = reports; }

	private read(): AnalysisRecord | undefined {
		try {
			const value = readNativeJson(this.file).value as AnalysisRecord;
			if (value?.version !== 1 || value.taskId !== this.options.taskId ||
				!["checking", "handoff", "evaluated", "cancelled"].includes(value.phase) ||
				typeof value.id !== "string" || !value.basis || typeof value.basis.sourceFile !== "string" ||
				!digestPattern.test(value.basis.sourceSha256) || !digestPattern.test(value.basis.specHash) ||
				!Number.isSafeInteger(value.basis.draftRevision) || !Array.isArray(value.findings) ||
				(value.diagnostics !== undefined && !Array.isArray(value.diagnostics)))
				throw new Error("The saved analysis workflow is invalid.");
			return value;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	private save(record: AnalysisRecord) {
		projectGeometryDirectory(this.options.projectDir, this.folder);
		writeWorkflowRecord(this.file, record);
		return record;
	}

	view(prep: CasePreparationReceipt | undefined, execution: SimulationExecutionReceipt | undefined,
		checkedMesh?: CheckedMeshReference): AnalysisWorkflowReceipt | undefined {
		const record = this.read();
		if (!record) return;
		if (this.options.residentOutcomePending?.()) return receipt(record, "blocked", { reportId: undefined,
			message: "The current resident cloud job supplies the analysis evidence after the full result is verified." });
		if (record.phase === "cancelled") return receipt(record, "cancelled");
		if (!this.matches(record)) return receipt(record, "stale", { message: "The selected STEP or setup changed. Start a new analysis for the current inputs." });
		if (record.phase === "checking") return receipt(record, "checking");
		const geometry = this.options.geometryDisposition?.();
		if (geometry) return receipt(record, geometry.stage, { message: geometry.message });
		if (record.phase === "handoff") return receipt(record, "preparing_mesh");
		const cloud = execution?.stage === "verified" ? this.options.execution.cloudReportSource?.() : undefined;
		if (cloud && cloud.source.attemptId === execution?.attemptId && cloud.source.runId === execution.run?.runId && this.options.setupReady())
			return receipt(record, this.reportOperation ? "reporting" : "verified", { attemptId: execution.attemptId, runId: execution.run.runId,
				message: this.reportOperation ? "Preparing the requested report for the cloud result." : execution.message });
		if (checkedMesh) return receipt(record, "mesh_checked", {
			checkedCaseId: checkedMesh.caseId,
			message: "The saved Case passed strict mesh checks. Solver execution requires a separately prepared and approved Case.",
		});
		if (prep && prep.id === record.preparationId && this.options.setupReady()) {
			const selected = execution && record.solverAttemptId === execution.attemptId ? execution : undefined;
			if (selected?.stage === "verified") {
				const stage = record.reportId ? "reported" : this.reportOperation ? "reporting" : "verified";
				const message = stage === "reported" ? "Saved solver results passed verification. The requested report is available in this project."
					: stage === "reporting" ? "Preparing the requested report for this run." : selected.message;
				return receipt(record, stage, { attemptId: selected.attemptId, runId: selected.run?.runId, message });
			}
			if (selected?.stage === "failed" || selected?.stage === "uncertain") return receipt(record, "blocked", { attemptId: selected.attemptId, runId: selected.run?.runId, message: selected.message });
			if (selected?.stage === "starting" || selected?.stage === "running") return receipt(record, "solving", { attemptId: selected.attemptId, runId: selected.run?.runId, message: selected.message });
			const stage = prep.stage === "mesh_ready" ? "awaiting_solver"
				: prep.stage === "setup_review" ? "awaiting_setup"
				: prep.stage === "mesh_repair_review" ? "awaiting_mesh_retry"
				: ["cad_review", "candidate_review", "domain_review", "separation_review"].includes(prep.stage) ? "awaiting_cad"
				: prep.stage === "blocked" || prep.stage === "cancelled" ? "blocked" : "preparing_mesh";
			return receipt(record, stage, { attemptId: prep.case?.attemptId, message: prep.message });
		}
		return receipt(record, record.setupBlocked ? "needs_inputs" : "blocked");
	}

	async status(): Promise<AnalysisWorkflowReceipt | undefined> {
		const execution = await this.options.execution.status();
		const preparation = this.options.preparation.status();
		this.captureDiagnostics(preparation, execution);
		return this.view(preparation, execution, await this.options.checkedMesh?.(execution));
	}

	start(signal?: AbortSignal): Promise<AnalysisWorkflowReceipt> {
		signal?.throwIfAborted();
		if (this.operation) return this.operation.done;
		const basis = this.options.readBasis();
		const previous = this.read();
		if (previous && sameBasis(previous.basis, basis) && previous.phase !== "cancelled") {
			if (previous.phase === "checking" || previous.phase === "handoff") return this.run(previous, signal);
			if (!previous.inspectionFailed || previous.preparationId) return this.status().then(value => value!);
		}
		const record = this.save({ version: 1, taskId: this.options.taskId, id: randomUUID(), basis, phase: "checking",
			findings: [], message: "Checking STEP geometry and the current simulation setup." });
		return this.run(record, signal);
	}

	private run(record: AnalysisRecord, signal?: AbortSignal) {
		const controller = new AbortController();
		const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const done = this.evaluate(record, abort).finally(() => { this.operation = undefined; });
		this.operation = { controller, done };
		return done;
	}

	private async evaluate(record: AnalysisRecord, signal: AbortSignal) {
		try {
			if (record.phase === "checking") {
				const result = await this.options.investigate(record.basis, signal);
				signal.throwIfAborted();
				if (!this.matches(record)) return receipt(record, "stale", { message: "The analysis inputs changed during inspection." });
				record = this.save({ ...record, ...result,
					phase: !result.setupBlocked && this.options.setupReady() ? "handoff" : "evaluated",
					message: result.setupBlocked
						? "Complete the missing or conflicting setup inputs, then start analysis for the updated setup."
						: result.geometryBlocked ? "Review the geometry findings. A matching CAD review may continue Case preparation."
						: "Inspection completed. Continue through the native setup and solver reviews." });
			}
			if (record.phase === "handoff") {
				const prep = await this.options.preparation.start(signal);
				signal.throwIfAborted();
				if (!this.matches(record)) return receipt(record, "stale", { message: "The setup changed while linking Case preparation." });
				record = this.save({ ...record, phase: "evaluated", preparationId: prep.id, message: prep.message });
			}
			return (await this.status())!;
		} catch (error) {
			if (signal.aborted) return receipt(record, record.phase === "evaluated" ? "blocked" : "checking", { message: "Analysis was interrupted." });
			record = this.save({ ...record, phase: "evaluated", setupBlocked: false, inspectionFailed: true, message: messageOf(error) });
			return (await this.status())!;
		}
	}

	async resume(): Promise<void> {
		const record = this.read();
		if (!record || this.operation || !this.matches(record)) return;
		if (record.phase === "checking" || record.phase === "handoff")
			await this.run(record);
	}

	attachReturnedCase(preparation: CasePreparationReceipt): void {
		const record = this.read();
		if (!record || record.phase !== "evaluated" || !this.matches(record) || preparation.stage !== "mesh_ready" ||
			record.preparationId === preparation.id) return;
		this.save({ ...record, preparationId: preparation.id, solverAttemptId: undefined });
	}

	/** Capture only approvals owned by the current analysis before the native action changes its input hash. */
	approvalTarget(): string | undefined {
		const record = this.read();
		if (!record?.preparationId || record.phase !== "evaluated" || !this.matches(record) ||
			this.options.preparation.status()?.id !== record.preparationId) return;
		return record.id;
	}

	approvedSetupChange(id?: string): void {
		if (!id) return;
		const record = this.read();
		const prep = this.options.preparation.status();
		if (!record || record.id !== id || record.phase !== "evaluated" || !prep || prep.id !== record.preparationId) return;
		const basis = this.options.readBasis();
		if (sameSource(basis, record.basis) && !sameBasis(basis, record.basis))
			this.save({ ...record, basis });
	}

	solverApproval(attemptId: string, fingerprint: string): void {
		const id = this.approvalTarget();
		if (!id) return;
		const record = this.read()!;
		const prep = this.options.preparation.status();
		if (prep?.stage === "mesh_ready" && prep.setupFingerprint === fingerprint && prep.case?.attemptId === attemptId && record.solverAttemptId !== attemptId)
			this.save({ ...record, solverAttemptId: attemptId });
	}

	captureDiagnostics(prep: CasePreparationReceipt | undefined, execution: SimulationExecutionReceipt | undefined): void {
		const record = this.read();
		if (!record || record.phase !== "evaluated" || !this.matches(record) || !prep || prep.id !== record.preparationId) return;
		const mesh = meshDiagnosis(prep, execution);
		const solver = execution && execution.attemptId === record.solverAttemptId &&
			["failed", "uncertain"].includes(execution.stage) ? solverDiagnosis(execution) : undefined;
		const diagnostics = [...record.diagnostics ?? []];
		for (const item of [mesh, solver]) {
			if (item && !diagnostics.some(other => other.kind === item.kind && other.phase === item.phase &&
				other.caseId === item.caseId && other.attemptId === item.attemptId && other.message === item.message))
				diagnostics.push(item);
		}
		if (diagnostics.length !== (record.diagnostics?.length ?? 0)) this.save({ ...record, diagnostics: diagnostics.slice(-8) });
	}

	/** Called from the conversation's local report command after explicit user input. */
	async generateReport(scope?: ReportScope, language: ReportLanguage = "en", simulation = false): Promise<ReportEntry> {
		const service = this.reports;
		if (this.closed || !service) throw new Error("Reports need the local simulation runtime.");
		if (this.operation || this.reportOperation) throw new Error("Wait for the current analysis operation to finish.");
		if (this.options.residentOutcomePending?.()) {
			if (scope) return service.generateCompletedReport(scope, language, simulation);
			throw new Error(simulation
				? "Finish solving the current remote mesh and retrieve the full result before reporting. Use /reportsim <runId> for an earlier run."
				: "Finish the resident cloud solve and retrieve the full verified result before reporting. Use /report <runId> for an earlier run.");
		}
		const status = await this.status();
		const cloud = simulation ? this.options.execution.cloudReportSource?.() : undefined;
		if (cloud && (!scope || "runId" in scope && scope.runId === cloud.source.runId)) {
			const pending = service.generateCompletedReport({ runId: cloud.source.runId }, language, true, async () => {
				if (this.closed || !this.options.execution.verifyReportSetup) throw new Error("The current task is unavailable for reporting.");
				await this.options.execution.verifyReportSetup(cloud.source.attemptId, cloud.fingerprint);
				const current = await this.options.execution.status();
				const validated = this.options.execution.cloudReportSource?.();
				if (current?.stage !== "verified" || current.run?.runId !== cloud.source.runId ||
					JSON.stringify(validated) !== JSON.stringify(cloud)) throw new Error("The current cloud result or reviewed setup changed before reporting.");
			});
			this.reportOperation = pending;
			try { return await pending; } finally { this.reportOperation = undefined; }
		}
		const record = this.read();
		const caseId = record?.solverAttemptId && this.options.execution.savedCaseId?.(record.solverAttemptId);
		if (scope && ("studyId" in scope || (scope.runId !== status?.runId && (!caseId || !scope.runId.startsWith(`${caseId}@`))))) {
			return service.generateCompletedReport(scope, language, simulation);
		}
		const prep = this.options.preparation.status();
		if (!record || !prep || prep.id !== record.preparationId || !record.solverAttemptId || !status?.runId ||
			!["verified", "reported"].includes(status.stage) || (scope && "runId" in scope && scope.runId !== status.runId))
			throw new Error(simulation ? "The current Case must finish solving and pass verification before reporting. Use /reportsim <runId> to select another completed project run." : "The current Case must finish solving and pass verification before it can be reported. Use /report <runId> to select another completed project run.");
		const pending = this.report(record, record.solverAttemptId, prep.setupFingerprint, service, language, simulation);
		this.reportOperation = pending;
		try { return await pending; }
		finally { this.reportOperation = undefined; }
	}

	private async report(record: AnalysisRecord, attemptId: string, fingerprint: string, service: Pick<ReportService, "generateWorkflowReport">,
		language: ReportLanguage, simulation: boolean): Promise<ReportEntry> {
		const execution = this.options.execution;
		const current = () => {
			const latest = this.read();
			return !this.closed && latest?.id === record.id && latest.phase === "evaluated" &&
				latest.solverAttemptId === attemptId && this.matches(latest) ? latest : undefined;
		};
		if (!execution.verifiedReportSource || !execution.verifyReportSetup) throw new Error("The saved native run identity is unavailable.");
		const source: WorkflowReportSource = { analysisId: record.id, ...execution.verifiedReportSource(attemptId, fingerprint) };
		const entry = await service.generateWorkflowReport(source, async () => {
			const file = projectStepFile(this.options.projectDir, record.basis.sourceFile);
			const step = await inspectedSource(file);
			await execution.verifyReportSetup!(attemptId, fingerprint);
			const validated = execution.verifiedReportSource!(attemptId, fingerprint);
			if (!current() || step.sha256 !== record.basis.sourceSha256 ||
				validated.runId !== source.runId || validated.savedRunSha256 !== source.savedRunSha256 || validated.specSha256 !== source.specSha256)
				throw new Error("The STEP, approved setup or solver result changed before the report was saved.");
		}, language, simulation);
		const latest = current();
		if (latest && !simulation) this.save({ ...latest, reportId: entry.id });
		return entry;
	}

	async cancel(id: string): Promise<AnalysisWorkflowReceipt> {
		const record = this.read();
		if (!record || record.id !== id) throw new Error("The analysis cancellation does not match the current workflow.");
		if (record.phase === "cancelled") return receipt(record, "cancelled");
		const saved = this.save({ ...record, phase: "cancelled", message: "Analysis cancelled. Existing Case and diagnostic evidence remain available." });
		const operation = this.operation;
		if (operation) {
			operation.controller.abort();
			await operation.done;
		}
		const prep = this.options.preparation.status();
		if (prep && prep.id === record.preparationId && !["mesh_ready", "cancelled"].includes(prep.stage))
			this.options.preparation.cancel(prep.id);
		const current = record.solverAttemptId ? await this.options.execution.status() : undefined;
		if (current && current.attemptId === record.solverAttemptId && ["preparing", "starting", "running"].includes(current.stage))
			await this.options.execution.stop(current.attemptId);
		return receipt(saved, "cancelled");
	}

	async stopActive(): Promise<void> {
		this.closed = true;
		const operation = this.operation;
		if (operation) {
			operation.controller.abort();
			await operation.done;
		}
		await this.reportOperation?.catch(() => undefined);
	}

	private matches(record: AnalysisRecord): boolean {
		try { return sameBasis(record.basis, this.options.readBasis()); }
		catch { return false; }
	}
}
