import { exportReviewGridColab } from "../review-grid-colab-export.ts";
import { reviewMeshProgress as currentMeshProgress, type ReviewMeshProgress } from "../../shared/current-review-grid.ts";
import { TaskPartitionFailureGuidance } from "./partition-guidance.ts";
import { TaskCadPreprocessing } from "./cad-preprocessing.ts";
import { TaskOcctPreprocessing } from "./occt-preprocessing.ts";
import { TaskPairedCadRepair } from "./cad-paired-repair.ts";
import { TaskInterfaceRepair } from "./interface-repair.ts";
import { engineeringInterfaceMesh } from "./interface-mesh-source.ts";
import { applyMappedContact } from "./interface-contact-settings.ts";
import { configureInterfaceRefinement, adoptLocalJunction, adoptPairedCadRepair, restorePairedCadRepair } from "./interface-refinement.ts";
import { TaskCandidateMesh } from "./candidate-mesh.ts";
import type { Home } from "../../../platform/home.ts";
import { loadModelWindowMesh, meshWindowSummary, modelWindowCad } from "./model-window.ts";
import { viewportArtifact, readStrictWorkflowMesh } from "./viewport-artifact.ts";
import { HistoricalMeshValidationCache } from "../../../engine/foam/historical-mesh-preview.ts";
import { caseInputsHash, jsonHash, readNativeJson } from "./execution-store.ts";
import type { HistoricalSectionRequest } from "../../shared/historical-section.ts";
import type { HistoricalSectionReader } from "../../../engine/foam/historical-section.ts";
import type { HistoricalMeshSelection } from "../../shared/model-window.ts";
import type { AnalysisWorkflowReceipt } from "../../shared/analysis-workflow.ts";
import type { WorkflowPreviewModel, WorkflowScope } from "../../shared/simulation-workflow.ts";
import { workflowArtifactKey, type WorkflowViewportArtifact } from "../../shared/simulation-workflow.ts";
import { listModels as listProjectModels } from "../../../engine/history.ts";
import { GuidedRepair } from "./guided-repair.ts";
import { EngineerSetup } from "../engineer-setup/service.ts";
import { chatSetupReview, draftStep, materialReviewProblems } from "../engineer-setup/chat-setup-review.ts";
import type { ChatMaterialInput } from "../engineer-setup/chat-material.ts";
import { TaskModelReview } from "./model-operation-review.ts";
import { GuidedMesh } from "./guided-mesh.ts";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { CadProcessingHistory } from "./cad-processing-history.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { AttachmentStore } from "../../../agent/attachments/store.ts";
import type { ProjectState } from "../../../agent/project-state.ts";
import { WorkflowDraftStore } from "../../../agent/workflow-draft/store.ts";
import { CHAT_STEP_MAX_BYTES } from "../../shared/attachments.ts";
import type { CheckedMeshReference, WorkflowAction, WorkflowView } from "../../shared/simulation-workflow.ts";
import type { CadRepairAction, CadRepairView } from "../../shared/cad-workflow.ts";
import type { CasePreparationReceipt } from "../../shared/case-preparation.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import { diagnoseOpenFoamCase, type OpenFoamDiagnosis } from "../../../engine/foam/failure-diagnosis.ts";
import type { WorkerRunOptions } from "../../../engine/cad/worker.ts";
import { isStepInspectionAction, type StepInspectionAction } from "../../shared/engineer-setup.ts";
import { isManagedRepairPath } from "../../../engine/cad/repair-path.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import { inspectedSource, inspectedSourceIsCurrent, type InspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { AnalysisModelHistory } from "./analysis-model-history.ts";
import { TaskCadWorkflow } from "./cad-workflow.ts";
import { listProjectCases } from "../../../engine/case-library.ts";
import { MeshReturnStore } from "./mesh-return.ts";
import { TaskSimulationExecution } from "./execution.ts";
import { TaskAnalysisWorkflow } from "./analysis-workflow.ts";
import { investigateAnalysis } from "./analysis-findings.ts";
import { readSavedCheckedMesh } from "./saved-checked-mesh.ts";
import { adoptSimplifiedGeometry } from "./simplified-adoption.ts";
import { TaskCasePreparation } from "./case-preparation.ts";
import { CasePreparationCad } from "./case-preparation-cad.ts";
import { CasePreparationMesh } from "./case-preparation-mesh.ts";
import { workflowPreviewChoices } from "./model-preview.ts";
import { DecisionLog } from "../../../workflow/decisions.ts";
import type { StageInput } from "../../../workflow/stages.ts";
import { taskStages, type TaskWorkflowLink } from "../../../agent/workflow-tools.ts";
import type { CloudJobApproval, CloudJobRequest } from "../../shared/cloud-job.ts";
import { TaskCloudJobs, type CloudBackendFactory } from "./cloud-jobs.ts";
import { requestSchema } from "./cloud-job-store.ts";
import { cloudMeshProblem } from "./cloud-mesh-recipe.ts";
import type { CloudMeshEligibility } from "../../shared/cloud-mesh.ts";
import type { AnalysisCadExport, CadExportRequest } from "../../shared/cad-export.ts";
import { cadGapPoints, type CadExportSource } from "./cad-export-source.ts";

export interface MeshConfirmationResult {
	execution: SimulationExecutionReceipt;
	preparation?: CasePreparationReceipt;
	returnedCaseId?: string;
}

/** Binds the evidence, setup and execution of one task. The renderer cannot supply case paths or specs. */
export class ConversationSimulation {
	readonly store: WorkflowDraftStore;
	readonly engineerSetup: EngineerSetup;
	readonly execution: TaskSimulationExecution;
	readonly cad: TaskCadWorkflow;
	readonly preparation: TaskCasePreparation;
	readonly analysis: TaskAnalysisWorkflow;
	readonly guidedMesh: GuidedMesh;
	readonly guidedRepair: GuidedRepair;
	readonly modelReview: TaskModelReview;
	private readonly partitionGuidance:TaskPartitionFailureGuidance;
	readonly interfaceRepair: TaskInterfaceRepair;
	readonly cadPreprocessing: TaskCadPreprocessing;
	readonly occtPreprocessing: TaskOcctPreprocessing;
	readonly candidateMesh: TaskCandidateMesh;
	/** What was decided in this task, by whom and on which evidence (src/workflow/decisions.ts). */
	readonly decisions: DecisionLog;
	private readonly state: ProjectState;
	private readonly attachments: AttachmentStore;
	private readonly taskId: string;
	private readonly hasRuntime: boolean;
	private readonly meshReturns: MeshReturnStore;
	private readonly history = new CadProcessingHistory();
	private readonly modelHistory: AnalysisModelHistory;
	private sourceAlias?: { file: string; baseline: string; configured: InspectedSource; selected: InspectedSource };
	private readonly cloudJobs: TaskCloudJobs;
	private readonly cloudMpiTrials: TaskCloudJobs;
	private readonly sessionManager?: SessionManager;
	private receivingMesh?: AbortController;
	private meshReturnOperation?: Promise<MeshConfirmationResult>;
	private closingMeshReturn = false;
	private solverDiagnosis?: { attemptId: string; stage: string; runId?: string; message: string; report: OpenFoamDiagnosis };
	private readonly meshValidationCache = new HistoricalMeshValidationCache();

	constructor(state: ProjectState, taskId: string, attachments: AttachmentStore,
		engine: ConstructorParameters<typeof TaskCadWorkflow>[0]["engine"], hasRuntime: boolean, onProgress?: WorkerRunOptions["onProgress"],
		saveDraft?: (draft: Record<string, unknown>) => void, sessionManager?: SessionManager, cloudBackend?: CloudBackendFactory, home?: Home, geometryWorkerPath?: string) {
		this.sessionManager = sessionManager;
		this.state = state;
		this.attachments = attachments;
		this.taskId = taskId;
		this.hasRuntime = hasRuntime;
		this.meshReturns = new MeshReturnStore(state.projectDir, taskId);
		this.modelHistory = new AnalysisModelHistory(state, taskId);
		this.store = new WorkflowDraftStore(state.projectDir, attachments, draft => this.modelHistory.record(draft, this.cad.appliedCandidate()));
		this.decisions = new DecisionLog(state.projectDir, taskId);
		const persistDraft = saveDraft ?? (() => { throw new Error("Saving reviewed settings requires an active local task."); });
		this.engineerSetup = new EngineerSetup(state, this.store, attachments, engine, persistDraft);
		this.cad = new TaskCadWorkflow({ state, workflow: this.store, engine, onProgress, saveDraft: persistDraft,
			beforeAdoption: () => this.modelHistory.record(this.store.get(), this.cad.appliedCandidate()),
		});
		this.guidedRepair = new GuidedRepair(state, this.store, engine, this.cad);
		this.guidedMesh = new GuidedMesh(state, this.store, engine, persistDraft);
		this.execution = new TaskSimulationExecution({
			taskId, projectDir: state.projectDir, engine, onProgress,
			cloudJobBlocksLocalStart: attemptId => this.cloudJobs.blocksLocalStart(attemptId) || this.residentOutcomePending(),
			readSetup: async () => {
				await this.verifySourceAlias();
				const { setup, setupProblems } = this.setup();
				const model = this.store.get().model;
				if (!setup || !model) throw new Error(setupProblems.join(" "));
				const candidate = this.cad.appliedCandidate();
				const repairRequirements = candidate && await this.cad.verifyAppliedCandidate();
				return { fingerprint: setup.hash, revision: this.store.get().revision, spec: setup.spec, cadSha256: candidate?.sha256 ?? model.sha256,
					strictMesh: true, repairRequirements };
			},
		});
		this.modelReview = new TaskModelReview(state, taskId, engine, () => {
			const { model, revision } = this.store.get();
			if (!model) return;
			const geometry = draftStep(state.draft);
			const candidate = this.cad.appliedCandidate();
			if (candidate && candidate.sourceFile === model.projectFile && candidate.file === geometry?.file)
				return { file: candidate.file, sha256: candidate.sha256, revision };
			const file = geometry && this.aliasMatches(geometry.file, model.projectFile, model.sha256) ? geometry.file : model.projectFile;
			return { file, sha256: model.sha256, revision, ...(file !== model.projectFile && { alternateFile: model.projectFile }) };
		}, () => this.execution.modelWindowRecord(), persistDraft, () => this.guidedRepair.view(),
		signal => this.guidedRepair.investigate(signal), (next, save) => this.cad.saveReviewedAssignments(next, save));
		this.occtPreprocessing = new TaskOcctPreprocessing(state.projectDir, taskId,
			(identity, signal) => this.modelReview.cadInspectionBasis(identity, signal), engine, this.cad);
		this.candidateMesh = new TaskCandidateMesh(home, state.projectDir, taskId, identity => this.modelReview.candidateBasis(identity), geometryWorkerPath);
		this.partitionGuidance=new TaskPartitionFailureGuidance(state.projectDir);
		this.interfaceRepair = new TaskInterfaceRepair({home,project:state.projectDir,taskId,worker:geometryWorkerPath,
			basis:identity=>this.modelReview.candidateBasis(identity),candidate:async identity=>{
				const latest = await this.candidateMesh.view(identity);
				const selected = await this.candidateMesh.reviewGridView(identity,latest);
				return selected?.status === "current" ? selected.candidate : latest;
			},
			engineering:()=>this.engineeringContactMesh(),
			applyContact:(basis,pair,map)=>applyMappedContact(state,persistDraft,basis,pair,map),
			refine:(basis,request,graft)=>configureInterfaceRefinement(state,persistDraft,basis,request,graft)});
		this.cadPreprocessing=new TaskCadPreprocessing({project:state.projectDir,taskId,basis:identity=>this.modelReview.candidateBasis(identity),interfaces:this.interfaceRepair,overlapEngine:engine,
			sources:()=>{const source=this.modelReview.view();return {failures:[{label:"Domain preview",failure:source?.domainFailure},
				{label:"Case preparation",failure:this.preparation.status()?.meshFailure},{label:"Mesh attempt",failure:this.execution.modelWindowRecord()?.meshFailure}],
				diagnostics:source?modelWindowCad({file:source.geometryFile,sha256:source.sourceSha256,revision:this.store.get().revision},this.guidedRepair.view()):[]};},
			portBindings:identity=>this.modelReview.localPortBindings(identity),
			validateBindings:(identity,bindings)=>{this.modelReview.localPortChanges(identity,bindings);},
			adopt:(basis,graft,bindings)=>adoptLocalJunction(state,persistDraft,basis,graft,this.modelReview.localPortChanges(basis.identity,bindings)),
			paired:home&&new TaskPairedCadRepair(home,state.projectDir,taskId,geometryWorkerPath),
			adoptPair:(basis,selection,bindings)=>adoptPairedCadRepair(state,persistDraft,basis,selection,this.modelReview.localPortChanges(basis.identity,bindings)),
			restorePair:(basis,receiptSha256)=>restorePairedCadRepair(state,persistDraft,basis,receiptSha256)});
		const cloudSolveEvidence = {
			cloudMpiMesh: this.execution.cloudMpiMesh.bind(this.execution),
			cloudJobPackage: this.execution.cloudJobPackage.bind(this.execution),
			checkCloudJobSource: this.execution.checkCloudJobSource.bind(this.execution),
			importCloudJob: this.execution.importCloudJob.bind(this.execution),
		};
		this.cloudMpiTrials = new TaskCloudJobs(state.projectDir, taskId, cloudSolveEvidence, cloudBackend, "mpi-trial");
		this.cloudJobs = new TaskCloudJobs(state.projectDir, taskId, {
			...cloudSolveEvidence,
			cloudMeshJobPackage: this.execution.cloudMeshJobPackage.bind(this.execution),
			checkCloudMeshJobSource: async (fingerprint, signal, jobId, revision) => {
				await this.store.verifyEvidence(signal);
				await this.execution.checkCloudMeshJobSource(fingerprint, signal, jobId, revision);
			},
			checkCloudResidentReceipt: async (raw, fingerprint, expected, signal) => {
				await this.store.verifyEvidence(signal);
				return this.execution.checkCloudResidentReceipt(raw, fingerprint, expected, signal);
			},
			checkCloudResidentSource: async (fingerprint, expected, signal, recoveryExport) => {
				await this.store.verifyEvidence(signal);
				await this.execution.checkCloudResidentSource(fingerprint, expected, signal, recoveryExport);
			},
			cloudResidentJobPackage: this.execution.cloudResidentJobPackage.bind(this.execution),
			importCloudResidentJob: async (source, fingerprint, expected, mesh, signal) => {
				await this.store.verifyEvidence(signal);
				return this.execution.importCloudResidentJob(source, fingerprint, expected, mesh, signal);
			},
			importCloudMeshJob: async (source, fingerprint, expected, signal) => {
				await this.store.verifyEvidence(signal);
				const execution = await this.execution.importCloudMeshJob(source, fingerprint, expected, signal);
				const preparation = await this.preparation.acceptReturnedCase(execution);
				if (!preparation) throw new Error("Reopen this task and retrieve the accepted mesh to finish linking its Case.");
				this.analysis.attachReturnedCase(preparation);
				const outstanding = this.meshReturns.request();
				if (outstanding) this.meshReturns.complete(outstanding.id);
				return execution.attemptId;
			},
		}, cloudBackend);
		const readBasis = () => {
			const { setup, setupProblems } = this.setup(true);
			const draft = this.store.get();
			if (!setup || setup.spec.geometry.kind !== "cad" || !draft.model) throw new Error(setupProblems.join(" "));
			const candidate = this.cad.appliedCandidate();
			return { setupFingerprint: setup.hash, specHash: this.state.hash(), sourceSha256: candidate?.sha256 ?? draft.model.sha256,
				workflowRevision: draft.revision, geometry: setup.spec.geometry };
		};
		this.preparation = new TaskCasePreparation({ projectDir: state.projectDir, taskId, engine, execution: this.execution,
			onProgress, readBasis, verifyEvidence: signal => this.store.verifyEvidence(signal),
			cad: new CasePreparationCad(this.cad, readBasis), meshRepair: new CasePreparationMesh(state, persistDraft) });
		const analysisBasis = () => {
			const draft = this.store.get();
			if (!draft.model) throw new Error("Select a STEP from the current conversation before starting full analysis.");
			return { sourceFile: draft.model.projectFile, sourceSha256: draft.model.sha256, draftRevision: draft.revision, specHash: state.hash() };
		};
		this.analysis = new TaskAnalysisWorkflow({
			residentOutcomePending: () => this.residentOutcomePending(),
			projectDir: state.projectDir, taskId, readBasis: analysisBasis, setupReady: () => !!this.setup(true).setup,
			geometryDisposition: () => {
				const repair = this.store.get().model?.origin === "gui" ? this.guidedRepair.view() : undefined;
				return repair && (repair.status === "blocked" || repair.status === "decision")
					? { stage: repair.status === "decision" ? "awaiting_cad" : "blocked", message: repair.message } : undefined;
			},
			investigate: async (basis, signal) => {
				const result = await investigateAnalysis({ projectDir: state.projectDir, readBasis: analysisBasis, engine,
					setupProblems: () => this.setup(true).setupProblems, onProgress }, basis, signal);
				if (this.store.get().model?.origin === "gui") await this.guidedRepair.investigate(signal);
				return result;
			},
			preparation: this.preparation, execution: this.execution, checkedMesh: execution => this.checkedMesh(execution),
		});
	}

	private aliasMatches(file: string, baseline: string | undefined, sha256: string | undefined): boolean {
		const alias = this.sourceAlias;
		return !!alias && alias.file === file && alias.baseline === baseline && alias.selected.sha256 === sha256 &&
			inspectedSourceIsCurrent(alias.configured) && inspectedSourceIsCurrent(alias.selected);
	}

	private async verifySourceAlias() {
		const model = this.store.get().model;
		const geometry = draftStep(this.state.draft);
		if (!model || !geometry || (geometry.file === model.projectFile && model.origin !== "gui") ||
			isManagedRepairPath(geometry.file) || this.aliasMatches(geometry.file, model.projectFile, model.sha256)) return;
		const project = this.state.projectDir;
		try {
			const selected = await inspectedSource(projectStepFile(project, model.projectFile));
			const configured = geometry.file === model.projectFile ? selected : await inspectedSource(projectStepFile(project, geometry.file));
			if (selected.sha256 === model.sha256 && configured.sha256 === selected.sha256) {
				this.sourceAlias = { file: geometry.file, baseline: model.projectFile, configured, selected };
			}
		} catch { /* The existing setup mismatch remains visible for missing or changed files. */ }
	}

	nativeSetupActive() {
		const model = this.store.get().model;
		const geometry = draftStep(this.state.draft);
		if (model?.origin !== "gui" || !geometry || this.engineerSetup.usesLocalDraft()) return false;
		const candidate = this.cad.appliedCandidate();
		return geometry.file === model.projectFile || this.aliasMatches(geometry.file, model.projectFile, model.sha256) ||
			(candidate?.file === geometry.file && candidate.sourceFile === model.projectFile);
	}

	private nativeSetupReview() {
		if (!this.nativeSetupActive()) return;
		const model = this.store.get().model!;
		const selectedGeometry = draftStep(this.state.draft)!;
		const candidate = this.cad.appliedCandidate();
		const usingCandidate = candidate?.file === selectedGeometry.file;
		const verifiedSource = this.aliasMatches(selectedGeometry.file, model.projectFile, model.sha256);
		const inspection = verifiedSource ? this.engineerSetup.view()?.inspection : undefined;
		return { ...chatSetupReview(this.state.draft, inspection), usingCandidate, verifiedSource };
	}

	private setup(allowPendingStrict = false): Pick<WorkflowView, "setup" | "setupProblems"> {
		const draft = this.store.get();
		const setupProblems: string[] = [];
		const localGui = draft.model?.origin === "gui";
		const localSetup = localGui || !!this.engineerSetup.modeIntent();
		const native = localGui ? this.nativeSetupReview() : undefined;
		if (native && !native.usingCandidate) {
			if (!native.verifiedSource) setupProblems.push("The draft STEP cannot be verified against the current analysis model.");
			else setupProblems.push(...materialReviewProblems(native));
		} else if (localGui && !native && !this.engineerSetup.confirmed()) {
			setupProblems.push("Complete component materials and thermal conditions below, then click Confirm materials and thermal conditions.");
		}
		if (!draft.model) setupProblems.push(localSetup ? "Choose a project STEP below, or import a model and use it for current analysis." : "Select a STEP from this conversation.");
		else if (draft.model.bytes > CHAT_STEP_MAX_BYTES) setupProblems.push("The selected STEP exceeds the 256 MiB local CAD limit.");
		if (!localSetup && !draft.fields.length && !this.engineerSetup.confirmed()) setupProblems.push("Draft the operating conditions in the conversation.");
		for (const field of localSetup ? [] : draft.fields) {
			if (field.status === "missing") setupProblems.push(`${field.label} needs an input.`);
			if (field.status === "conflict") setupProblems.push(`${field.label} has conflicting inputs.`);
		}
		if (!this.hasRuntime) setupProblems.push("Configure the simulation runtime in Settings.");
		const spec = this.state.spec();
		if (!spec) {
			if (native) setupProblems.push(...this.state.issues().filter(issue => issue.level === "error").map(issue => `${issue.path} ${issue.message}`));
			else if (!localSetup) setupProblems.push("Ask the assistant to prepare the simulation settings from the draft.");
		}
		else {
			if (spec.mechanics || spec.sweep || spec.rve || (spec.physics.time.kind === "transient" && spec.physics.radiation === "fvDOM")) {
				setupProblems.push("This workflow prepares one thermal Case. Transient Cases support thermal-only operation without fvDOM.");
			}
			const candidate = this.cad.appliedCandidate();
			if (spec.geometry.kind !== "cad" || spec.geometry.format !== "step" ||
				(spec.geometry.file !== draft.model?.projectFile && !(candidate?.file === spec.geometry.file && candidate.sourceFile === draft.model?.projectFile) &&
					!this.aliasMatches(spec.geometry.file, draft.model?.projectFile, draft.model?.sha256))) {
				setupProblems.push("The simulation settings must use the selected STEP.");
			}
			if (!allowPendingStrict && spec.geometry.kind === "cad" && isManagedRepairPath(spec.geometry.file) && !candidate?.meshVerified) {
				setupProblems.push("Verify the adopted STEP mesh in the CAD review before preparing a solver case.");
			}
			setupProblems.push(...this.state.issues().filter(issue => issue.level === "error").map(issue => `${issue.path} ${issue.message}`));
		}
		if (!spec || !draft.model || setupProblems.length) return { setupProblems };
		const hash = createHash("sha256")
			.update(JSON.stringify([draft, this.state.hash()]))
			.digest("hex");
		return { setup: { hash, spec }, setupProblems };
	}

	setupReview() { return this.setup(); }
	async refreshedSetupReview() {
		await this.verifySourceAlias();
		const review = this.setupReview();
		if (!review.setup || this.store.get().model?.origin !== "gui") return review;
		const repair = this.guidedRepair.view();
		if (repair?.status === "blocked" || repair?.status === "decision") return { setupProblems: [repair.message] };
		if (!this.guidedMesh.chosen() && !this.chatMeshSelected()) {
			return { setupProblems: ["Choose a mesh resolution for the current settings before confirming mesh preparation. The saved materials and thermal conditions are available for review."] };
		}
		return review;
	}

	async applyChatMaterial(input: ChatMaterialInput, command: string, evidenceId: string) {
		await this.verifySourceAlias();
		const file = this.nativeSetupActive() ? draftStep(this.state.draft)?.file : undefined;
		return this.engineerSetup.applyChatMaterial(input, command, evidenceId, file);
	}

	private chatMeshSelected() {
		const hash = this.state.hash();
		return this.nativeSetupActive() && this.decisions.list().some(entry => entry.stage === "mesh" && entry.kind === "decision" &&
			entry.by === "user" && entry.specHash === hash && (entry.evidence?.includes("mesh-choice") ||
				/^The user (?:chose the mesh '|entered a custom )/.test(entry.summary)));
	}

	private previewChoices(cad = this.cad.view(), models = this.store.listModels()) {
		const selected = this.store.get().model;
		const geometry = this.state.draft.geometry as { kind?: string; file?: unknown } | undefined;
		const configured = geometry?.kind === "cad" && typeof geometry.file === "string" && /\.(step|stp)$/i.test(geometry.file) ? geometry.file : undefined;
		const choices = workflowPreviewChoices(this.state.projectDir, selected, models, configured, this.cad.appliedCandidate(), cad, this.history.records);
		const sewn = this.occtPreprocessing.view(this.modelReview.view()?.identity)?.sewnShell?.model;
		if (sewn?.file && sewn.sha256) choices.push({ file: sewn.file, sha256: sewn.sha256, model: sewn });
		const repair = this.guidedRepair.view();
		for (const pair of repair?.pairs ?? []) choices.push({ file: repair!.sourceFile, sha256: repair!.sourceSha256,
			model: { id: `guided-repair-${pair.id}`, role: "source", name: `Affected components ${pair.a.index + 1} / ${pair.b.index + 1}`,
				file: repair!.sourceFile, sha256: repair!.sourceSha256, focusBodyIndices: [pair.a.index, pair.b.index] } });
		return choices;
	}

	historyEvidenceFile(id: string) { return this.history.evidenceFile(this.state.projectDir, id); }

	private analysisCadExport(): AnalysisCadExport {
		const mesh = this.state.draft.mesh as { pairedReplacement?: unknown; junctionRepairs?: unknown[] } | undefined;
		return mesh?.pairedReplacement ? "paired" : mesh?.junctionRepairs?.length ? "source-only" : "step";
	}

	async cadExportSource(request: CadExportRequest, signal: AbortSignal): Promise<CadExportSource> {
		const projectDir = this.state.projectDir;
		if (request.kind === "sewn-shell") return this.occtPreprocessing.exportSewnShell(request.identity, request.modelId, signal);
		if (request.kind === "candidate") {
			const { basis, selection } = await this.cadPreprocessing.exportPair(request.identity, request.candidateId, request.receiptSha256);
			signal.throwIfAborted();
			return { projectDir, file: basis.sourceFile, sha256: basis.sourceSha256,
				name: this.store.get().model?.name ?? "CAD model", format: request.format, pair: selection, diagnostic: true,
				positiveGapPointsMm: cadGapPoints(basis.spec, basis.sourceSha256) };
		}
		const draft = this.store.get();
		const model = this.previewChoices().find(item => item.model.role === "setup")?.model;
		if (!model || model.id !== request.modelId || draft.revision !== request.revision)
			throw new Error("The current analysis model changed. Reopen CAD export.");
		const original = request.kind === "original";
		const mode = this.analysisCadExport();
		if (!original && mode === "source-only")
			throw new Error("The local patches are applied during mesh preparation. Choose Original STEP or the paired CAD candidate.");
		const spec = this.state.spec();
		const pair = !original && mode === "paired" ? spec?.mesh.pairedReplacement : undefined;
		if (!original && mode === "paired" && !pair) throw new Error("The current repaired CAD settings are incomplete.");
		if (!pair && request.format !== "step") throw new Error("This model has a STEP file. Select STEP for export.");
		const selected = original && draft.model ? { file: draft.model.projectFile, model: { ...model, sha256: draft.model.sha256 } }
			: await this.resolvePreview(model.id, signal);
		const file = projectStepFile(projectDir, selected.file, CHAT_STEP_MAX_BYTES);
		const { sha256 } = await inspectedSource(file, signal);
		if (selected.model.sha256 && selected.model.sha256 !== sha256) throw new Error("The selected STEP changed.");
		return { projectDir, file, sha256, name: original && draft.model ? draft.model.name : model.name, format: request.format,
			...(pair && { pair, pendingPatches: spec!.mesh.junctionRepairs?.map(patch => patch.receiptSha256),
				positiveGapPointsMm: cadGapPoints(spec, sha256) }) };
	}

	async resolvePreview(modelId: string, signal: AbortSignal) {
		const previous = modelId.startsWith("historical-analysis-") ? this.modelHistory.list().find(row => row.model.id === modelId)?.model : undefined;
		const choice = this.previewChoices().find(item => item.model.id === modelId) ??
			(previous?.file && previous.sha256 ? { file: previous.file, sha256: previous.sha256, model: previous } : undefined);
		if (!choice) throw new Error("This STEP is no longer available in the current task. Select a current model.");
		if (choice.attachment) return { file: (await this.store.previewModel(choice.attachment, signal)).projectFile, model: choice.model };
		if (choice.repair) return { file: await this.cad.verifyPreview(choice.repair.planId, choice.repair.candidate, signal), model: choice.model };
		const file = projectStepFile(this.state.projectDir, choice.file);
		if (choice.sha256 && (await inspectedSource(file, signal)).sha256 !== choice.sha256) throw new Error("The STEP changed since it was selected for preview.");
		return { file: choice.file, model: choice.model };
	}

	currentPreviewSource() {
		const model = this.store.get().model;
		const candidate = this.cad.appliedCandidate();
		if (candidate) return { file: candidate.file, sha256: candidate.sha256 };
		if (model) return { file: model.projectFile, sha256: model.sha256 };
		const geometry = this.state.spec()?.geometry;
		return geometry?.kind === "cad" ? { file: geometry.file, sha256: undefined } : undefined;
	}

	/** The workflow state the agent's own ProjectState does not hold, for the stage display. */
	private async checkedMesh(execution: SimulationExecutionReceipt | undefined, preview?: Parameters<typeof caseInputsHash>[2]) {
		if (this.receivingMesh) return undefined;
		const draft = this.store.get();
		return readSavedCheckedMesh(this.state.projectDir, this.taskId, execution, this.state.spec(), draft.revision, draft.model?.sha256, preview);
	}

	async stageExtras(execution?: SimulationExecutionReceipt, cad?: CadRepairView,
		checked?: CheckedMeshReference | null,reviewProgress?:ReviewMeshProgress|null): Promise<Partial<StageInput>> {
		execution ??= await this.currentTaskExecution();
		cad ??= this.cad.view();
		const draft = this.store.get();
		const job = this.cloudJobs.status();
		const mesh = job?.residentMesh;
		const fingerprint = this.setup().setup?.hash;
		const residentCloud = mesh && mesh.specHash === fingerprint && mesh.revision === draft.revision && job &&
			(job.request.kind === "mesh" && job.id === mesh.jobId && job.status === "imported" ||
				job.request.kind === "resident-solve" && job.request.meshJobId === mesh.jobId && job.status !== "imported")
			? { mesh, solve: job.request.kind === "resident-solve" ? job : undefined } : undefined;
		const residentPending = !!residentCloud || this.residentOutcomePending();
		if (!residentPending && checked === undefined) checked = await this.checkedMesh(execution);
		const preparation = residentPending ? undefined : this.preparation.status();
		const returned = this.execution.receivedResult();
		const returnMatchesSetup = !returned || fingerprint === returned.execution.fingerprint;
		const readyCaseId = execution?.stage === "mesh_ready" && returned?.execution.attemptId === execution.attemptId &&
			returnMatchesSetup ? returned.caseId : undefined;
		const currentFingerprint = this.setup(true).setup?.hash;
		const currentExecution = !residentPending && execution?.fingerprint === currentFingerprint ? execution : undefined;
		const currentPreparation = preparation?.setupFingerprint === currentFingerprint ? preparation : undefined;
		const guidedRepair = draft.model?.origin === "gui" ? this.guidedRepair.view() : undefined;
		const run = currentExecution?.run
			? { runId: currentExecution.run!.runId, state: currentExecution.run!.state, checks: currentExecution.verification?.map(({ name, status }) => ({ name, status })) }
			: currentExecution && ["preparing", "starting", "uncertain"].includes(currentExecution.stage) ? { state: currentExecution.stage as "preparing" | "starting" | "uncertain" } : undefined;
		const reviewMesh=residentPending?undefined:reviewProgress===undefined?await this.candidateMesh.reviewProgress(this.modelReview.view()?.identity):reviewProgress??undefined;
		return {
			...(reviewMesh&&{reviewMesh}),
			draftFields: draft.fields,
			...(residentCloud ? { confirmed: true, residentCloud } : {}),
			...(cad && !cad.stale ? { cadStage: cad.stage, cadMessage: cad.problem ?? cad.adoptionProblem }
				: guidedRepair && ["decision", "blocked"].includes(guidedRepair.status) ? { cadStage: "blocked", cadMessage: guidedRepair.message }
				: cad?.stale ? { cadStage: "blocked", cadMessage: cad.stale } : {}),
			...(currentPreparation && ["preparing_case", "mesh_ready"].includes(currentPreparation.stage) || currentExecution && ["mesh_ready", "starting", "running", "verified"].includes(currentExecution.stage) ? { confirmed: true } : {}),
			...(currentPreparation ? { preparation: { stage: currentPreparation.stage, message: currentPreparation.message, meshFailed: !!currentPreparation.meshFailure } } : {}),
			...(currentExecution?.meshFailure ? { meshFailure: `${currentExecution.meshFailure.phase}: ${currentExecution.meshFailure.message}` } : {}),
			...(residentPending ? { meshed: false, meshFailure: undefined, run: undefined }
				: !returnMatchesSetup ? { meshed: false } : currentExecution?.mesh?.checkMeshPassed ? { meshed: true } : {}),
			...(!residentPending && (checked || readyCaseId) ? { savedMeshCaseId: checked?.caseId ?? readyCaseId } : {}),
			...(run ? { run } : {}),
		};
	}

	private meshReturnView(review: Pick<WorkflowView, "setup">): WorkflowView["meshReturn"] {
		const attemptId = this.execution.receivableAttempt();
		const spec = review.setup?.spec;
		if (!attemptId || !spec || spec.geometry.kind !== "cad" || spec.fluidDomain?.kind !== "coverPlate" ||
			spec.runtime.distribution !== "esi" || spec.runtime.version !== "v2512") return;
		const request = this.meshReturns.request();
		const candidateIds = listProjectCases(this.state.projectDir, 0, 200).cases
			.filter(item => item.status === "meshed" && existsSync(join(this.state.projectDir, "cases", item.caseId, ".thermal", "mesh-trial.json")))
			.map(item => item.caseId);
		return { attemptId, candidateIds, verifying: !!this.receivingMesh, ...(request?.attemptId === attemptId && request.fingerprint === review.setup?.hash && { requestId: request.id }) };
	}

	cancelMeshReturn(): void {
		this.receivingMesh?.abort();
		const request = this.meshReturns.request();
		if (request) this.meshReturns.complete(request.id);
	}

	async stopActiveMeshReturn(): Promise<void> {
		this.closingMeshReturn = true;
		this.occtPreprocessing.cancel();
		await this.interfaceRepair.close();
		await this.cadPreprocessing.close();
		this.receivingMesh?.abort();
		await this.meshReturnOperation?.catch(() => undefined);
	}

	hasMeshReturn(): boolean { return !!this.meshReturns.request(); }

	async resumeMeshReturn(): Promise<MeshConfirmationResult | undefined> {
		const request = this.meshReturns.request();
		if (!request || this.receivingMesh) return;
		const draft = this.store.get();
		if (draft.revision !== request.revision || this.setup().setup?.hash !== request.fingerprint ||
			this.execution.receivableAttempt() !== request.attemptId) {
			this.meshReturns.complete(request.id);
			return;
		}
		try {
			const caseId = this.meshReturns.candidate(request.id);
			if (caseId) return await this.receiveMesh(request.fingerprint, request.attemptId, caseId);
		} catch (error) {
			if (this.closingMeshReturn) return;
			this.meshReturns.complete(request.id);
			throw error;
		}
	}

	async recoveredMeshReturn(): Promise<MeshConfirmationResult | undefined> {
		const result = this.execution.receivedResult();
		if (!result) return;
		const current = await this.execution.status();
		const prep = current?.stage === "mesh_ready" ? await this.preparation.acceptReturnedCase(current) : undefined;
		if (current?.stage === "mesh_ready" && !prep) return;
		if (prep) this.analysis.attachReturnedCase(prep);
		return { execution: result.execution, preparation: prep, returnedCaseId: result.caseId };
	}

	private receiveMesh(fingerprint: string, attemptId: string, candidate: string): Promise<MeshConfirmationResult> {
		if (this.closingMeshReturn || this.receivingMesh || this.preparation.busy || this.analysis.busy) throw new Error("A task operation is in progress.");
		const controller = this.receivingMesh = new AbortController();
		const operation = (async () => {
			await this.store.verifyEvidence(controller.signal);
			const execution = await this.execution.receiveMesh(fingerprint, attemptId, candidate, controller.signal);
			const preparation = await this.preparation.acceptReturnedCase(execution);
			const caseId = this.execution.savedCaseId(execution.attemptId);
			if (!preparation || !caseId) throw new Error("Reopen this task to finish linking its verified mesh.");
			this.analysis.attachReturnedCase(preparation);
			const request = this.meshReturns.request();
			if (request) this.meshReturns.complete(request.id);
			return { execution, preparation, returnedCaseId: caseId };
		})().finally(() => {
			this.receivingMesh = undefined;
			this.meshReturnOperation = undefined;
		});
		this.meshReturnOperation = operation;
		return operation;
	}

	async checkpointBasis(meshSha256: string) {
		const identity = this.modelReview.view()?.identity;
		const selected = await this.candidateMesh.reviewGridView(identity);
		const {setup,setupProblems} = this.setup(true);
		if (selected?.status !== "current" || !selected.selection || selected.selection.meshSha256 !== meshSha256)
			throw new Error("Select the current strictly checked grid before importing its checkpoint.");
		if (!setup) throw new Error(setupProblems.join(" ") || "Complete the thermal settings before importing.");
		return {meshSha256,sourceSha256:selected.selection.sourceSha256,cells:selected.selection.cells,
			title:setup.spec.title,specSha256:createHash("sha256").update(JSON.stringify(setup.spec)).digest("hex")};
	}

	async exportReviewGridColab(home: Home, meshSha256: string, destination: string, runtimeAssetDir: string, checkScope: () => void) {
		const identity = this.modelReview.view()?.identity;
		const getGrid = () => this.candidateMesh.reviewGridView(identity);
		const grid = await getGrid();
		const { setup, setupProblems } = this.setup(true);
		if (!setup) throw new Error(setupProblems.join(" ") || "Complete the thermal settings before exporting.");
		if (grid?.status !== "current" || !grid.selection || grid.selection.meshSha256 !== meshSha256)
			throw new Error("Select the current strictly checked grid before exporting.");
		await this.store.verifyEvidence();
		const selected = grid.selection;
		return exportReviewGridColab({
			home, projectDir: this.state.projectDir, source: selected, spec: setup.spec,
			runtimeAssetDir, destination, interfaceModel: "declared-or-zero-resistance-validation",
		}, async () => {
			checkScope();
			const next = await getGrid();
			if (next?.status !== "current" || next.selection?.meshSha256 !== selected.meshSha256 ||
				next.selection.strictReceiptFile !== selected.strictReceiptFile ||
				this.modelReview.view()?.identity !== identity || this.setup(true).setup?.hash !== setup.hash)
				throw new Error("The thermal settings or selected grid changed during export. Export the current selection again.");
		});
	}

	async exportCloudSolve(destination: string) {
		const { setup, setupProblems } = this.setup();
		if (!setup) throw new Error(setupProblems.join(" "));
		return this.execution.exportCloudSolve(destination, setup.hash);
	}

	async importCloudSolve(source: string) {
		const { setup, setupProblems } = this.setup();
		if (!setup) throw new Error(setupProblems.join(" "));
		return this.execution.importCloudSolve(source, setup.hash);
	}

	cloudJobTarget() { return this.cloudJobs.target(); }
	cloudJobStatus() { return this.cloudJobs.status(); }
	cloudJobActive() { return this.cloudJobs.active(); }
	cloudMpiTrialStatus() { return this.cloudMpiTrials.status(); }
	supportsCloudMpi() { return this.cloudMpiTrials.supportsMpi(); }
	cloudMpiRecommendation(targetId: string, attemptId: string) {
		const { setup, setupProblems } = this.setup();
		if (!setup) throw new Error(setupProblems.join(" "));
		return this.cloudMpiTrials.mpiRecommendation(targetId, attemptId, setup.hash);
	}
	cloudMeshEligibility(): CloudMeshEligibility {
		const { setup, setupProblems } = this.setup();
		if (!setup) return { eligible: false, reason: setupProblems[0] ?? "Review the current simulation setup first." };
		const reason = cloudMeshProblem(setup.spec) ?? this.execution.cloudMeshSourceProblem();
		if (reason) return { eligible: false, reason };
		const cad = this.cad.view();
		if (cad && !cad.stale && !["cancelled", "interrupted", "adopted", "mesh_verified"].includes(cad.stage))
			return { eligible: false, reason: "Resolve the current CAD review before preparing a cloud mesh." };
		if (this.store.get().model?.origin === "gui") {
			const repair = this.guidedRepair.view();
			if (repair && repair.status !== "clear")
				return { eligible: false, reason: repair.message };
			const mesh = this.guidedMesh.view();
			if (mesh.selected?.scheme !== "rectilinear" && !mesh.report?.options.some(option => option.scheme === "rectilinear" && option.available))
				return { eligible: false, reason: "Estimate the current mesh options and choose an available box grid for cloud meshing." };
		} else if (setup.spec.mesh.mesher !== "rectilinear") {
			return { eligible: false, reason: "Choose a native rectilinear box grid before preparing a cloud mesh." };
		}
		return { eligible: true };
	}

	async prepareCloudJob(input: CloudJobRequest) {
		const checked = requestSchema.safeParse(input);
		if (!checked.success) throw new Error("Choose a current setup and valid cloud resource limits.");
		const request = checked.data;
		const { setup, setupProblems } = this.setup();
		if (!setup) throw new Error(setupProblems.join(" "));
		if (request.kind === "mpi-trial") return this.cloudMpiTrials.prepare(request, setup.hash);
		if (request.kind !== "mesh") return this.cloudJobs.prepare(request, setup.hash);
		const current = this.cloudJobs.status();
		const target = this.cloudJobs.target();
		if (!target || target.id !== request.targetId || request.memoryGiB > target.maxMemoryGiB || request.wallMinutes > target.maxWallMinutes)
			throw new Error("Choose the current cloud destination and its available resources.");
		if (current && !["cancelled", "failed", "timed-out", "imported"].includes(current.status) &&
			(current.request.kind !== "mesh" || request.meshOption)) throw new Error("Resolve this task's existing cloud job before preparing another.");
		const eligibility = this.cloudMeshEligibility();
		if (!eligibility.eligible) throw new Error(eligibility.reason);
		if (this.preparation.busy || this.analysis.busy || this.receivingMesh || this.execution.busy)
			throw new Error("Wait for the current task operation.");
		if (request.revision !== this.store.get().revision || request.specHash !== setup.hash ||
			(await this.store.verifyEvidence()).revision !== request.revision || this.setup().setup?.hash !== setup.hash)
			throw new Error("The reviewed inputs changed. Review the current setup before preparing cloud meshing.");
		if (request.meshOption) {
			if (this.store.get().model?.origin !== "gui") throw new Error("This task has no guided box-grid option.");
			const approval = this.analysis.approvalTarget();
			await this.guidedMesh.select(request.meshOption.identity, request.meshOption.optionId, true);
			this.analysis.approvedSetupChange(approval);
		}
		if (this.store.get().model?.origin === "gui") {
			if (!this.guidedRepair.view()) await this.guidedRepair.investigate();
			const repair = this.guidedRepair.view();
			if (repair?.status !== "clear")
				throw new Error(repair?.message ?? "Review the current geometry before cloud meshing.");
		}
		const latest = this.setup().setup;
		if (!latest || latest.spec.mesh.mesher !== "rectilinear") throw new Error("Choose an available native box grid for cloud meshing.");
		const { meshOption, ...selected } = request;
		return this.cloudJobs.prepare({ ...selected, revision: this.store.get().revision, specHash: latest.hash }, latest.hash);
	}
	private cloudOperation(jobId: string) {
		return this.cloudMpiTrials.owns(jobId) ? this.cloudMpiTrials : this.cloudJobs;
	}
	approveCloudJob(approval: CloudJobApproval, validateScope?: () => void) {
		return this.cloudOperation(approval?.jobId).approve(approval, validateScope);
	}
	resumeCloudJob(jobId: string, validateScope?: () => void) { return this.cloudOperation(jobId).resume(jobId, validateScope); }
	reconnectCloudJob(jobId: string) { return this.cloudOperation(jobId).reconnect(jobId); }
	cancelCloudJob(jobId: string) { return this.cloudOperation(jobId).cancel(jobId); }
	retrieveCloudJob(jobId: string) { return this.cloudOperation(jobId).retrieve(jobId); }
	async stopActiveCloudJob() { await Promise.all([this.cloudJobs.stopActive(), this.cloudMpiTrials.stopActive()]); }

	private residentOutcomePending(): boolean {
		return this.cloudJobs.pendingResidentOutcome(this.setup(true).setup?.hash);
	}

	private currentTaskExecution() {
		return this.residentOutcomePending() ? Promise.resolve(undefined) : this.execution.status();
	}

	/** The link the agent's workflow tools use. */
	link(): TaskWorkflowLink {
		return { decisions: this.decisions, stageExtras: () => this.stageExtras(),
			taskId: this.taskId,
			adoptSimplified: (input, ui, signal) => adoptSimplifiedGeometry(input, this.state, this.store, this.attachments, ui, this.decisions, signal),
			verifiedRunId: async () => {
				const current = await this.currentTaskExecution();
				return current?.stage === "verified" ? current.run?.runId : undefined;
			},
			caseId: async () => {
				if (this.residentOutcomePending()) return null;
				const returned = this.execution.receivedResult();
				if (returned && this.setup().setup?.hash !== returned.execution.fingerprint) return undefined;
				return (await this.checkedMesh(this.execution.savedMeshFailure()))?.caseId ?? this.execution.savedCaseId();
			},
			analysis: this.analysis };
	}

	private modelWindow(scope: WorkflowScope, analysis?: AnalysisWorkflowReceipt,
		previews: WorkflowPreviewModel[] = []) {
		const draft = this.store.get();
		const model = draft.model;
		if (!model) return;
		const adopted = this.cad.appliedCandidate();
		const source = { file: adopted?.sourceFile === model.projectFile ? adopted.file : model.projectFile,
			sha256: adopted?.sourceFile === model.projectFile ? adopted.sha256 : model.sha256, revision: draft.revision };
		const record = this.execution.modelWindowRecord();
		const mesh = meshWindowSummary(scope, source, this.setup(true).setup, record, this.residentOutcomePending(), this.cloudJobs.status()?.residentMesh, !!this.receivingMesh);
		const preview = previews.find(row => row.role === "setup" && row.file === source.file && row.sha256 === source.sha256);
		const nativeReview = this.modelReview.view();
		const occt = nativeReview?.sourceSha256 === source.sha256 && nativeReview.geometryFile === source.file
			? this.occtPreprocessing.view(nativeReview.identity) : undefined;
		const problems = [...occt?.inspection?.problems ?? [], ...occt?.inventory?.problems ?? [], ...occt?.gaps?.problems ?? []];
		const merged = new Map(modelWindowCad(source, this.guidedRepair.view(), analysis).map(problem => [problem.id, problem]));
		for (const problem of problems) merged.set(problem.id, problem);
		return { source, scope, cad: [...merged.values()], mesh, preview };
	}

	async previewMeshWindow(scope: WorkflowScope, identity: string, signal: AbortSignal, selection?: HistoricalMeshSelection) {
		const current = this.modelWindow(scope);
		const record = this.execution.modelWindowRecord();
		if (current?.mesh.identity !== identity || !record) throw new Error("The mesh preview request no longer matches the current task and setup.");
		const result = await loadModelWindowMesh(this.state.projectDir, current.source, current.mesh, record, signal, selection, this.meshValidationCache);
		if (this.modelWindow(scope)?.mesh.identity !== identity) throw new Error("The selected model, setup or mesh attempt changed during preview.");
		return result;
	}

	/** A saved Case can be displayed for the same STEP and exact spec after a draft metadata change. */
	private viewportBasis() {
		const record = this.execution.modelWindowRecord();
		const spec = this.state.spec();
		const model = this.currentPreviewSource();
		if (!record || spec?.geometry.kind !== "cad" || !model?.sha256 || record.specHash !== jsonHash(spec) ||
			(record.sourceSha256 !== undefined && record.sourceSha256 !== model.sha256) ||
			(spec.geometry.file !== model.file && !this.aliasMatches(spec.geometry.file, model.file, model.sha256))) return;
		return { record, source: { file: spec.geometry.file, sha256: model.sha256 } };
	}

	async confirmViewport(artifact: WorkflowViewportArtifact, signal?: AbortSignal, preview?: Parameters<typeof caseInputsHash>[2]) {
		await this.verifySourceAlias();
		const execution = await this.currentTaskExecution();
		const saved = artifact.kind === "checked-mesh" ? await this.checkedMesh(execution, preview) : undefined;
		const basis = this.viewportBasis();
		const current = viewportArtifact(basis?.record.fingerprint, execution, saved);
		if (!execution || !basis || !current || workflowArtifactKey(current) !== workflowArtifactKey(artifact))
			throw new Error("The selected artifact no longer matches the current verified workflow.");
		const step = await inspectedSource(projectStepFile(this.state.projectDir, basis.source.file), signal);
		const latest = this.viewportBasis();
		if (step.sha256 !== basis.source.sha256 || latest?.source.sha256 !== step.sha256 ||
			latest.record.attemptId !== basis.record.attemptId || latest.record.stage !== basis.record.stage ||
			latest.record.specHash !== basis.record.specHash)
			throw new Error("The STEP or settings changed before the preview could be read.");
		return { ...basis, execution };
	}

	async readViewportMesh(artifact: Exclude<WorkflowViewportArtifact, { kind: "result" }>, signal: AbortSignal, selection?: HistoricalMeshSelection) {
		const { record } = await this.confirmViewport(artifact, signal);
		const caseId = artifact.kind === "mesh" ? record.caseName : artifact.caseId;
		const caseDir = join(this.state.projectDir, "cases", caseId);
		const sealed = artifact.kind === "mesh";
		if (sealed && (!record.mesh || !record.meshHash || !record.inputsHash ||
			readNativeJson(join(caseDir, ".thermal", "case.json")).hash !== record.caseHash))
			throw new Error("The strict mesh is missing its original Case seals.");
		const { topology, cells, preview, verification } = await readStrictWorkflowMesh(caseDir, signal,
			sealed ? { mesh: record.mesh!, meshHash: record.meshHash! } : undefined, selection, this.meshValidationCache);
		if (sealed && await caseInputsHash(caseDir, signal, verification) !== record.inputsHash)
			throw new Error("The native mesh differs from the accepted Case inputs.");
		await this.confirmViewport(artifact, signal, verification);
		return { caseId, topology, cells, preview };
	}

	async verifyViewportRun(artifact: Extract<WorkflowViewportArtifact, { kind: "result" }>) {
		const { record, execution } = await this.confirmViewport(artifact);
		const evidence = this.execution.verifiedReportSource(artifact.attemptId, artifact.fingerprint);
		if (!record.inputsHash || await caseInputsHash(join(this.state.projectDir, "cases", record.caseName)) !== record.inputsHash)
			throw new Error("The saved Case inputs differ from the verified solver inputs.");
		return { execution, evidence };
	}

	readHistoricalSection(reader: HistoricalSectionReader, scope: WorkflowScope, runId: string, request: HistoricalSectionRequest, signal: AbortSignal) {
		return this.execution.readHistoricalSection(reader, scope, runId, request, signal);
	}

	previewHistoricalMesh(scope: WorkflowScope, runId: string, signal: AbortSignal, selection?: HistoricalMeshSelection) {
		return this.execution.previewHistoricalMesh(scope, runId, signal, selection);
	}

	diagnoseCurrentCase(attemptId?: string): OpenFoamDiagnosis | undefined {
		const record = this.execution.modelWindowRecord();
		if (!record || attemptId !== undefined && record.attemptId !== attemptId || !record.caseHash ||
			!["failed", "uncertain"].includes(record.stage)) return;
		const report = diagnoseOpenFoamCase({ projectDir: this.state.projectDir, caseDir: join(this.state.projectDir, "cases", record.caseName),
			attemptId: record.attemptId, runId: record.runId, expectedCaseHash: record.caseHash, sourceSha256: record.sourceSha256,
			observedStage: record.stage, observedMessage: record.message });
		this.solverDiagnosis = { attemptId: record.attemptId, stage: record.stage, runId: record.runId, message: record.message, report };
		return report;
	}

	private engineeringContactMesh(){
		return engineeringInterfaceMesh(this.state.projectDir,this.execution.modelWindowRecord(),this.state.spec(),this.state.hash());
	}

	async view(scope?: WorkflowScope): Promise<WorkflowView> {
		await this.verifySourceAlias();
		const [models, execution] = await Promise.all([this.store.listModels(), this.currentTaskExecution()]);
		const executing = execution !== undefined && ["preparing", "starting", "running"].includes(execution.stage);
		const diagnosis = this.solverDiagnosis;
		const solverDiagnosis = execution && diagnosis?.attemptId === execution.attemptId && diagnosis.stage === execution.stage &&
			diagnosis.runId === this.execution.modelWindowRecord()?.runId && diagnosis.message === execution.message ? diagnosis.report : undefined;
		const cad = await this.cad.displayRepairStatus(executing);
		const draft = this.store.get();
		const residentPending = this.residentOutcomePending();
		const preparation = residentPending ? undefined : this.preparation.status();
		const review: Pick<WorkflowView, "setup" | "setupProblems"> = (models.length || draft.revision || execution) ? this.setupReview() : { setupProblems: [] };
		const checkedMesh = residentPending ? undefined : await this.checkedMesh(execution);
		const modelReview=this.modelReview.view();
		const candidateMesh=await this.candidateMesh.reviewView(modelReview?.identity);
		const currentReviewGrid=await this.candidateMesh.reviewGridView(modelReview?.identity,candidateMesh);
		const reviewMesh=currentMeshProgress(candidateMesh,currentReviewGrid);
		const stages = await taskStages(this.state, { decisions: this.decisions, taskId: this.taskId,
			stageExtras: () => this.stageExtras(execution, cad, checkedMesh ?? null,reviewMesh??null) });
		this.analysis.captureDiagnostics(preparation, execution);
		const processingHistory = this.history.refresh(this.state.projectDir, this.taskId, draft.model, this.state.spec(),
			this.sessionManager, checkedMesh, this.cad.appliedCandidate()?.sha256);
		const analysis = this.analysis.view(preparation, execution, checkedMesh);
		const previewModels = this.previewChoices(cad, models).map(choice => choice.model);
		const partitionGuidance=modelReview&&await this.partitionGuidance.view({sourceFile:modelReview.geometryFile,sourceSha256:modelReview.sourceSha256,
			spec:review.setup?.spec??this.state.spec(),failures:[{label:"Domain preview",failure:modelReview.domainFailure},
				{label:"Case preparation",failure:preparation?.meshFailure},{label:"Previous mesh route",failure:execution?.meshFailure}]});
		const engineering=this.engineeringContactMesh();
		let cadPreprocessing:WorkflowView["cadPreprocessing"],cadInspectionError:string|undefined;
		if(modelReview)try{cadPreprocessing=await this.cadPreprocessing.view(modelReview.identity,{partition:partitionGuidance});}
		catch(error){cadInspectionError=error instanceof Error?error.message:String(error);}
		return { draft, models, cadPreprocessing, cadInspectionError, occtPreprocessing: this.occtPreprocessing.view(modelReview?.identity), engineeringInterfaceMesh:engineering&&{id:engineering.id,meshSha256:engineering.meshSha256}, partitionGuidance, interfaceRepair:this.interfaceRepair.view(modelReview?.identity), candidateMesh,currentReviewGrid,reviewMesh, modelReview, viewportArtifact: viewportArtifact(this.viewportBasis()?.record.fingerprint, execution, checkedMesh),
			solverDiagnosis, ...(scope && { modelWindow: this.modelWindow(scope, analysis, previewModels),
			historicalMeshRunIds: this.execution.historicalMeshRunIds() }), projectModels: listProjectModels(this.state.projectDir).map(m => ({ file: m.path, name: m.path })), engineerSetup: this.engineerSetup.view(), chatSetupReview: this.nativeSetupReview(), engineerModeIntent: this.engineerSetup.modeIntent(), execution, checkedMesh,
			...(draft.model?.origin === "gui" && { guidedMesh: { ...this.guidedMesh.view(), chatSelected: this.chatMeshSelected(), specHash: this.setup(true).setup?.hash }, guidedRepair: this.guidedRepair.view() }), meshReturn: residentPending ? undefined : this.meshReturnView(review), cad, preparation, stages, analysis, pcurveTrial: this.cad.pcurveTrial(), pcurveFit: this.cad.pcurveFit(),
			processingHistory, previewModels, currentAnalysisModel: previewModels.find(model => model.role === "setup"),
			analysisCadExport: this.analysisCadExport(),
			previousAnalysisModels: this.modelHistory.list(),
			...review, ...(!review.setup && (draft.revision || models.length) && { reviewSpec: this.state.spec() }) };
	}

	async actCad(action: Exclude<CadRepairAction, { kind: "cad-cancel" }>): Promise<void> {
		if (action.kind === "cad-review-candidate") return this.cad.act(action);
		if (action.kind === "cad-prepare-mesh") await this.modelReview.assertReady();
		const analysisId = this.analysis.approvalTarget();
		const continuation = this.preparation.approveCad(action);
		if (continuation) await continuation;
		else await this.cad.act(action);
		if (action.kind === "cad-adopt") {
			this.analysis.approvedSetupChange(analysisId);
			if (this.store.get().model?.origin === "gui") await this.guidedRepair.investigate();
		}
		this.approved(action);
	}

	/** The user's approvals in the workflow card, logged once the app accepted them. */
	private approved(action: WorkflowAction): void {
		const summary: Partial<Record<WorkflowAction["kind"], [StageInput["decisions"][number]["stage"], string]>> = {
			"cad-create-candidate": ["geometry", "The user approved creating the reviewed CAD candidate."],
			"cad-adopt": ["geometry", "The user adopted the CAD candidate."],
			"cad-prepare-mesh": ["mesh", "The user approved the strict mesh check of the adopted CAD."],
			prepare: ["mapping", "The user confirmed the simulation setup in the workflow card."],
			"case-preparation-approve-mesh": ["mesh", "The user approved the proposed mesh retry."],
			"case-mesh-return": ["mesh", "The user approved checking a mesh returned to this task."],
			start: ["solve", "The user started the solver from the workflow card."],
		};
		const entry = summary[action.kind];
		if (!entry) return;
		const id = "planId" in action ? `CAD plan ${action.planId}` : "attemptId" in action ? `attempt ${action.attemptId}` : "id" in action ? `preparation ${action.id}` : undefined;
		const specHash = this.state.hash();
		const evidence = [`spec ${specHash.slice(0, 12)}`, ...(id ? [id] : [])];
		if (action.kind === "case-preparation-approve-mesh" || action.kind === "case-mesh-return") {
			const source = this.cad.appliedCandidate()?.sha256 ?? this.store.get().model?.sha256;
			if (source) evidence.push(`source STEP sha256 ${source}`);
		}
		this.decisions.note({ stage: entry[0], kind: "user-confirmation", by: "user", summary: entry[1], evidence, specHash });
	}

	async inspectStep(action: StepInspectionAction, onProgress?: WorkerRunOptions["onProgress"]) {
		let outcome;
		if (action.kind === "engineer-bind-project") outcome = await this.engineerSetup.bindProject(action.revision, action.file, undefined, onProgress);
		else if (action.kind === "engineer-bind-attachment") outcome = await this.engineerSetup.bindAttachment(action.revision, action.attachmentId, onProgress);
		else {
			if (action.revision !== this.store.get().revision) throw new Error("The STEP selection changed. Refresh before inspection.");
			outcome = await this.engineerSetup.inspect(onProgress);
		}
		if (!outcome?.failure) {
			await this.verifySourceAlias();
			const review = this.modelReview.view();
			if (review) await this.modelReview.inspect(review.identity);
		}
		return outcome;
	}

	async act(action: WorkflowAction): Promise<MeshConfirmationResult | undefined> {
		if (!action || typeof action !== "object") throw new Error("Invalid simulation workflow action.");
		if (action.kind === "cad-occt-cancel") { this.occtPreprocessing.cancel(action.identity); return; }
		if (action.kind === "cad-occt-restore") {
			if (this.preparation.busy || this.execution.busy || this.analysis.busy || this.cloudJobs.blocksLocalPreparation()) {
				throw new Error("Finish the active operation before restoring the original CAD.");
			}
			await this.cad.restoreHealing(action.planId);
			return;
		}
		if (action.kind === "cad-occt-inventory" || action.kind === "cad-occt-inspect" || action.kind === "cad-occt-gaps" ||
			action.kind === "cad-occt-inspect-shell" || action.kind === "cad-occt-sew-shell" ||
			action.kind === "cad-occt-stage-healing" || action.kind === "cad-occt-stage-protected") {
			await this.occtPreprocessing.act(action);
			return;
		}
		if(action.kind==="cad-preprocessing-measure-overlap"){await this.cadPreprocessing.measureOverlap(action.identity,action.issueId);return;}
		if(action.kind==="cad-preprocessing-measure-alert"){await this.cadPreprocessing.measureOverlapAlert(action.identity,action.issueId,action.target);return;}
		if(action.kind==="cad-preprocessing-select"){await this.cadPreprocessing.select(action.identity,action.issueId);return;}
		if(action.kind==="cad-preprocessing-generate"){await this.cadPreprocessing.generate(action.identity,action.issueId);return;}
		if(action.kind==="cad-preprocessing-generate-pair"){await this.cadPreprocessing.generatePair(action.identity,action.issueId);return;}
		if(action.kind==="cad-preprocessing-cancel-pair"){await this.cadPreprocessing.cancelPair(action.identity,action.candidateId);return;}
		if(action.kind==="cad-preprocessing-review"){await this.cadPreprocessing.review(action.identity,action.candidateId);return;}
		if(action.kind==="cad-preprocessing-reject"){await this.cadPreprocessing.reject(action.identity,action.candidateId);return;}
		if(action.kind==="cad-preprocessing-bind"){await this.cadPreprocessing.bind(action.identity,action.candidateId,action.bindingId,action.region);return;}
		if(action.kind==="cad-preprocessing-adopt"||action.kind==="cad-preprocessing-restore-pair"){
			if(this.preparation.busy||this.execution.busy||this.analysis.busy||this.cad.busy||this.cloudJobs.blocksLocalPreparation())throw new Error("Finish the current operation before adopting a local CAD candidate.");
			if(action.kind==="cad-preprocessing-adopt")await this.cadPreprocessing.adopt(action.identity,action.candidateId,action.reviewId);
			else await this.cadPreprocessing.restorePair(action.identity,action.candidateId);
			return;
		}
		if (["prepare", "start", "analysis-start", "case-preparation-approve-mesh", "case-mesh-return", "guided-mesh-select"].includes(action.kind))
			await this.verifySourceAlias();
		if (this.cloudJobs.blocksLocalPreparation() && ["analysis-start", "prepare", "case-preparation-approve-mesh", "case-mesh-return",
			"cad-prepare-mesh", "guided-mesh-select"].includes(action.kind)) throw new Error("Resolve the approved cloud mesh job before starting another mesh operation.");
		if(action.kind==="local-interface-open"){await this.modelReview.candidateBasis(action.identity);return;}
		if(action.kind==="local-interface-run"){
			if (action.proposal?.operation==="refinement" && (this.preparation.busy || this.execution.busy || this.analysis.busy || this.cad.busy || this.cloudJobs.blocksLocalPreparation())) throw new Error("Finish the current operation before changing engineering mesh settings.");
			await this.interfaceRepair.start(action.identity,action.proposal,action.candidateId,action.junctionRunId,action.meshSource);return;
		}
		if(action.kind==="local-interface-apply-contact"){
			if(this.preparation.busy||this.execution.busy||this.analysis.busy||this.cad.busy||this.cloudJobs.blocksLocalPreparation())throw new Error("Finish the current operation before changing contacts.");
			await this.interfaceRepair.applyContact(action.identity,action.id);return;
		}
		if(action.kind==="local-interface-cancel"){this.interfaceRepair.cancel(action.identity,action.id);return;}
		if (action.kind === "candidate-mesh-contact-audit") { await this.candidateMesh.contactAudits.run(action.identity,action.id); return; }
		if (action.kind === "candidate-mesh-contact-audit-cancel") { this.candidateMesh.contactAudits.cancel(action.id); return; }
		if (action.kind === "candidate-mesh-load-contact-audit") throw new Error("Load a source audit through the native picker.");
		if(action.kind==="candidate-mesh-stage-review-grid"){await this.candidateMesh.stageReviewGrid(action.identity,action.id,action.meshSha256);return;}
		if(action.kind==="candidate-mesh-clear-review-grid"){await this.candidateMesh.clearReviewGrid(action.identity);return;}
		if(action.kind==="candidate-mesh-show-evidence")throw new Error("Open candidate evidence through the desktop action.");
		if (action.kind === "candidate-mesh-generate") { await this.candidateMesh.generate(action.identity, action.spacingMm, action.method); return; }
		if (action.kind === "candidate-mesh-check") { await this.candidateMesh.check(action.identity, action.id); return; }
		if (action.kind === "candidate-mesh-cancel") { this.candidateMesh.cancel(action.id); return; }
		if (action.kind === "candidate-mesh-select") throw new Error("Select a candidate folder through the native picker.");
		if (action.kind === "model-review-inspect") { await this.modelReview.inspect(action.identity); return; }
		if (action.kind === "model-review-confirm") { await this.modelReview.confirm(action.identity, action.step); return; }
		if (action.kind === "model-review-edit") {
			if (this.analysis.busy || this.preparation.busy || this.execution.busy || this.cad.busy) throw new Error("Wait for the current operation.");
			await this.modelReview.edit(action.identity, action.edit); return;
		}
		if (action.kind === "engineer-mode-intent") { this.engineerSetup.setModeIntent(action.mode); return; }
		if (isStepInspectionAction(action)) { await this.inspectStep(action); return; }
		if (action.kind === "engineer-save" || action.kind === "engineer-confirm") {
			await this.verifySourceAlias();
			if (this.nativeSetupActive()) throw new Error("The current setup comes from the conversation. Review and confirm those settings in Simulation Setup.");
			await this.engineerSetup.save(action.revision, action.modelSha256, action.input, action.kind === "engineer-confirm"); return;
		}
		if (action.kind === "case-mesh-return-cancel") {
			this.cancelMeshReturn();
			return;
		}
		if (action.kind === "guided-repair-trim") {
			if (this.store.get().model?.origin !== "gui" || this.preparation.busy || this.analysis.busy || this.receivingMesh) throw new Error("Wait for the current task operation.");
			await this.guidedRepair.trim(action.identity, action.pairId, action.retainBodyIndex, action.reviewedImpact);
			return;
		}
		if (action.kind === "guided-mesh-estimate" || action.kind === "guided-mesh-select") {
			const draft = this.store.get(); const review = this.setup(true);
			if (draft.model?.origin !== "gui" || action.revision !== draft.revision || action.specHash !== review.setup?.hash)
				throw new Error("The guided mesh inputs changed. Review the current setup.");
			if (this.preparation.busy || this.analysis.busy || this.receivingMesh) throw new Error("Wait for the current task operation.");
			if (action.kind === "guided-mesh-estimate") await this.guidedMesh.estimate();
			else { await this.guidedMesh.select(action.identity, action.optionId); await this.analysis.start(); }
			return;
		}
		if (action.kind === "analysis-start") {
			await this.analysis.start();
			return;
		}
		if (action.kind === "analysis-cancel") {
			await this.analysis.cancel(action.id);
			this.cancelMeshReturn();
			return;
		}
		if (action.kind === "case-preparation-cancel") {
			this.preparation.cancel(action.id);
			this.cancelMeshReturn();
			return;
		}
		if (action.kind === "reverify-result") {
			await this.execution.reverify(action.attemptId, action.runId);
			return;
		}
		if (action.kind === "stop") {
			await this.execution.stop(action.attemptId);
			return;
		}
		if (action.kind === "solver-diagnose") {
			if (typeof action.attemptId !== "string" || !this.diagnoseCurrentCase(action.attemptId)) {
				throw new Error("Select the current failed OpenFOAM Case to inspect its evidence.");
			}
			return;
		}
		if (action.kind !== "select-model" && action.kind !== "prepare" && action.kind !== "start" && action.kind !== "case-preparation-approve-mesh" && action.kind !== "case-mesh-return" && action.kind !== "solver-precheck") {
			throw new Error("Unknown simulation workflow action.");
		}
		const draft = this.store.get();
		if (action.revision !== draft.revision) throw new Error("The conversation draft changed. Review the current version.");
		if (action.kind === "select-model") {
			const { revision, attachmentId, memberPath } = action;
			await this.store.selectModel({ revision, attachmentId, ...(memberPath === undefined ? {} : { memberPath }) });
			return;
		}
		const { setup, setupProblems } = this.setup();
		if (!setup) throw new Error(setupProblems.join(" "));
		if (action.specHash !== setup.hash) throw new Error("The simulation settings changed. Review the current version.");
		if ((await this.store.verifyEvidence()).revision !== action.revision) throw new Error("The cited inputs changed. Review the current revision.");
		if (action.kind === "solver-precheck") {
			await this.execution.precheck(action.attemptId, setup.hash);
			return;
		}
		if (action.kind === "case-mesh-return") {
			if (action.caseId !== undefined) {
				const isNew = this.execution.receivableAttempt() === action.attemptId;
				const result = await this.receiveMesh(setup.hash, action.attemptId, action.caseId);
				if (isNew) this.approved(action);
				return result;
			}
			if (this.meshReturnView({ setup })?.attemptId !== action.attemptId) throw new Error("A current failed mesh attempt is required.");
			const previous = this.meshReturns.request()?.id;
			const request = this.meshReturns.begin({ revision: draft.revision, fingerprint: setup.hash, attemptId: action.attemptId });
			if (request.id !== previous) this.approved(action);
			return;
		}
		if (action.kind === "start") {
			await this.modelReview.assertReady(action.attemptId);
			this.execution.assertLocalStartAllowed(action.attemptId);
			const returned = this.execution.receivedResult();
			if (returned?.execution.attemptId === action.attemptId &&
				this.preparation.status()?.case?.attemptId !== action.attemptId)
				throw new Error("Finish linking the verified mesh to this task before starting the solver.");
			const result = await this.execution.start(action.attemptId, setup.hash);
			if (result.stage === "running" || result.stage === "starting" || result.stage === "uncertain") {
				this.analysis.solverApproval(action.attemptId, setup.hash);
				this.approved(action);
			}
			return;
		}
		if (action.kind === "prepare" && this.store.get().model?.origin === "gui") {
			if (!this.guidedMesh.chosen() && !this.chatMeshSelected())
				throw new Error("Choose a coarse, medium or fine mesh for the current inputs before preparing it.");
			// Draft edits expire the prior guided assessment. Renew it only after explicit GUI approval.
			if (this.nativeSetupActive() && !this.guidedRepair.view()) await this.guidedRepair.investigate();
			const repair = this.guidedRepair.view();
			if (!repair) throw new Error("Run geometry analysis for the current setup before preparing its mesh.");
			if (repair?.status === "blocked" || repair?.status === "decision") throw new Error(repair.message);
		}
		const analysisId = this.analysis.approvalTarget();
		if (action.kind === "case-preparation-approve-mesh") await this.analysis.status();
		await this.modelReview.assertReady();
		const pending = action.kind === "prepare"
			? this.preparation.approveSetup(setup.hash)
			: this.preparation.approveMeshRepair(setup.hash, action.id, action.sizingScale);
		if (pending) {
			this.approved(action);
			const preparation = await pending;
			if (action.kind === "case-preparation-approve-mesh") this.analysis.approvedSetupChange(analysisId);
			const execution = await this.preparation.confirmedExecution(preparation);
			this.analysis.captureDiagnostics(preparation, execution);
			return execution && { execution, preparation };
		}
		const execution = await this.execution.prepare(setup.hash, undefined, undefined, true);
		this.approved(action);
		return { execution, preparation: this.preparation.offerLocalMeshRetry(execution) };
	}
}
