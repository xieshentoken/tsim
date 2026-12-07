import { CheckpointContourCache } from "./checkpoint-contour-cache.ts";
import { ReviewCheckpointService } from "./review-checkpoint-service.ts";
import { listCheckpoints, openCheckpoint } from "./review-checkpoint-results.ts";
import { inspectedSource, sameInspectedSource } from "../../engine/cad/inspection-cache.ts";
import { changedModelReviewStep, modelReviewFingerprint, nativeActionReviewStep } from "./model-review-navigation.ts";
import { occtReviewTarget } from "../shared/occt-preprocessing.ts";
import { previewCadHealing } from "./simulation-workflow/cad-healing-preview.ts";
import { projectGeometryDirectory, projectStepFile } from "../../engine/cad/project-diagnostics.ts";
import { openModelPeek } from "./model-peek.ts";
import { parseChatMaterial, CHAT_MATERIAL_RECEIPT } from "./engineer-setup/chat-material.ts";
import { materialCommand } from "../shared/chat-commands.ts";
/**
 * One open project: its engine, its Pi session, and the bridge to the window.
 * The agent's UI hooks (spec review, show results) become round trips to the renderer.
 */
import { randomUUID } from "node:crypto";
import { CaseExports, type CaseExportContext } from "./case-exports.ts";
import { CollaborationHost } from "./collaboration/host.ts";
import type { LocalCadHost } from "./collaboration/coordinator.ts";
import { TaskContinuation, type LocalContinuationHost } from "./collaboration/continuation.ts";
import { CollaborationError } from "../../collaboration/contracts.ts";
import { assertContinuationBasis } from "../../collaboration/cad-baseline.ts";
import { canCorrectContinuation } from "../../collaboration/continuation.ts";
import { ChatAttachments } from "./chat-attachments.ts";
import { ConversationSimulation, type MeshConfirmationResult } from "./simulation-workflow/host.ts";
import type { CloudJobBackend } from "./simulation-workflow/cloud-job-backend.ts";
import type { CloudJobApproval, CloudJobRequest, CloudResidentMesh } from "../shared/cloud-job.ts";
import { readLocalCapacity } from "./cloud-jobs/local-capacity.ts";
import type { CloudJobPanelStatus } from "../shared/api.ts";
import type { HistoricalSectionRequest } from "../shared/historical-section.ts";
import { HistoricalSectionReader } from "../../engine/foam/historical-section.ts";
import { cadExportRequest, saveCadExport, type CadExportDialogs } from "./cad-export.ts";
import type { HistoricalMeshSelection } from "../shared/model-window.ts";
import { recordCloudMeshNotice } from "./simulation-workflow/cloud-mesh-notice.ts";
import { recordSolverResult } from "./simulation-workflow/solver-result-notice.ts";
import { recordWorkflowFailure } from "./simulation-workflow/workflow-failure-notice.ts";
import { isStepInspectionAction, type StepInspectionAction } from "../shared/engineer-setup.ts";
import type { WorkspaceActivity, WorkspaceActivitySnapshot } from "../shared/workspace-activity.ts";
import { describeStepInspection } from "./engineer-setup/inspection-progress.ts";
import { readStepInspectionNotices, saveStepInspectionNotice } from "./engineer-setup/inspection-notices.ts";
import { ReportService } from "../../report/service.ts";
import { ReportStore, type ReportEntry } from "../../report/store.ts";
import { deliverMeshFeedback, meshFeedbackMessage, meshReceiptNotice } from "./simulation-workflow/pi-feedback.ts";
import { deliverCadPreprocessingFeedback } from "./simulation-workflow/cad-preprocessing-feedback.ts";
import { cadPreprocessingUi } from "./simulation-workflow/cad-preprocessing-ui.ts";
import type { WorkflowAction, WorkflowPreviewModel, WorkflowScope, WorkflowViewportArtifact } from "../shared/simulation-workflow.ts";
import { workflowArtifactKey } from "../shared/simulation-workflow.ts";
import { AttachmentStore } from "../../agent/attachments/store.ts";
import { ATTACHMENT_MESSAGE_TYPE, attachmentNote, promptHash } from "./attachment-prompt.ts";
import type { ChatAttachmentSend } from "../shared/attachments.ts";
import type { CaseExportCheck, CaseExportOutcome, CaseExportRequest, CaseExportSelection } from "../shared/case-export.ts";
import { deleteProjectEntries } from "./project-deletion.ts";
import { DEFAULT_PROJECT, ProjectSelection } from "./project-selection.ts";
import { ProjectRemoval } from "./project-removal.ts";
import type { ProjectDeleteRequest, ProjectDeleteOutcome } from "../shared/project-delete.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SliceSampler } from "../../engine/slices.ts";
import { FlowSliceSampler } from "../../engine/flow-slices.ts";
import { ViewRequests, type ViewTicket } from "./view-requests.ts";
import { verifyResultView } from "./result-view.ts";
import type { SliceRequest } from "../shared/slices.ts";
import type { FlowSliceRequest } from "../shared/flow-slices.ts";
import { TaskStore } from "../../agent/task-store.ts";
import { ProjectState } from "../../agent/project-state.ts";
import { chatHistory } from "./chat-history.ts";
import { runChatCommand } from "./chat-commands.ts";
import { chatCommand, chatGPTCommand, CHATGPT_COMMAND_HELP, reportCommand } from "../shared/chat-commands.ts";
import { CHAT_REPORT_RECEIPT, runChatReport } from "./chat-report.ts";
import type { ChatGPTConnectionControl } from "../shared/chatgpt-connection-actions.ts";
import type { TaskAction, TaskList } from "../shared/tasks.ts";
import { createThermalAgent } from "../../agent/session.ts";
import { ResearchSettingsStore } from "../../agent/research/settings.ts";
import type { ResearchSettingsInput } from "../shared/research.ts";
import { modelInfo, selectModelConfiguration, sessionModelState } from "../../agent/model-preferences.ts";
import { ProviderModelCatalog, savedCatalogProviders } from "./provider-model-catalog.ts";
import type { ProviderCatalogRefreshResult } from "../shared/provider-model-catalog.ts";
import type { EffortLevel } from "../shared/model-settings.ts";
import type { CaseMeta } from "../../engine/analysis.ts";
import { findGeometryWorker, type WorkerRunOptions } from "../../engine/cad/worker.ts";
import { LocalEngine } from "../../engine/local-engine.ts";
import { CalculixEngine } from "../../engine/calculix/engine.ts";
import { Engines } from "../../engine/engines.ts";
import { quickEstimate } from "../../engine/quick.ts";
import { LIBRARY } from "../../spec/library.ts";
import { FLUID_LIBRARY } from "../../spec/fluid-library.ts";
import { UserLibrary, type UserMaterialInput } from "../../spec/user-library.ts";
import { findCalculix } from "../../engine/runtime.ts";
import { findSpreaderRuntime } from "../../engine/spreader/run.ts";
import { SpreaderStore, type SpreaderFigure } from "../../engine/spreader/store.ts";
import { findRuntime, type RuntimeAdapter } from "../../engine/runtime.ts";
import { StudyRunner } from "../../engine/study.ts";
import { exportSurfaces, previewBundle } from "../../engine/surfaces.ts";
import { ContourViews } from "./contour-views.ts";
import type { ContourSave } from "../shared/contours.ts";
import type { AppUi, MeshDecision, ReviewDecision, ViewRequest } from "../../engine/types.ts";
import { openfoamPathProblem, runtimeStatus, type Home } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import type { MaterialLibraryContents, MaterialSaveOutcome } from "../shared/api.ts";
import type { ModelPreviewMode, AgentEvent, AppStatus, ChatItem, CustomEndpoint, ImportOutcome, MeshRequest, OpenedRun, ProjectContents, ReviewRequest, ToolDetails, ViewPayload } from "../shared/api.ts";
import { meshOutcomeFrom, meshProgressFrom } from "../shared/mesh-progress.ts";
import { importCase, importModel, importProject, isCaseFolder, isProjectFolder, listModels, listRuns } from "../../engine/history.ts";
import type { Study } from "../../engine/study.ts";
import type { Resources } from "./resources.ts";

type Session = Awaited<ReturnType<typeof createThermalAgent>>;
interface OpenProject {
	name: string;
	projectDir: string;
	runtime?: RuntimeAdapter;
	engine?: Engines;
	studies?: StudyRunner;
	store: TaskStore;
}
type OpenedProject = Awaited<ReturnType<import("../shared/api.ts").ThermalApi["openProject"]>>;

export interface WindowSink {
	agentEvent(e: AgentEvent): void;
	reviewRequest(r: ReviewRequest): void;
	meshRequest(r: MeshRequest): void;
	view(v: ViewPayload): void;
	computerUseSelect?(title: string, options: string[], signal?: AbortSignal): Promise<string | undefined>;
	chatGPTConnection?: ChatGPTConnectionControl;
	studyChart?(study: Study): string | undefined;
}

const RUNTIME_VERSION = "v2512";

/** Without credentials Pi puts a placeholder model (provider "unknown") on the session. */
const realModel = <M extends { provider: string }>(m: M | undefined): M | undefined => (m && m.provider !== "unknown" ? m : undefined);

export class AgentHost {
	private readonly home: Home;
	private readonly resources: Resources;
	private readonly sink: WindowSink;
	private readonly checkpoints: ReviewCheckpointService;
	private readonly continuousCheckpoints = new CheckpointContourCache();
	private readonly cloudBackend?: (targetId?: string) => CloudJobBackend | undefined;
	private project = DEFAULT_PROJECT;
	private readonly projectSelection: ProjectSelection;
	private readonly projectRemoval: ProjectRemoval;
	private projectNotice?: string;
	private agent?: Session;
	private workflow?: ConversationSimulation;
	private workflowActionActive = false;
	private workflowActionActivity?: WorkspaceActivity;
	private activeCloudWorkflow?: ConversationSimulation;
	private meshFeedback?: Promise<void>;
	private taskStore?: TaskStore;
	private working = false;
	private changing = false;
	private checkingExports = false;
	private readonly caseExports = new CaseExports(() => this.caseExportContext());
	private readonly documents = new ChatAttachments(() => ({ projectDir: this.projectDir(), taskId: this.taskStore!.active.id }));
	private readonly views = new ViewRequests();
	private readonly contourViews = new ContourViews();
	private readonly slices = new SliceSampler();
	private readonly flowSlices = new FlowSliceSampler();
	private readonly taskContinuation = new TaskContinuation();
	private readonly providerModelCatalog = new ProviderModelCatalog();
	private engine?: Engines;
	private runtime?: RuntimeAdapter;
	private readonly pendingReviews = new Map<string, (d: ReviewDecision) => void>();
	private readonly pendingMeshes = new Map<string, (d: MeshDecision) => void>();
	private studies?: StudyRunner;
	/** What the user did outside the chat since their last message; told to the model with the next one. */
	private appNotes: string[] = [];
	/** The user's materials, in the app folder: one library for all projects. */
	readonly materials: UserLibrary;
	readonly collaboration: CollaborationHost;
	readonly continuation: LocalContinuationHost;

	collaborationCadEngine: LocalCadHost["engine"] = target => {
		this.collaboration.assertCadIdle(target);
		if (!this.engine) throw new Error("CAD inspection is unavailable. Configure the native runtime in ThermalSim.");
		return this.engine;
	};

	constructor(home: Home, resources: Resources, sink: WindowSink, cloudBackend?: (targetId?: string) => CloudJobBackend | undefined, downloadsDir?:string) {
		this.home = home;
		this.resources = resources;
		this.sink = sink;
		this.checkpoints = new ReviewCheckpointService(checkpoint => sink.agentEvent({kind:"reviewGridCheckpoint",project:checkpoint.project,taskId:checkpoint.taskId,checkpoint}), downloadsDir,
			scope => sink.agentEvent({kind:"reviewGridCheckpointStatusChanged", ...scope}));
		this.cloudBackend = cloudBackend;
		this.projectSelection = new ProjectSelection(home);
		this.projectRemoval = new ProjectRemoval(this.projectSelection);
		this.materials = new UserLibrary(join(home.data, "materials.json"));
		this.collaboration = new CollaborationHost(home.root,
			() => this.agent && this.taskStore && { project: this.project, state: this.agent.state, tasks: this.taskStore },
			() => this.operationInProgress() || !!this.engine?.hasActiveRuns() || !!this.studies?.hasActiveStudies());
		const assertReady: LocalContinuationHost["assertReady"] = target => {
			if (this.collaboration.resolve(target).state !== "active") throw new CollaborationError("TARGET_INACTIVE");
			if (this.operationInProgress() || this.engine?.hasActiveRuns() || this.studies?.hasActiveStudies()) throw new CollaborationError("HOST_BUSY");
			if (!this.runtime || !this.engine) throw new Error("Configure the OpenFOAM runtime before continuing a simulation.");
			if (!realModel(this.agent?.session.model)) throw new Error("Select a working model in Settings before continuing.");
		};
		this.continuation = {
			assertReady,
			isActive: this.taskContinuation.isActive,
			start: request => {
				assertReady(request.target);
				let allowCadCorrection = false;
				if (request.previousAttemptId && request.validation.validation.kind === "cad") {
					const prior = request.service.getLocalHistory(request.binding.requestId).continuations.get(request.adoption.resultId);
					if (!canCorrectContinuation(prior) || prior.intent.attemptId !== request.previousAttemptId ||
						prior.intent.adoptionId !== request.adoption.adoptionId) throw new CollaborationError("REVISION_CONFLICT");
					allowCadCorrection = true;
				}
				assertContinuationBasis(this.collaboration.basis(request.target, request.shared), request.adoption.afterFingerprint, allowCadCorrection);
				const { session, state } = this.agent!;
				const tasks = this.taskStore!;
				this.taskContinuation.start(request, {
					session, state, engine: this.engine!,
					checkpointRun: runId => tasks.checkpoint({ draft: state.draft, caseDir: state.caseDir, runId }, request.target.taskId),
					onPromptStarted: text => this.sink.agentEvent({ kind: "user", text }),
					onSettled: () => this.sink.agentEvent({ kind: "settled", aborted: false }),
					notice: text => this.sink.agentEvent({ kind: "notice", text }),
				});
			},
		};
	}

	async restoreProject(): Promise<void> {
		const remembered = this.projectSelection.restore();
		let notice = remembered.notice;
		if (remembered.name && remembered.name !== DEFAULT_PROJECT) {
			try {
				await this.open(remembered.name, true);
				return;
			} catch (error) {
				console.error(`Could not reopen project "${remembered.name}":`, error);
				notice = `Could not reopen project "${remembered.name}". It may be missing or unreadable. Opened default.`;
			}
		}
		await this.open(DEFAULT_PROJECT);
		this.projectNotice = [notice, this.projectNotice].filter(Boolean).join(" ") || undefined;
	}

	open(project: string, existingOnly = false): Promise<OpenedProject> {
		return this.openProject(() => this.projectSelection.resolve(project, existingOnly));
	}

	createProject(name: unknown): Promise<OpenedProject> {
		return this.openProject(() => this.projectSelection.create(name));
	}

	private assertProjectManagementIdle(): void {
		this.assertIdle();
		if (this.engine?.hasActiveRuns() || this.studies?.hasActiveStudies() || this.activeCloudWorkflow ||
			this.workflow?.cloudJobActive() || this.checkpoints.busy || this.cadExportSession || this.caseExports.busy) {
			throw new Error("Finish the current project operation before managing projects.");
		}
	}

	async renameProject(project: string, name: unknown): Promise<OpenedProject> {
		this.assertProjectManagementIdle();
		this.changing = true;
		try {
			const status = await this.status();
			this.projectSelection.rename(project, name);
			return { status: { ...status, projectNames: this.projectSelection.names(status.projects) }, tasks: this.tasks() };
		} finally { this.changing = false; }
	}

	async reviewProjectDeletion(project: string) {
		this.assertProjectManagementIdle();
		this.changing = true;
		try { return await this.projectRemoval.preview(project); }
		finally { this.changing = false; }
	}

	async deleteProject(project: string, token: string, trash: (path: string) => Promise<void>): Promise<OpenedProject & { error?: string }> {
		this.assertProjectManagementIdle();
		this.changing = true;
		const wasCurrent = this.project === project;
		if (wasCurrent) this.checkpoints.suspend();
		try {
			let current = { status: await this.status(), tasks: this.tasks() };
			try {
				await this.projectRemoval.move(project, token, async () => {
					if (project !== this.project) return;
					const candidates = this.projectSelection.list().filter(name => name !== project);
					for (const next of [...new Set([...(candidates.includes(DEFAULT_PROJECT) ? [DEFAULT_PROJECT] : []), ...candidates])]) {
						try { current = await this.openProjectLocked(() => this.projectSelection.resolve(next, true)); return; }
						catch (error) { console.error(`Could not open fallback project "${next}":`, error); }
					}
					const canCreateDefault = project !== DEFAULT_PROJECT && !candidates.includes(DEFAULT_PROJECT) &&
						![project, ...candidates].some(name => this.projectSelection.name(name).toLowerCase() === DEFAULT_PROJECT);
					const suggested = canCreateDefault ? DEFAULT_PROJECT : `project-${randomUUID().slice(0, 8)}`;
					current = await this.openProjectLocked(() => this.projectSelection.create(suggested));
				}, trash);
			} catch (cause) {
				if (wasCurrent && this.project !== project) {
					try { current = await this.openProjectLocked(() => this.projectSelection.resolve(project, true)); }
					catch (error) { console.error("Could not reopen the project after a failed Trash move:", error); }
				}
				return { ...current, error: cause instanceof Error ? cause.message : String(cause) };
			}
			const projects = this.projectSelection.list();
			return { ...current, status: { ...current.status, projects, projectNames: this.projectSelection.names(projects) } };
		} finally {
			if (wasCurrent && this.project === project) this.checkpoints.activate(this.projectDir());
			this.changing = false;
		}
	}

	private async openProject(resolveProject: () => { name: string; projectDir: string }): Promise<OpenedProject> {
		this.assertIdle();
		if (this.engine?.hasActiveRuns() || this.studies?.hasActiveStudies()) {
			throw new Error("Stop active calculations and studies before switching projects.");
		}
		this.changing = true;
		try { return await this.openProjectLocked(resolveProject); }
		finally { this.changing = false; }
	}

	private async openProjectLocked(resolveProject: () => { name: string; projectDir: string }): Promise<OpenedProject> {
		const { name, projectDir } = resolveProject();
		this.checkpointTask();

		const runtime = findRuntime(this.home);
		const geometry = findGeometryWorker(this.home, this.resources.geometryWorker);
		// The speed benchmark is per computer, so it lives in the home's data folder, not the project.
		const calibrationFile = join(this.home.data, "calibration.json");
		let engine: Engines | undefined;
		if (runtime) {
			const openfoam = new LocalEngine({ projectDir, runtime, geometry, calibrationFile });
			const calculix = new CalculixEngine({ projectDir, runtime: findCalculix(this.home), timing: () => openfoam.timing(), machine: () => openfoam.machine() });
			engine = new Engines(projectDir, openfoam, calculix);
		}

		const studies = engine ? new StudyRunner(engine, projectDir) : undefined;
		const store = new TaskStore(projectDir);
		const opened = await this.activateTask(store.active.id, { name, projectDir, runtime, engine, studies, store });
		this.projectNotice = undefined;
		try { this.projectSelection.remember(name); }
		catch (error) {
			console.error(`Could not remember project "${name}":`, error);
			this.projectNotice = `Project "${name}" is open, but it could not be saved as your startup project.`;
		}
		return { ...opened, status: { ...opened.status, projectNotice: this.projectNotice } };
	}

	private checkpointTask(): void {
		if (this.agent && this.taskStore) this.taskStore.checkpoint({ draft: this.agent.state.draft, caseDir: this.agent.state.caseDir, appNotes: this.appNotes });
	}

	private operationInProgress(): boolean {
		return this.working || !!this.taskContinuation.settled() || this.changing || this.checkingExports || this.documents.active ||
			this.views.active || this.pendingReviews.size > 0 || this.pendingMeshes.size > 0 ||
			this.workflowActionActive || !!this.workflow?.execution.busy || !!this.workflow?.preparation.busy || !!this.workflow?.analysis.busy;
	}

	private assertIdle(): void {
		if (this.workflowActionActivity?.kind === "stepInspection") throw new Error("STEP inspection is in progress for this task. Wait for the check to finish.");
		if (this.operationInProgress()) throw new Error("Wait for the current operation or confirmation to finish before switching tasks.");
	}

	workspaceActivity(): WorkspaceActivitySnapshot {
		const active = (): WorkspaceActivity | undefined => {
			if (this.workflowActionActivity?.kind === "stepInspection") return this.workflowActionActivity;
			if (this.pendingReviews.size || this.pendingMeshes.size) return { kind: "approval" };
			if (this.changing) return { kind: "opening" };
			if (this.documents.active) return { kind: "files" };
			if (this.workflowActionActivity) return this.workflowActionActivity;
			if (this.activeCloudWorkflow) return { kind: "cloud" };
			if (this.workflow?.execution.executing) {
				const stage = this.workflow.execution.modelWindowRecord()?.stage;
				return { kind: stage === "preparing" ? "mesh" : stage === "starting" || stage === "running" ? "solver" : "workflow" };
			}
			if (this.engine?.hasActiveRuns?.() || this.studies?.hasActiveStudies()) return { kind: "solver" };
			if (this.workflowActionActive || this.workflow?.preparation.busy || this.workflow?.analysis.busy || this.checkingExports ||
				this.taskContinuation.settled()) return { kind: "workflow" };
			if (this.working) return { kind: "agent" };
			if (this.views.active) return { kind: "preview" };
			try { return this.workflow?.cloudJobActive() ? { kind: "cloud" } : undefined; }
			catch { return undefined; } // Malformed cloud receipts are reported by the cloud workflow itself.
		};
		return { project: this.project, taskId: this.taskStore?.active.id, activity: active() };
	}

	private publishWorkspaceActivity() {
		this.sink.agentEvent({ kind: "workspaceActivity", snapshot: this.workspaceActivity() });
	}

	tasks(): TaskList { return this.taskStore!.list(); }

	async taskAction(action: TaskAction): Promise<TaskList> {
		this.assertIdle();
		if (!action || typeof action !== "object") throw new Error("Invalid task action.");
		const store = this.taskStore!;
		this.changing = true;
		try {
			if (action.kind === "rename") store.rename(action.id, action.title);
			else if (action.kind === "archive") store.archive(action.id, action.archived);
			else if (action.kind === "restoreDeleted") store.setDeleted(action.id, false);
			else if (action.kind === "delete") {
				const target = store.get(action.id);
				if (target.id === store.active.id) {
					this.checkpointTask();
					const fallback = store.list().tasks.find(task => task.id !== target.id && !task.archived && !task.deleted);
					await this.activateTask(fallback?.id ?? store.create());
				}
				store.setDeleted(target.id, true);
			}
			else if (action.kind === "create" || action.kind === "switch") {
				if (action.kind === "create" && action.runId && !listRuns(this.projectDir()).some((r) => r.runId === action.runId)) throw new Error("The selected run does not belong to this project.");
				this.checkpointTask();
				const id = action.kind === "create" ? store.create(action.title, action.runId) : action.id;
				if (action.kind === "create" && action.runId && this.engine) {
					const caseDir = this.engine.caseDirOf(action.runId);
					const meta = JSON.parse(readFileSync(join(caseDir, ".thermal", "case.json"), "utf8")) as CaseMeta;
					store.checkpoint({ draft: meta.spec as unknown as Record<string, unknown>, caseDir }, id);
				}
				await this.activateTask(id);
			} else throw new Error("Unknown task action.");
			return store.list();
		} finally { this.changing = false; }
	}

	private activateTask(id: string, target: OpenProject): Promise<OpenedProject>;
	private activateTask(id: string): Promise<void>;
	private async activateTask(id: string, target?: OpenProject): Promise<OpenedProject | void> {
		this.meshWindowPreview?.abort();
		this.domainWindowPreview?.abort();
		this.candidateWindowPreview?.abort();
		this.cadExportSession?.abort();
		this.cadExportFiles.clear();
		void this.historicalSections.close();
		await this.views.cancelModel();
		const store = target?.store ?? this.taskStore!;
		const name = target?.name ?? this.project;
		const projectDir = target?.projectDir ?? this.projectDir();
		const engine = target ? target.engine : this.engine;
		const runtime = target ? target.runtime : this.runtime;
		const studies = target ? target.studies : this.studies;
		const task = store.get(id);
		if (task.deleted) throw new Error("Restore this deleted task before opening it.");
		if (task.archived) throw new Error("Restore this archived task before opening it.");
		const state = new ProjectState(projectDir, RUNTIME_VERSION);
		if (task.draft) state.restoreDraft(task.draft, task.caseDir);
		const taskEngine = engine ?? missingRuntimeEngine(runtimeStatus(this.home).setupCommand);
		const attachments = new AttachmentStore(projectDir, id);
		const sessionManager = store.manager(id);
		const workflow = new ConversationSimulation(state, id, attachments, taskEngine, !!engine, update => {
			const progress = meshProgressFrom({ meshProgress: update });
			if (progress && this.workflow === workflow) this.sink.agentEvent({ kind: "workflowProgress", project: name, taskId: id, progress });
		}, draft => {
			if (this.workflow !== workflow || this.taskStore !== store || store.active.id !== id) throw new Error("Open the original task to adopt its CAD revision.");
			store.checkpoint({ draft, caseDir: state.caseDir, appNotes: this.appNotes }, id);
		}, sessionManager, this.cloudBackend, this.home, this.resources.geometryWorker);
		const machine = engine?.openfoam?.machine();
		const reports = engine ? new ReportService({
			engine, runtime, projectDir, taskId: id,
			app: `ThermalSim ${this.resources.appVersion ?? "(source)"}`,
			machine: machine ? `${machine.cpu}, ${machine.performanceCores} cores, ${machine.memoryGB} GB, ${machine.platform}` : undefined,
			studies, decisions: workflow.decisions, studyChart: this.sink.studyChart,
		}) : undefined;
		workflow.analysis.setReports(reports);
		const next = await createThermalAgent({
			projectDir, agentDir: this.home.agent, skillsDir: this.resources.skills,
			runtimeVersion: RUNTIME_VERSION, engine: taskEngine,
			ui: this.ui(workflow, id), studies, materials: this.materials,
			checkCaseExport: (selection, signal) => this.checkCaseExport(selection, signal, true),
			simulationContinuation: this.taskContinuation.tools,
			attachments, workflowDraft: workflow.store, cadWorkflow: workflow.cad,
			casePreparation: workflow.preparation, workflow: workflow.link(), reports,
			diagnoseCurrentCase: () => this.workflow === workflow ? workflow.diagnoseCurrentCase() : undefined,
			topologyRuntime: { homeRoot: this.home.root, sourceRoot: dirname(this.resources.skills) },
			spreader: { runtime: findSpreaderRuntime(this.home, this.resources.spreaderScript), examplesDir: this.resources.spreaderExamples },
			onTopologyNotice: text => {
				if (this.taskStore === store && store.active.id === id && this.project === name) this.sink.agentEvent({ kind: "notice", text });
			},
			chatGPTConnection: this.sink.chatGPTConnection,
			proposeBrowserStep: instructions => this.collaboration.proposeBrowserStep({ project: name, taskId: id }, instructions),
			computerUse: this.resources.computerUse ? {
				...this.resources.computerUse, homeRoot: this.home.root,
				forbiddenPids: [process.pid],
				onSelect: this.sink.computerUseSelect,
				onNotify: (text) => this.sink.agentEvent({ kind: "notice", text }),
			} : undefined,
			sessionManager, state,
		});
		// The SDK may otherwise enter another request with an already-aborted
		// signal after a UI tool returns. End at the turn boundary, before any
		// provider callback, while preserving its transcript/boundary hook.
		const finishTurn = next.session.agent.finishTurn;
		next.session.agent.finishTurn = async (turn, signal) => {
			const decision = await finishTurn?.(turn, signal);
			return signal?.aborted ? { action: "end" } : decision || undefined;
		};
		let opened: OpenedProject | undefined;
		try {
			if (target) {
				const status = await this.statusFor(next, name, id);
				opened = { status, tasks: store.list() };
			}
			store.activate(id);
		}
		catch (error) { await next.dispose(); throw error; }
		const previous = this.agent;
		const previousWorkflow = this.workflow;
		if (target) {
			this.project = target.name;
			this.runtime = target.runtime;
			this.engine = target.engine;
			this.studies = target.studies;
			this.taskStore = store;
		}
		this.agent = next;
		this.workflow = workflow;
		this.continuousCheckpoints.cancel();
		this.checkpoints.activate(this.projectDir());
		console.info("[CAD interface]", JSON.stringify({ project: name, taskId: id, ...next.cadInterface, skill: next.cadSkill,
			featureTools: next.featureInterface, topologyTools: next.session.getActiveToolNames().filter(tool => tool.includes("topology_")) }));
		this.appNotes = [...(task.appNotes ?? [])];
		if (task.runId) this.appNotes.push(`This task is associated with saved run ${task.runId}. Read its actual result files when needed.`);
		if (task.draft) this.appNotes.push("Task settings were restored. Read get_spec; approval, mesh and resource gates require revalidation before a new solve. Do not replay previous tool calls.");

		let settingsIdentity = [state.hash(), workflow.store.get().revision].join(":");
		const reviewBefore = new Map<string, ReturnType<typeof modelReviewFingerprint>>();
		this.agent.session.subscribe((e) => {
			if (this.agent !== next) return;
			if (e.type === "agent_settled") reviewBefore.clear();
			if (e.type === "tool_execution_start") reviewBefore.set(e.toolCallId, modelReviewFingerprint(state.draft));
			if (e.type === "message_end" || e.type === "agent_settled" || e.type === "compaction_end" || e.type === "thinking_level_changed") {
				this.sink.agentEvent({kind:"modelState", project:this.project, taskId:store.active.id, ...sessionModelState(next.session)});
			}
			if (e.type === "tool_execution_end") {
				this.checkpointTask();
				const before = reviewBefore.get(e.toolCallId);
				reviewBefore.delete(e.toolCallId);
				const currentSettings = [state.hash(), workflow.store.get().revision].join(":");
				if (currentSettings !== settingsIdentity) {
					settingsIdentity = currentSettings;
					this.sink.agentEvent({ kind: "setupChanged", project: name, taskId: id });
				}
				const step = before && changedModelReviewStep(before, modelReviewFingerprint(state.draft));
				const review = step && this.workflow === workflow && workflow.modelReview.view();
				if (review && step) this.sink.agentEvent({ kind: "openModelReview", project: name, taskId: id, identity: review.identity, step });
			}
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") this.sink.agentEvent({ kind: "text", delta: e.assistantMessageEvent.delta });
			else if (e.type === "message_end" && e.message.role === "assistant") {
				// A provider failure (rejected request, bad key, quota) ends the message instead of throwing.
				const m = e.message;
				if (m.stopReason === "error") this.sink.agentEvent({ kind: "error", message: `The AI provider returned an error: ${m.errorMessage ?? "unknown error"}` });
				else this.sink.agentEvent({ kind: "messageEnd" });
			}
			else if (e.type === "tool_execution_start") this.sink.agentEvent({ kind: "toolStart", id: e.toolCallId, name: e.toolName, args: e.args });
			else if (e.type === "tool_execution_update") {
				const progress = meshProgressFrom(e.partialResult?.details);
				if (progress) this.sink.agentEvent({ kind: "meshProgress", id: e.toolCallId, progress });
			}
			else if (e.type === "tool_execution_end") {
				this.sink.agentEvent({ kind: "toolEnd", id: e.toolCallId, name: e.toolName, isError: e.isError,
					summary: resultText(e.result).slice(0, summaryLength(e.toolName)), details: toolDetails(e.toolName, e.result),
					meshOutcome: meshOutcomeFrom(e.toolName, e.result?.details) });
			} else if (e.type === "agent_settled" && !this.taskContinuation.settled() && !this.meshFeedback) {
				this.sink.agentEvent({ kind: "settled", aborted: e.aborted });
			}
		});
		// The previous session is idle. Release it after committing the next one so
		// a failed destination setup leaves the current session usable.
		try {
			await previousWorkflow?.stopActiveCloudJob();
			await previousWorkflow?.analysis.stopActive();
			await previous?.dispose();
		}
		catch (error) { console.error("Could not close the previous task session:", error); }
		void workflow.recoveredMeshReturn().then(result => {
			if (result && this.workflow === workflow) this.reportMeshConfirmation(result);
			return workflow.preparation.resume();
		}).then(() => workflow.analysis.resume()).catch(error => console.error("Could not resume the simulation workflow:", error));
		return opened;
	}

	researchSettings() {
		return new ResearchSettingsStore(join(this.home.agent, "web-research.json")).status();
	}

	saveResearchSettings(settings: ResearchSettingsInput) {
		this.assertIdle();
		return new ResearchSettingsStore(join(this.home.agent, "web-research.json")).save(settings);
	}

	// ------------------------------------------------------------ the user's materials

	materialLibrary(): MaterialLibraryContents {
		return { user: this.materials.list(), builtin: [...LIBRARY, ...FLUID_LIBRARY].map((e) => ({ id: e.id, material: e.material, note: e.note })), file: this.materials.file };
	}

	saveMaterial(entry: UserMaterialInput, acceptWarnings: boolean, replaceExisting?: boolean): MaterialSaveOutcome {
		const existed = !!this.materials.get(entry.id);
		const r = this.materials.save(entry, acceptWarnings, replaceExisting);
		if (r.saved) this.appNotes.push(`The user ${existed ? "updated" : "added"} '${entry.id}' (${entry.material.name}) in their material library (lookup_material finds it).`);
		return { saved: r.saved, issues: r.issues };
	}

	deleteMaterial(id: string): void {
		const m = this.materials.get(id);
		if (this.materials.remove(id) && m) this.appNotes.push(`The user deleted '${id}' (${m.material.name}) from their material library; specs that already use it keep their copy.`);
	}

	private ui(ownerWorkflow?: ConversationSimulation, ownerTaskId?: string): AppUi {
		return {
			cadPreprocessing: cadPreprocessingUi(() => ({ workflow: this.workflow, taskId: this.taskStore?.active.id,
				project: this.project, projectDir: this.projectDir() }), event => this.sink.agentEvent(event), ownerWorkflow, ownerTaskId),
			inspectSelectedModelGeometry: async (file, signal) => {
				const workflow = this.workflow, taskId = this.taskStore?.active.id;
				if (!workflow || !taskId) return undefined;
				await workflow.refreshedSetupReview();
				signal?.throwIfAborted();
				if (this.workflow !== workflow || this.taskStore?.active.id !== taskId) throw new Error("The selected task changed before the native geometry inspection.");
				const before = workflow.modelReview.view();
				const report = await workflow.modelReview.inspectCurrent(file, signal);
				if (!report) return undefined;
				signal?.throwIfAborted();
				if (this.workflow !== workflow || this.taskStore?.active.id !== taskId) throw new Error("The selected task changed during the native geometry inspection.");
				const review = workflow.modelReview.view();
				if (!review || !before || review.identity !== before.identity) throw new Error("The selected model changed during the native geometry inspection.");
				this.sink.agentEvent({ kind: "openModelReview", project: this.project, taskId, identity: review.identity, step: "inspection" });
				return report;
			},
			proposeInterfaceRepair: async proposal => {
				const workflow=this.workflow, taskId=this.taskStore?.active.id, review=workflow?.modelReview.view();
				if(!workflow||!taskId||!review)throw new Error("Open a STEP in the current desktop task.");
				await workflow.interfaceRepair.propose(review.identity,proposal);
				if(this.workflow!==workflow||this.taskStore?.active.id!==taskId||workflow.modelReview.view()?.identity!==review.identity)throw new Error("The active model changed.");
				const step=proposal.operation==="junction"?"inspection":proposal.operation==="contacts"?"interfaces":"mesh";
				this.sink.agentEvent({kind:"setupChanged",project:this.project,taskId});
				this.sink.agentEvent({kind:"openModelReview",project:this.project,taskId,identity:review.identity,step,targetId:"local-interface"});
				return {identity:review.identity,step};
			},
			openWorkflowModelReview: async request => {
				const workflow = this.workflow, taskId = this.taskStore?.active.id;
				if (!workflow || !taskId) return undefined;
				const review = workflow.modelReview.view();
				if (!review) return undefined;
				if (request.identity !== undefined && request.identity !== review.identity) throw new Error("The model review changed. Read the current task review before requesting navigation.");
				const source = await inspectedSource(projectStepFile(this.projectDir(), review.geometryFile));
				if (source.sha256 !== review.sourceSha256 || this.workflow !== workflow || this.taskStore?.active.id !== taskId ||
					workflow.modelReview.view()?.identity !== review.identity) throw new Error("The selected STEP or task changed before opening its model review.");
				const step = review.steps.find(row => row.step === request.step);
				if (!step) throw new Error("Unknown native model review stage.");
				const cadTarget = request.step === "inspection" ? occtReviewTarget(request.targetId) : undefined;
				if (cadTarget?.bodyIndex !== undefined) {
					const inventory = workflow.occtPreprocessing.view(review.identity)?.inventory;
					if (!inventory?.complete || !inventory.bodies.some(body => body.index === cadTarget.bodyIndex)) {
						throw new Error("Read the current CAD assembly inventory before prefilling a source body.");
					}
				}
				this.sink.agentEvent({ kind: "openModelReview", project: this.project, taskId, identity: review.identity,
					step: request.step, ...(request.targetId && { targetId: request.targetId }) });
				return { identity: review.identity, step: request.step, ...(request.targetId && { targetId: request.targetId }),
					available: step.status !== "blocked" && step.status !== "unavailable", problems: step.status === "blocked" || step.status === "unavailable" ? [step.message] : [] };
			},
			openWorkflowSetupReview: async () => {
				const workflow = this.workflow;
				const taskId = this.taskStore?.active.id;
				if (!workflow || !taskId || (!workflow.store.get().revision && !workflow.store.listModels().length)) return undefined;
				const review = await workflow.refreshedSetupReview();
				this.sink.agentEvent({ kind: "openSetupReview", project: this.project, taskId });
				return { available: !!review.setup, problems: review.setupProblems };
			},
			reviewSpec: (spec, summary) =>
				new Promise<ReviewDecision>((resolve) => {
					const id = randomUUID();
					this.pendingReviews.set(id, resolve);
					this.sink.reviewRequest({ id, spec, summary });
				}),
			reviewGeometry: (geometryTitle, summary) =>
				new Promise<ReviewDecision>((resolve) => {
					const id = randomUUID();
					this.pendingReviews.set(id, resolve);
					this.sink.reviewRequest({ id, geometryTitle, summary });
				}),
			showView: (request) => this.showRun(request.runId, request, undefined, true),
			showGeometry: async (file) => { await this.previewModel(file); },
			chooseMesh: (report, summary) =>
				new Promise<MeshDecision>((resolve) => {
					const id = randomUUID();
					this.pendingMeshes.set(id, resolve);
					this.sink.meshRequest({ id, report, summary });
				}),
		};
	}

	private selectedViewScope(selected: boolean): WorkflowScope | undefined {
		const taskId = this.taskStore?.active.id;
		return selected && taskId ? { project: this.project, taskId } : undefined;
	}

	/** The model in a STEP file, without changing the simulation setup or result. */
	async previewModel(path: string, manual: ModelPreviewMode = false): Promise<void | "external"> {
		if (this.changing) throw new Error("Wait for the task to finish opening.");
		const ticket = this.views.begin("model");
		try {
			if (manual === true && await this.previewOutsideDuringTask(path, this.workflow, ticket)) return "external";
			await this.renderModel(path, ticket, undefined, this.selectedViewScope(manual === "selected"), manual === "fallback", manual === "selected", manual === "fallback");
		} catch (error) { if (ticket.current()) throw error; }
		finally { ticket.finish(); }
	}

	async previewWorkflowModel(scope: WorkflowScope, modelId: string, manual?: ModelPreviewMode): Promise<void | "external"> {
		if (this.changing) throw new Error("Wait for the task to finish opening.");
		const workflow = this.scopedWorkflow(scope);
		if (typeof modelId !== "string" || modelId.length > 4096) throw new Error("Invalid STEP preview selection.");
		const startedDuringTask = manual === true && this.taskExecuting();
		const ticket = this.views.begin("model", false);
		try {
			const { file, model } = await workflow.resolvePreview(modelId, ticket.signal);
			if (manual === true && await this.previewOutsideDuringTask(file, workflow, ticket, startedDuringTask || this.taskExecuting()))
				return "external";
			if (ticket.current() && this.workflow === workflow && !this.changing) await this.renderModel(file, ticket, model, scope,
				manual === false || manual === "fallback", manual === "selected", manual === "fallback");
		} catch (error) { if (ticket.current()) throw error; }
		finally { ticket.finish(); }
	}

	private taskExecuting(): boolean {
		if (this.working || !!this.taskContinuation.settled() || this.pendingMeshes.size > 0 || this.pendingReviews.size > 0 ||
			this.workflowActionActive || this.workflow?.execution.executing || this.workflow?.preparation.busy || this.workflow?.analysis.busy ||
			this.engine?.hasActiveRuns?.() || this.studies?.hasActiveStudies()) return true;
		const status = this.workflow?.cloudJobStatus()?.status;
		return !!status && ["preparing", "awaiting-approval", "uploading", "queued", "running", "cancelling", "downloading"].includes(status);
	}

	private async previewOutsideDuringTask(path: string, workflow: ConversationSimulation | undefined, ticket: ViewTicket, wasActive = this.taskExecuting()) {
		if (!wasActive) return false;
		const projectDir = this.projectDir();
		const owner = this.taskStore?.active.id;
		const file = projectStepFile(projectDir, path);
		const source = workflow?.currentPreviewSource();
		const sameModel = source?.sha256 ? (await inspectedSource(file, ticket.signal)).sha256 === source.sha256 : path === source?.file;
		if (this.changing || this.workflow !== workflow || this.projectDir() !== projectDir || this.taskStore?.active.id !== owner)
			throw new Error("The task changed before the model could be opened.");
		if (sameModel || !ticket.current()) return false;
		await openModelPeek(file);
		return true;
	}

	private async renderModel(path: string, ticket: ViewTicket, workflowModel?: WorkflowPreviewModel, workflowScope?: WorkflowScope, backgroundModel = false, selectedViewport = false, coarseFallback = false): Promise<void> {
		const geometry = !this.engine ? findGeometryWorker(this.home, this.resources.geometryWorker) : undefined;
		if (!this.engine && !geometry) throw new Error("STEP preview needs the application CAD runtime.");
		const selectedFile = workflowModel?.sha256 ? projectStepFile(this.projectDir(), path) : undefined;
		const source = selectedFile ? await inspectedSource(selectedFile, ticket.signal) : undefined;
		if (source && source.sha256 !== workflowModel?.sha256) throw new Error("The STEP changed before its preview was rendered.");
		let previousPhase = "";
		const labels: Record<string, string> = { "step-read": "Reading STEP model (up to 10 min)", "cache-lock": "Waiting for model preparation",
			"cache-read": "Loading prepared model", "cache-write": "Saving prepared model", "model-ready": "Model ready; preparing preview",
			"preview-tessellation": coarseFallback ? "Drawing display-only coarse CAD (up to 4 min)" : "Drawing model (up to 2 min)" };
		const options: WorkerRunOptions = { signal: ticket.signal, timeoutMs: coarseFallback ? 240_000 : 120_000, prepareTimeoutMs: 600_000,
			...(coarseFallback && { previewDetail: "coarse" as const }),
			onProgress: ({ phase }) => {
				if (!ticket.current() || phase === previousPhase) return;
				previousPhase = phase;
				if (labels[phase]) this.sink.agentEvent({ kind: "previewProgress", path, ...(workflowModel ? { modelId: workflowModel.id } : {}), text: labels[phase] });
			},
		};
		const bundle = this.engine ? await this.engine.previewGeometry(path, options)
			: previewBundle(await geometry!.preview(projectStepFile(this.projectDir(), path), projectGeometryDirectory(this.projectDir(), ".thermal/geometry"), options), "geometry");
		if (source && selectedFile && !sameInspectedSource(source, await inspectedSource(selectedFile, ticket.signal)))
			throw new Error("The STEP changed while its preview was rendering.");
		if (!ticket.current()) return;
		this.sink.view({ request: { runId: path, field: "T", display: "surface", markHotspot: false }, bundle, workflowModel, workflowScope, backgroundModel, selectedViewport,
			regionKinds: Object.fromEntries(bundle.patches.map((p) => [p.region, "solid" as const])) });
	}

	/** Cancel only the model-preview worker; existing agent/run operations are independent. */
	cancelModelPreview(): Promise<void> { return this.views.cancelModel(); }

	/** The surface of a case's mesh, so its density can be judged before solving. */
	async previewMesh(runId: string, selectedViewport = false): Promise<void> {
		if (this.changing) throw new Error("Wait for the task to finish opening.");
		const ticket = this.views.begin("mesh");
		const workflowScope = this.selectedViewScope(selectedViewport);
		try {
			if (!this.engine) throw new Error("The engine is not ready.");
			const bundle = await this.engine.previewMesh(this.engine.caseDirOf(runId), { signal: ticket.signal });
			if (!ticket.current()) return;
			this.sink.view({ selectedViewport, workflowScope, request: { runId, field: "T", display: "surface", markHotspot: false }, bundle, regionKinds: Object.fromEntries(bundle.patches.map((p) => [p.region, "solid" as const])) });
		} catch (error) { if (ticket.current()) throw error; }
		finally { ticket.finish(); }
	}

	private async resultView(request: ViewRequest, verified = false): Promise<ViewPayload> {
		const { engine, runtime } = this;
		if (!engine || !runtime) throw new Error("OpenFOAM is not installed.");
		const { runId } = request;
		const project = this.projectDir();
		const caseDir = engine.caseDirOf(runId);
		const meta = JSON.parse(readFileSync(join(caseDir, ".thermal", "case.json"), "utf8")) as CaseMeta;
		const stress = engine.stressRunOf(runId);
		const scratch = verified && !stress ? mkdtempSync(join(caseDir, "VTK-report-")) : undefined;
		const bundle = await (async () => {
			try { return stress ? engine.calculix.surfaces(stress) : await exportSurfaces(runtime, caseDir, meta, scratch && basename(scratch)); }
			finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
		})();
		if (verified && (!bundle.patches.length || !bundle.rangeC.every(Number.isFinite) ||
			!bundle.patches.some(patch => patch.triangles.length && patch.temperatureC.length)))
			throw new Error("No displayable temperature field was exported from the verified run.");
		const flowRegions = stress || bundle.twoD ? [] : meta.plan.regions
			.filter(r => r.kind === "fluid" && existsSync(join(caseDir, bundle.time, r.name, "U")))
			.map(r => r.name);
		verifyResultView(request, bundle, flowRegions);
		const contour = this.contourViews.prepare(project, caseDir, runId, bundle, flowRegions);
		return { request, bundle, contour, flowRegions, regionKinds: Object.fromEntries(meta.plan.regions.map((r) => [r.name, r.kind])) };
	}

	async showRun(runId: string, request: ViewRequest = { runId, field: "T", display: "surface", markHotspot: true }, existingTicket?: ViewTicket, agentRequested = false, selectedViewport = false): Promise<void> {
		if (this.changing) throw new Error("Wait for the task to finish opening.");
		const ticket = existingTicket ?? this.views.begin("result");
		const workflowScope = this.selectedViewScope(selectedViewport);
		try {
			const payload = await this.resultView(request);
			if (!ticket.current()) return;
			this.taskStore?.checkpoint({ runId });
			this.sink.view({ ...payload, agentRequested, selectedViewport, ...(workflowScope && { workflowScope }) });
		} catch (error) { if (ticket.current()) throw error; }
		finally { if (!existingTicket) ticket.finish(); }
	}

	async workflowViewport(scope: WorkflowScope, artifact: WorkflowViewportArtifact, selection?: HistoricalMeshSelection): Promise<{ view: ViewPayload; result?: OpenedRun }> {
		if (!artifact || !["mesh", "checked-mesh", "result"].includes(artifact.kind) ||
			typeof artifact.attemptId !== "string" || typeof artifact.fingerprint !== "string") throw new Error("Invalid verified workflow artifact.");
		const workflow = this.scopedWorkflow(scope);
		if (artifact.kind !== "result") return this.readWorkflowMesh(scope, async (_, signal) => {
			const { caseId, topology, cells, preview } = await workflow.readViewportMesh(artifact, signal, selection);
			return { view: { request: { runId: caseId, field: "T", display: "surface", markHotspot: false },
				bundle: { time: "", twoD: false, patches: [], rangeC: [0, 1], preview: "mesh",
					previewNote: preview.unavailable ?? `${cells.toLocaleString("en")} cells · ${preview.regions?.length ?? 0} regions · OpenFOAM boundary faces` },
				workflowScope: scope, nativeWorkflowMesh: topology,
				workflowMeshPreview: { ...preview, identity: workflowArtifactKey(artifact) }, workflowMeshArtifact: artifact,
				regionKinds: preview.sectionRegionKinds ?? Object.fromEntries((topology ?? []).map(region => [region.region, region.regionKind])) } };
		});
		if (selection !== undefined) throw new Error("A mesh selection cannot be applied to a temperature result.");
		const { runId } = artifact;
		const { execution: receipt, evidence } = await workflow.verifyViewportRun(artifact);
		if (evidence.runId !== runId || this.scopedWorkflow(scope) !== workflow) throw new Error("The verified run changed before preview.");
		const entry = listRuns(this.projectDir()).find(row => row.runId === runId);
		if (!entry || !receipt.run || !receipt.verification || !receipt.metrics) throw new Error("The saved run summary is unavailable.");
		const view = await this.resultView({ runId, field: "T", display: "surface", markHotspot: true }, true);
		const latest = await workflow.verifyViewportRun(artifact);
		if (this.scopedWorkflow(scope) !== workflow ||
			latest.evidence.savedRunSha256 !== evidence.savedRunSha256)
			throw new Error("The verified run changed while loading the result.");
		return { view: { ...view, workflowScope: scope }, result: { title: entry.title, cells: entry.cells,
			status: receipt.run, checks: receipt.verification, metrics: receipt.metrics } };
	}

	async sampleSlice(request: SliceRequest) {
		if (!this.runtime || !this.engine) throw new Error("OpenFOAM is not installed.");
		if (!request || !listRuns(this.projectDir()).some(r=>r.runId===request.runId)) throw new Error("The requested result does not belong to this project.");
		const caseDir=this.engine.caseDirOf(request.runId);
		const meta=JSON.parse(readFileSync(join(caseDir,".thermal","case.json"),"utf8")) as CaseMeta;
		return this.slices.sample(this.runtime,caseDir,join(this.projectDir(),".thermal","viewer-slices"),meta,request);
	}

	async sampleFlowSlice(request: FlowSliceRequest) {
		if (!this.runtime || !this.engine) throw new Error("OpenFOAM is not installed.");
		if (!request || !listRuns(this.projectDir()).some(r=>r.runId===request.runId)) throw new Error("The requested result does not belong to this project.");
		const caseDir=this.engine.caseDirOf(request.runId);
		const meta=JSON.parse(readFileSync(join(caseDir,".thermal","case.json"),"utf8")) as CaseMeta;
		return this.flowSlices.sample(this.runtime,caseDir,join(this.projectDir(),".thermal","viewer-flow-slices"),meta,request);
	}

	saveContourView(request: ContourSave): void {
		if (this.changing) throw new Error("Wait for the project to finish opening.");
		this.contourViews.save(this.projectDir(), request);
	}

	assertContourResult(key: unknown): void {
		if (this.changing) throw new Error("Wait for the project to finish opening.");
		this.contourViews.assertCurrent(this.projectDir(), key);
	}

	respondReview(id: string, decision: ReviewDecision): void {
		if (!decision || (decision.confirmed !== true && (decision.confirmed !== false || typeof decision.feedback !== "string" || decision.feedback.length > 20_000))) {
			throw new Error("Invalid specification review decision.");
		}
		this.pendingReviews.get(id)?.(decision);
		this.pendingReviews.delete(id);
	}

	async respondMesh(id: string, decision: MeshDecision): Promise<void> {
		const resolve = this.pendingMeshes.get(id);
		if (!resolve) throw new Error("This mesh request is no longer waiting for a decision.");
		if ("cancelled" in decision && decision.returnToSetup === true) {
			// Abort sets the SDK signal synchronously. Do not await its idle promise
			// until the pending UI tools are released, or neither side can settle.
			const stopped = this.session().abort();
			this.pendingMeshes.delete(id);
			resolve(decision);
			this.cancelPendingDecisions();
			await stopped;
			return;
		}
		this.pendingMeshes.delete(id);
		resolve(decision);
	}

	chatAttachments(taskId: string) { return this.documents.store(taskId).list(); }
	private scopedWorkflow(scope: WorkflowScope): ConversationSimulation {
		if (!scope || scope.project !== this.project || scope.taskId !== this.taskStore?.active.id || !this.workflow) {
			throw new Error("The simulation workflow belongs to a different task.");
		}
		return this.workflow;
	}

	registryMaterialSetup(scope: WorkflowScope) {
		this.assertIdle();
		const workflow = this.scopedWorkflow(scope);
		if (workflow.nativeSetupActive()) throw new Error("The current setup comes from the conversation. Change its native material mappings in chat.");
		return workflow.engineerSetup;
	}

	candidateMeshEvidence(scope:WorkflowScope,identity:string,id:string,target:"case"|"strict") {
		if(target!=="case"&&target!=="strict")throw new Error("Choose a candidate evidence target.");
		return this.scopedWorkflow(scope).candidateMesh.evidencePath(identity,id,target);
	}

	async loadCandidateContactAudit(scope:WorkflowScope,identity:string,id:string,select:()=>Promise<string|undefined>) {
		this.assertIdle(); const workflow=this.scopedWorkflow(scope); await workflow.modelReview.candidateBasis(identity);
		const file=await select();
		if(file){if(workflow!==this.scopedWorkflow(scope))throw new Error("The selected task changed.");await workflow.candidateMesh.contactAudits.load(identity,id,file);}
		return this.workflowView(scope,workflow);
	}

	async selectCandidateMesh(scope: WorkflowScope, identity: string, select: () => Promise<string | undefined>) {
		this.assertIdle();
		const workflow = this.scopedWorkflow(scope);
		await workflow.modelReview.candidateBasis(identity);
		const folder = await select();
		if (folder) {
			if (workflow !== this.scopedWorkflow(scope)) throw new Error("The selected task changed.");
			await workflow.candidateMesh.select(identity, folder);
		}
		return this.workflowView(scope, workflow);
	}

	simulationWorkflow(scope: WorkflowScope) {
		const workflow = this.scopedWorkflow(scope);
		if (!this.operationInProgress() && workflow.hasMeshReturn()) {
			this.workflowActionActive = true;
			void workflow.resumeMeshReturn().then(result => {
				if (result) this.reportMeshConfirmation(result);
			}).catch(error => {
				this.sink.agentEvent({ kind: "error", message: error instanceof Error ? error.message : String(error) });
				this.sink.agentEvent({ kind: "settled", aborted: false });
			}).finally(() => { this.workflowActionActive = false; });
		}
		return this.workflowView(scope, workflow);
	}

	private meshWindowPreview?: AbortController;
	private cadExportSession?: AbortController;
	private readonly cadExportFiles = new Map<string, string>();
	private domainWindowPreview?: AbortController;
	private candidateWindowPreview?: AbortController;
	private readonly historicalSections = new HistoricalSectionReader();

	async exportCad(scope: WorkflowScope, input: unknown, dialogs: CadExportDialogs) {
		if (this.changing || this.cadExportSession) throw new Error("Wait for the current task or CAD export to finish.");
		const workflow = this.scopedWorkflow(scope);
		const request = cadExportRequest.parse(input);
		const session = new AbortController();
		this.cadExportSession = session;
		const { signal } = session;
		try {
			const saved = await saveCadExport(this.home, this.resources.geometryWorker, () => {
				if (this.changing || this.scopedWorkflow(scope) !== workflow) throw new Error("The active CAD export task changed.");
				signal.throwIfAborted();
				return workflow.cadExportSource(request, signal);
			}, dialogs, signal);
			if (!saved || signal.aborted) return;
			const id = randomUUID();
			this.cadExportFiles.set(id, saved.file);
			return { ...saved, id };
		} catch (error) {
			if (!signal.aborted) throw error;
		} finally {
			if (this.cadExportSession === session) this.cadExportSession = undefined;
		}
	}

	cancelCadExport(scope: WorkflowScope) { this.scopedWorkflow(scope); this.cadExportSession?.abort(); }

	cadExportFile(scope: WorkflowScope, id: string) {
		this.scopedWorkflow(scope);
		const file = this.cadExportFiles.get(id);
		if (!file) throw new Error("This file was not exported in the current task.");
		return file;
	}

	previewInterfaceSurface(scope:WorkflowScope,identity:string,id:string,includeSource=false){
		return this.readWorkflowMesh(scope, async (workflow, signal) => {
			const plan = includeSource ? workflow.cad.view()?.plan : undefined;
			if (plan?.id === id && (plan.strategy === "pcurve-reprojection" || plan.strategy === "protected-healing")) {
				const worker = findGeometryWorker(this.home, this.resources.geometryWorker);
				if (!worker) throw new Error("The local CAD runtime is unavailable for comparison.");
				const preview = await previewCadHealing(this.projectDir(), workflow.cad, workflow.modelReview, worker, identity, id, signal);
				if (preview) return preview;
			}
			return (await workflow.cadPreprocessing.previewPair(identity,id,signal)) ??
				workflow.interfaceRepair.preview(identity,id,signal,includeSource);
		}, "candidateWindowPreview");
	}

	previewCandidateMesh(scope: WorkflowScope, identity: string, id: string, selection?: import("../../engine/foam/candidate-mesh-preview.ts").CandidateSurfaceSelection) {
		return this.readWorkflowMesh(scope, (workflow, signal) => workflow.candidateMesh.preview(identity, id, selection, signal), "candidateWindowPreview");
	}

	cancelCandidateMeshPreview(scope: WorkflowScope) { this.scopedWorkflow(scope); this.candidateWindowPreview?.abort(); }

	previewWorkflowDomains(scope: WorkflowScope, identity: string, diagnostics?: unknown) {
		if (diagnostics !== undefined && diagnostics !== "early" && diagnostics !== "full") throw new Error("Invalid domain diagnostic mode.");
		return this.readWorkflowMesh(scope, (workflow, signal) => workflow.modelReview.preview(identity, signal, diagnostics), "domainWindowPreview");
	}
	cancelWorkflowDomainPreview(scope: WorkflowScope) {
		this.scopedWorkflow(scope);
		this.domainWindowPreview?.abort();
	}

	previewWorkflowMesh(scope: WorkflowScope, identity: string, selection?: HistoricalMeshSelection) {
		if (typeof identity !== "string" || !/^[a-f0-9]{64}$/.test(identity)) throw new Error("Invalid mesh preview identity.");
		return this.readWorkflowMesh(scope, (workflow, signal) => workflow.previewMeshWindow(scope, identity, signal, selection));
	}

	previewHistoricalWorkflowMesh(scope: WorkflowScope, runId: string, selection?: HistoricalMeshSelection) {
		return this.readWorkflowMesh(scope, (workflow, signal) => workflow.previewHistoricalMesh(scope, runId, signal, selection));
	}

	readHistoricalWorkflowSection(scope: WorkflowScope, runId: string, request: HistoricalSectionRequest) {
		return this.readWorkflowMesh(scope, (workflow, signal) => workflow.readHistoricalSection(this.historicalSections, scope, runId, request, signal));
	}

	private async readWorkflowMesh<T>(scope: WorkflowScope, read: (workflow: ConversationSimulation, signal: AbortSignal) => Promise<T>,
		channel: "meshWindowPreview" | "domainWindowPreview" | "candidateWindowPreview" = "meshWindowPreview"): Promise<T> {
		if (this.changing) throw new Error("Wait for the task to finish opening.");
		const workflow = this.scopedWorkflow(scope);
		this[channel]?.abort();
		const controller = this[channel] = new AbortController();
		try {
			const payload = await read(workflow, controller.signal);
			if (this.changing || this.scopedWorkflow(scope) !== workflow) throw new Error("The mesh preview belongs to a different task.");
			controller.signal.throwIfAborted();
			return payload;
		} finally {
			if (this[channel] === controller) this[channel] = undefined;
		}
	}

	cadHistoryEvidenceFile(scope: WorkflowScope, id: string) { return this.scopedWorkflow(scope).historyEvidenceFile(id); }

	checkedCaseFolder(scope: WorkflowScope, id: string) {
		return this.scopedWorkflow(scope).preparation.checkedFolder(id);
	}

	cloudJobStatus(scope: WorkflowScope): CloudJobPanelStatus {
		const workflow = this.scopedWorkflow(scope);
		return { job: workflow.cloudJobStatus(), target: workflow.cloudJobTarget(), mpiTrial: workflow.cloudMpiTrialStatus(),
			mpiAvailable: workflow.supportsCloudMpi(),
			localCapacity: readLocalCapacity(this.projectDir()), meshEligibility: workflow.cloudMeshEligibility() };
	}

	async cloudMpiRecommendation(scope: WorkflowScope, targetId: string, attemptId: string) {
		const workflow = this.scopedWorkflow(scope);
		const result = await workflow.cloudMpiRecommendation(targetId, attemptId);
		if (this.scopedWorkflow(scope) !== workflow) throw new Error("The MPI recommendation belongs to a different task.");
		return result;
	}

	configureCloudJobTarget<T>(scope: WorkflowScope, operation: () => Promise<T>): Promise<T> {
		return this.mutateCloudJob(scope, operation);
	}

	prepareCloudJob(scope: WorkflowScope, request: CloudJobRequest) {
		return this.mutateCloudJob(scope, workflow => workflow.prepareCloudJob(request));
	}

	approveCloudJob(scope: WorkflowScope, approval: CloudJobApproval) {
		return this.mutateCloudJob(scope, workflow => workflow.approveCloudJob(approval, () => { this.scopedWorkflow(scope); }));
	}

	async reconnectCloudJob(scope: WorkflowScope, jobId: string) {
		// Observation may finish after the user switches tasks. Never return it into another task.
		const workflow = this.scopedWorkflow(scope);
		const job = await workflow.reconnectCloudJob(jobId);
		if (this.scopedWorkflow(scope) !== workflow) throw new Error("The cloud job belongs to a different task.");
		this.publishCloudMeshNotice(scope, job.residentMesh);
		return job;
	}

	resumeCloudJob(scope: WorkflowScope, jobId: string) {
		return this.mutateCloudJob(scope, workflow => workflow.resumeCloudJob(jobId, () => { this.scopedWorkflow(scope); }));
	}

	cancelCloudJob(scope: WorkflowScope, jobId: string) {
		const workflow = this.scopedWorkflow(scope);
		if (this.activeCloudWorkflow === workflow) return workflow.cancelCloudJob(jobId);
		return this.mutateCloudJob(scope, workflow => workflow.cancelCloudJob(jobId));
	}

	retrieveCloudJob(scope: WorkflowScope, jobId: string) {
		return this.mutateCloudJob(scope, async workflow => {
			const job = await workflow.retrieveCloudJob(jobId);
			if (this.scopedWorkflow(scope) === workflow) this.publishCloudMeshNotice(scope, job.residentMesh);
			return { job, view: await this.workflowView(scope, workflow) };
		});
	}

	private publishCloudMeshNotice(scope: WorkflowScope, mesh: CloudResidentMesh | undefined): void {
		if (!mesh) return;
		try {
			const item = recordCloudMeshNotice(this.session().sessionManager, mesh);
			if (item) this.sink.agentEvent({ kind: "cloudMeshAcceptance", ...scope, item });
		} catch (error) { console.error("Could not save the cloud mesh acceptance notice:", error); }
	}

	private async mutateCloudJob<T>(scope: WorkflowScope, operation: (workflow: ConversationSimulation) => Promise<T>): Promise<T> {
		this.assertIdle();
		const workflow = this.scopedWorkflow(scope);
		this.workflowActionActive = true;
		this.activeCloudWorkflow = workflow;
		try { return await operation(workflow); }
		finally {
			this.activeCloudWorkflow = undefined;
			this.workflowActionActive = false;
		}
	}

	checkpointStatus(scope:WorkflowScope, mesh?:string) {
		this.scopedWorkflow(scope);
		return this.checkpoints.status(this.projectDir(),scope,mesh);
	}
	async checkpointDestination(scope:WorkflowScope,mesh:string|undefined,reset:boolean,choose:(start:string)=>Promise<string|undefined>) {
		const previous = await this.checkpointStatus(scope,mesh);
		const folder = reset ? undefined : await choose(previous.destination);
		if (!reset && !folder) return;
		this.scopedWorkflow(scope);
		await this.checkpoints.setLocation(this.projectDir(),folder);
		return this.checkpointStatus(scope,mesh);
	}
	async importCheckpoint(scope:WorkflowScope,mesh:string,start:string,choose:(kind:"checkpoint"|"grid",start:string)=>Promise<string|undefined>) {
		const workflow = this.scopedWorkflow(scope), dir = this.projectDir();
		const basis = await workflow.checkpointBasis(mesh);
		const check = async () => {
			const current = await this.scopedWorkflow(scope).checkpointBasis(mesh);
			if (current.specSha256 !== basis.specSha256 || current.sourceSha256 !== basis.sourceSha256)
				throw new Error("The selected grid or thermal settings changed during import.");
		};
		const importedCheckpoint = await this.checkpoints.manual(dir,{...scope,...basis},choose,check,start);
		if (importedCheckpoint) return {...await this.checkpointStatus(scope,mesh), importedCheckpoint};
	}
	async checkpointContinuousSurface(scope:WorkflowScope,id:string) {
		const workflow = this.scopedWorkflow(scope);
		const bundle = await this.continuousCheckpoints.open(this.projectDir(),scope.project,id);
		if (this.scopedWorkflow(scope) !== workflow) throw new Error("The active task changed while preparing the temperature surface.");
		return bundle;
	}
	async openCheckpoint(scope:WorkflowScope,id:string) {
		this.scopedWorkflow(scope);
		const result = await openCheckpoint(this.projectDir(),scope,id);
		this.scopedWorkflow(scope);
		return result;
	}

	async exportReviewGridColab(scope: WorkflowScope, meshSha256: string, assets: string, choose: () => Promise<string | undefined>) {
		this.assertIdle();
		const workflow = this.scopedWorkflow(scope);
		this.workflowActionActive = true;
		try {
			const destination = await choose();
			if (!destination) return;
			this.scopedWorkflow(scope);
			const basis = await workflow.checkpointBasis(meshSha256);
			const exported = await workflow.exportReviewGridColab(this.home, meshSha256, destination, assets, () => {
				if (this.scopedWorkflow(scope) !== workflow) throw new Error("The selected conversation changed during export.");
			});
			await this.checkpoints.bind(this.projectDir(),{...scope,...basis,inputFingerprint:exported.inputFingerprint,specSha256:exported.specSha256,gridArchive:exported.archive,gridArchiveSha256:exported.sha256});
			return exported;
		} finally { this.workflowActionActive = false; }
	}

	async exportCloudSolve(scope: WorkflowScope, choose: () => Promise<string | undefined>) {
		this.assertIdle();
		const workflow = this.scopedWorkflow(scope);
		this.workflowActionActive = true;
		try {
			const destination = await choose();
			if (!destination) return undefined;
			this.scopedWorkflow(scope);
			const result = await workflow.exportCloudSolve(destination);
			return { ...result, path: destination };
		} finally { this.workflowActionActive = false; }
	}

	async importCloudSolve(scope: WorkflowScope, choose: () => Promise<string | undefined>) {
		this.assertIdle();
		const workflow = this.scopedWorkflow(scope);
		this.workflowActionActive = true;
		try {
			const source = await choose();
			if (!source) return undefined;
			this.scopedWorkflow(scope);
			await workflow.importCloudSolve(source);
			return await this.workflowView(scope, workflow);
		} finally { this.workflowActionActive = false; }
	}

	async simulationWorkflowAction(scope: WorkflowScope, action: WorkflowAction) {
		const workflow = this.scopedWorkflow(scope);
		if (isStepInspectionAction(action)) {
			this.assertIdle();
			return this.inspectWorkflowStep(scope, workflow, action);
		}
		if (action?.kind === "cad-cancel") {
			workflow.cad.cancel(action.planId);
			workflow.preparation.cadDismissed(action.planId);
		}
		else if (action?.kind === "case-mesh-return-cancel" || action?.kind === "stop" || action?.kind === "case-preparation-cancel" || action?.kind === "analysis-cancel" || action?.kind === "cad-preprocessing-cancel-pair" || action?.kind === "cad-occt-cancel") await workflow.act(action);
		else {
			this.assertIdle();
			this.workflowActionActive = true;
			this.workflowActionActivity = { kind: ["prepare", "case-preparation-approve-mesh", "case-mesh-return", "cad-prepare-mesh"].includes(action?.kind)
				? "mesh" : action?.kind === "start" ? "solver" : "workflow" };
			try {
				this.publishWorkspaceActivity();
				switch (action?.kind) {
					case "cad-preview":
						if (typeof action.candidate !== "boolean") throw new Error("Choose a version to preview.");
						await this.previewModel(await workflow.cad.verifyPreview(action.planId, action.candidate));
						break;
					case "cad-create-candidate":
					case "cad-adopt":
					case "cad-review-candidate":
					case "cad-prepare-mesh":
						await workflow.actCad(action);
						break;
					default: {
						const result = await workflow.act(action);
						if (result) this.reportMeshConfirmation(result);
					}
				}
			} finally { this.workflowActionActivity = undefined; this.workflowActionActive = false; this.publishWorkspaceActivity(); }
		}
		const view = await this.workflowView(scope, workflow);
		const step = nativeActionReviewStep(action);
		if (step && view.modelReview && this.workflow === workflow) this.sink.agentEvent({ kind: "openModelReview", ...scope, identity: view.modelReview.identity, step, ...(action.kind==="local-interface-open"&&{targetId:"local-interface"}) });
		return view;
	}

	private async inspectWorkflowStep(scope: WorkflowScope, workflow: ConversationSimulation, action: StepInspectionAction) {
		this.workflowActionActive = true;
		this.workflowActionActivity = { kind: "stepInspection", detail: "Preparing the selected STEP" };
		try {
			this.publishWorkspaceActivity();
			let reason: string | undefined;
			let incomplete = false;
			try {
				const outcome = await workflow.inspectStep(action, progress => {
					const detail = describeStepInspection(progress);
					if (!detail || detail === this.workflowActionActivity?.detail) return;
					this.workflowActionActivity = { kind: "stepInspection", detail };
					this.publishWorkspaceActivity();
				});
				incomplete = !!outcome?.incomplete;
				reason = outcome?.failure ?? outcome?.incomplete;
			} catch (error) { reason = error instanceof Error ? error.message : String(error); }
			if (reason) {
				const text = `STEP inspection ${incomplete ? "incomplete" : "failed"}. ${reason}`;
				const item = { kind: "notice", noticeType: "workflowFailure", text, entryId: randomUUID(), timestamp: new Date().toISOString() } as const;
				try { saveStepInspectionNotice(this.projectDir(), scope.taskId, item); }
				catch (error) { console.error("Could not save the STEP inspection failure:", error); }
				this.sink.agentEvent({ kind: "workflowFailure", ...scope, item });
			}
			return { ...await this.workflowView(scope, workflow), ...(reason && { cadInspectionError: reason }) };
		} finally {
			this.workflowActionActivity = undefined;
			this.workflowActionActive = false;
			this.publishWorkspaceActivity();
		}
	}

	private async workflowView(scope: WorkflowScope, workflow: ConversationSimulation) {
		const agent = this.agent;
		const view = await workflow.view(scope);
		if (agent && this.agent === agent && this.workflow === workflow) {
			const cadNotice = await deliverCadPreprocessingFeedback(agent.session, scope.taskId, view.cadPreprocessing?.sourceSha256, view.cadPreprocessing?.feedback);
			if (cadNotice && this.agent === agent && this.workflow === workflow) this.sink.agentEvent({ kind: "notice", text: cadNotice });
			try {
				const failure = recordWorkflowFailure(agent.session, view, view.setup?.hash ?? view.execution?.fingerprint);
				if (failure) this.sink.agentEvent({ kind: "workflowFailure", ...scope, item: failure });
			} catch (error) { console.error("Could not save the workflow failure notice:", error); }
			try {
				const execution = view.execution;
				const savedSpec = execution?.run && (execution.stage === "verified" || execution.stage === "failed")
					? workflow.execution.savedResultSpec(execution.attemptId, execution.run.runId) : undefined;
				const item = recordSolverResult(agent.session.sessionManager, execution, scope, savedSpec);
				if (item) this.sink.agentEvent({ kind: "solverResult", ...scope, item });
			} catch (error) { console.error("Could not save the solver result notice:", error); }
		}
		return view;
	}

	private reportMeshConfirmation(result: MeshConfirmationResult): void {
		const session = this.session();
		const message = meshFeedbackMessage(session, result);
		if (!message) return;
		const reporting = !result.returnedCaseId && !!realModel(session.model);
		this.working = true;
		const notice = () => this.sink.agentEvent({ kind: "meshConfirmation", text: meshReceiptNotice(message.details)!, reporting });
		if (!result.returnedCaseId) notice();
		this.meshFeedback = deliverMeshFeedback(session, message, reporting).then(() => {
			if (result.returnedCaseId) notice();
		}).catch(error => {
			this.sink.agentEvent({ kind: "error", message: `Pi could not explain the mesh receipt: ${error instanceof Error ? error.message : String(error)}` });
		}).finally(() => {
			this.meshFeedback = undefined;
			this.working = false;
			try { this.checkpointTask(); }
			catch (error) { console.error("Could not checkpoint the mesh feedback:", error); }
			this.sink.agentEvent({ kind: "settled", aborted: false });
		});
	}

	importAttachments(taskId: string, paths: string[]) {
		this.assertIdle();
		return this.documents.import(taskId, paths);
	}
	removeAttachment(taskId: string, id: string) {
		this.assertIdle();
		return this.documents.store(taskId).remove(id);
	}

	async prompt(text: string, selection?: ChatAttachmentSend): Promise<void> {
		this.assertIdle();
		if (typeof text !== "string" || text.length > 2_000_000) throw new Error("Invalid message text.");
		if (chatGPTCommand(text)) throw new Error(CHATGPT_COMMAND_HELP);
		if (materialCommand(text)) {
			if (selection) throw new Error("Send attached files separately from local material commands; draft files remain attached.");
			if (!this.workflow || !this.taskStore) throw new Error("Open the local analysis task and select its STEP first.");
			const input = parseChatMaterial(text), taskId = this.taskStore.active.id;
			this.working = true;
			try {
				const evidenceId = randomUUID();
				const message = await this.workflow.applyChatMaterial(input, text.trim(), evidenceId);
				this.session().sessionManager.appendCustomEntry(CHAT_MATERIAL_RECEIPT, { command: text.trim(), message, evidenceId, taskId, modelSha256: input.stepSha256 });
				this.sink.agentEvent({ kind: "user", text: text.trim() });
				this.sink.agentEvent({ kind: "notice", text: message });
				this.sink.agentEvent({ kind: "setupChanged", project: this.project, taskId });
				this.sink.agentEvent({ kind: "openSetupReview", project: this.project, taskId });
				const review = this.workflow.modelReview.view();
				if (review) this.sink.agentEvent({ kind: "openModelReview", project: this.project, taskId, identity: review.identity, step: "domains" });
			} finally { this.working = false; this.checkpointTask(); this.sink.agentEvent({ kind: "settled", aborted: false }); }
			return;
		}
		if (reportCommand(text)) {
			if (selection) throw new Error("Send attached files separately from chat commands.");
			if (!this.workflow) throw new Error("Open the Case's project and conversation first.");
			this.working = true;
			try {
				const entry = await runChatReport(this.workflow, text);
				this.session().sessionManager.appendCustomEntry(CHAT_REPORT_RECEIPT, {
					command: text.trim(), reportId: entry.id, message: `Report “${entry.title}” is ready under Project & results → Results → Reports.`,
				});
			} finally { this.working = false; }
			return;
		}
		const command = chatCommand(text);
		if (command) {
			if (selection) throw new Error("Send attached files separately from chat commands.");
			const session = this.session();
			if (!realModel(session.model)) throw new Error("Choose an AI model in Settings first.");
			this.working = true;
			try {
				await runChatCommand(session, command, () => this.sink.agentEvent({ kind: "user", text: command }));
			} finally { this.working = false; }
			return;
		}
		if (selection && (typeof selection !== "object" || typeof selection.taskId !== "string")) throw new Error("Invalid attachment request.");
		const documents = selection ? this.documents.store(selection.taskId) : undefined;
		const files = selection ? await this.documents.prepare(selection.taskId, selection.ids) : [];
		text = text.trim() || (files.length ? "Please read the attached files and summarise their contents." : "");
		if (!text) throw new Error("Write a message or attach a file first.");
		const session = this.session();
		if (!realModel(session.model)) {
			const message = "No AI model is set up yet. Add an API key or a local model in Settings.";
			if (files.length) throw new Error(message);
			this.sink.agentEvent({ kind: "error", message });
			return;
		}
		this.working = true;
		if (this.taskStore?.active.title === "New task") this.taskStore.rename(this.taskStore.active.id, text.trim().slice(0, 100) || "New task");
		// The model sees what the user did in the app (imports, reopened results) before their words.
		const notes = this.appNotes.splice(0);
		const context = [...notes, ...(files.length ? [attachmentNote(files)] : [])];
		const sent = context.length > 0 ? `${APP_NOTE_OPEN}${context.join(" ")}]\n\n${text}` : text;
		const attached = files.map(file => ({ ...file, status: "sent" as const }));
		let staged = false;
		try {
			// Complete fallible local writes before Pi enters its run preflight callback.
			// Explicit Send authorizes these references; rejected prompts restore pending.
			if (attached.length) {
				session.sessionManager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { hash: promptHash(sent), files: attached });
				documents!.markSent(selection!.ids);
				staged = true;
			}
			await session.prompt(sent, { ...(files.length ? { expandPromptTemplates: false } : {}), preflightResult: disposition => {
				if (disposition !== "started") return;
				this.sink.agentEvent({ kind: "user", text, ...(attached.length ? { attachments: attached } : {}) });
			} });
		} catch (e) {
			const persisted = session.sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "user" && promptHash(typeof entry.message.content === "string" ? entry.message.content : entry.message.content.filter(part => part.type === "text").map(part => part.text).join("")) === promptHash(sent));
			if (!persisted) {
				if (staged) documents!.restorePending(selection!.ids);
				this.appNotes.unshift(...notes);
				throw e;
			}
			this.sink.agentEvent({ kind: "error", message: e instanceof Error ? e.message : String(e) });
		} finally { this.working = false; this.checkpointTask(); }
	}

	/** Full saved history is independent of the model's compacted context. */
	history(): ChatItem[] {
		const manager = this.session().sessionManager;
		// Recover a saved acceptance if the app closed before the chat notice was written.
		try {
			const mesh = this.workflow?.cloudJobStatus()?.residentMesh;
			if (mesh) recordCloudMeshNotice(manager, mesh);
		} catch (error) { console.error("Could not recover the cloud mesh acceptance notice:", error); }
		const items = chatHistory(manager);
		const taskId = this.taskStore?.active.id;
		try {
			if (taskId) for (const notice of readStepInspectionNotices(this.projectDir(), taskId)) {
				const position = items.findIndex(item => item.timestamp && item.timestamp > notice.timestamp);
				if (position === -1) items.push(notice);
				else items.splice(position, 0, notice);
			}
		} catch (error) { console.error("Could not read saved STEP inspection failures:", error); }
		return items;
	}

	private projectDir(): string {
		return join(this.home.projects, this.project);
	}

	/** Copies STEP files into the project's cad/ folder. */
	importModels(paths: string[]): ImportOutcome {
		if (this.changing || this.checkingExports) throw new Error("Wait for the current project operation to finish.");
		if (!Array.isArray(paths) || !paths.length) throw new Error("Choose at least one STEP model to import.");
		const added: string[] = [];
		const lines: string[] = [];
		const failures: string[] = [];
		for (const p of paths) {
			try {
				const r = importModel(p, this.projectDir());
				if (!added.includes(r.path)) {
					added.push(r.path);
					lines.push(r.reused ? `${r.path} (already in the project)` : r.path);
				}
			} catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
		}
		if (!added.length) throw new Error(`No STEP models were imported. ${failures.join("; ")}`);
		this.appNotes.push(`The user imported ${added.join(", ")} into the project (paths relative to the project folder).`);
		const warning = failures.length ? `\nCould not import ${failures.length} ${failures.length === 1 ? "file" : "files"}: ${failures.join("; ")}` : "";
		return { message: `Imported into project '${this.project}': ${lines.join(", ")}.${warning}`, paths: added };
	}

	/** Copies finished cases, a cases/ folder or a whole project folder into this project. */
	importResults(paths: string[]): ImportOutcome {
		if (this.changing || this.checkingExports) throw new Error("Wait for the current project operation to finish.");
		let runs = 0;
		let studies = 0;
		let skipped = 0;
		for (const p of paths) {
			if (isProjectFolder(p)) {
				const r = importProject(p, this.projectDir());
				runs += r.runs;
				studies += r.studies;
				skipped += r.skipped;
			} else if (isCaseFolder(p)) {
				if (importCase(p, this.projectDir())) runs++;
				else skipped++;
			} else if (existsSync(p) && readdirSync(p).some((n) => isCaseFolder(join(p, n)))) {
				for (const n of readdirSync(p)) {
					if (!isCaseFolder(join(p, n))) continue;
					if (importCase(join(p, n), this.projectDir())) runs++;
					else skipped++;
				}
			} else {
				throw new Error(`'${p}' holds no results from this app: pick a project folder, its cases folder, or a single case folder (each case has a .thermal folder inside).`);
			}
		}
		const message = `Imported ${runs} run${runs === 1 ? "" : "s"}${studies ? ` and ${studies} stud${studies === 1 ? "y" : "ies"}` : ""} into project '${this.project}'${skipped ? ` (${skipped} already here, skipped)` : ""}.`;
		if (runs + studies > 0) this.appNotes.push(`The user imported earlier results: ${message} Use compute_metrics, verify_results or study_status with their ids from the project panel if asked.`);
		return { message, paths: [] };
	}

	async projectContents(): Promise<ProjectContents> {
		const dir = this.projectDir();
		const runs = await Promise.all(
			listRuns(dir).map(async (r) => {
				const headline: Array<{ label: string; value: string }> = [];
				try {
					const ms = (await this.engine?.metrics(r.runId, ["heatedSurfaceTemperature", "maxTemperature", "pressureDrop", "warpage"])) ?? [];
					const hot = ms.find((m) => m.metric === "heatedSurfaceTemperature" && m.where?.startsWith("maximum")) ?? ms.find((m) => m.metric === "maxTemperature");
					if (hot) headline.push({ label: "max", value: `${hot.value.toFixed(2)} °C` });
					const dp = ms.find((m) => m.metric === "pressureDrop");
					if (dp) headline.push({ label: "Δp", value: `${dp.value.toFixed(1)} Pa` });
					const warp = ms.find((m) => m.metric === "warpage");
					if (warp) headline.push({ label: "warpage", value: `${warp.value.toFixed(2)} µm` });
				} catch {
					// A run whose monitor files are missing still shows, without numbers.
				}
				return { ...r, headline };
			}),
		);
		const studies = (this.studies?.list() ?? []).map((s) => ({ ...s, variants: this.studies!.get(s.id).variants.length }));
		const reports = new ReportStore(dir).list().map(({ html: _html, ...r }) => r);
		return { project: this.project, models: listModels(dir), runs, studies, reports, spreaderRuns: new SpreaderStore(dir).list(), reviewGridCheckpoints:await listCheckpoints(dir,this.project) };
	}

	spreaderFigure(project: string, runId: string, figure: SpreaderFigure) {
		if (this.changing || project !== this.project) throw new Error("The project changed. Open its results again.");
		return new SpreaderStore(this.projectDir()).figure(runId, figure);
	}

	spreaderArtifact(project: string, runId: string, name: string) {
		if (this.changing || project !== this.project) throw new Error("The project changed. Open its results again.");
		return new SpreaderStore(this.projectDir()).artifact(runId, name);
	}

	/** The HTML file of a report in the open project; the renderer only ever names the id. */
	reportHtml(id: string): string {
		const entry = new ReportStore(this.projectDir()).list().find((r) => r.id === id);
		if (!entry) throw new Error("This report is not in the open project.");
		return entry.html;
	}

	reportTitle(id: string): string {
		return new ReportStore(this.projectDir()).read(id).title;
	}

	private caseExportContext(): CaseExportContext {
		const busy = this.engine?.hasActiveRuns?.() || (this.studies?.list() ?? []).some(s=>s.state==="running");
		return { project:this.project,scope:`${this.project}:${this.taskStore?.active.id ?? "loading"}`,projectDir:this.projectDir(),tempDir:this.home.tmp,
			draft:structuredClone(this.agent?.state.draft ?? {}),caseDir:this.agent?.state.caseDir,geometryWorkerPath:this.resources.geometryWorker,remoteRunnerPath:this.resources.remoteRunner,
			protectedRoots:[this.home.root,...(this.resources.exportProtectedRoot?[this.resources.exportProtectedRoot]:[])],
			blocked:busy?"Stop active calculations and studies before checking or exporting.":undefined };
	}
	async checkCaseExport(selection: CaseExportSelection, signal?: AbortSignal, fromAgent = false): Promise<CaseExportCheck> {
		if (this.changing || this.checkingExports || this.views.active || this.pendingMeshes.size || this.pendingReviews.size || (!fromAgent && this.working)) throw new Error("Finish the current operation before checking the export.");
		this.checkingExports = true;
		try { return await this.caseExports.check(selection,signal); }
		finally { this.checkingExports = false; }
	}
	caseExportChecks(): CaseExportCheck[] { return this.caseExports.list(); }
	async exportCase(request: CaseExportRequest, choose: (check: CaseExportCheck) => Promise<string | undefined>): Promise<CaseExportOutcome> {
		this.assertIdle();
		if (!request || request.project !== this.project || typeof request.checkId !== "string") throw new Error("The project changed. Reopen Export and check again.");
		const check = this.caseExports.get(request.checkId);
		if (this.caseExportContext().blocked) throw new Error("Stop active calculations and studies before exporting.");
		this.changing = true;
		try {
			const path = await choose(check);
			if (!path) return {cancelled:true};
			await this.caseExports.write(check.id,path);
			return {cancelled:false,path};
		} finally { this.changing = false; }
	}

	async deleteProjectItems(request: ProjectDeleteRequest, trash: (path: string) => Promise<void>): Promise<ProjectDeleteOutcome> {
		this.assertIdle();
		if (!request || request.project !== this.project) throw new Error("The project changed. Reopen Project & results before deleting.");
		this.changing = true;
		try {
			const runs = listRuns(this.projectDir());
			const active = (this.studies?.list() ?? []).filter(s => s.state === "running").map(s => s.id);
			if (active.length || runs.some(r => ["running", "queued", "meshing"].includes(r.state))) throw new Error("Stop active calculations and studies before deleting project items.");
			const outcome = await deleteProjectEntries(this.projectDir(), request.items, trash, active);
			const removed = runs.filter(r => outcome.deleted.some(i => i.kind === "run" && i.id === r.runId));
			this.taskStore?.detachRuns(removed);
			if (outcome.deleted.length && this.agent) {
				const state = this.agent.state;
				state.restoreDraft(state.draft, state.caseDir && existsSync(state.caseDir) ? state.caseDir : undefined);
				this.appNotes.push(`The user moved these project entries to Trash: ${outcome.deleted.map(i => `${i.kind} ${i.id}`).join(", ")}. Deleted models must be reimported before reuse; deleted runs must be regenerated.`);
			}
			return outcome;
		} finally { this.changing = false; }
	}

	async readRunSummary(runId: string): Promise<OpenedRun> {
		const engine = this.engine;
		if (!engine || this.changing) throw new Error("The project engine is not ready.");
		const entry = listRuns(this.projectDir()).find((r) => r.runId === runId);
		if (!entry) throw new Error(`No run '${runId}' in project '${this.project}'.`);
		const [status, checks, metrics] = await Promise.all([
				engine.runStatus(runId),
				engine.verify(runId),
				engine.metrics(
					runId,
					engine.isCalculixRun(runId) || engine.isCoupledRun(runId)
						? ["maxTemperature", "thermalResistance", "junctionToCaseResistance", "timResistance", "bondLineThickness", "warpage", "vonMisesStress", "interfaceStress", "heatTransferCoefficient", "residualWarpage", "residualStress", "plasticStrain"]
						: ["maxTemperature", "heatedSurfaceTemperature", "surfaceTemperatureSpread", "coolantTemperatureRise", "pressureDrop", "outletTemperature", "thermalResistance", "averageTemperature"],
				),
		]);
		return { title: entry.title, cells: entry.cells, status, checks, metrics };
	}

	/** Shows a saved run and records the user's explicit selection. */
	async openRun(runId: string, selectedViewport = false): Promise<OpenedRun> {
		if (this.changing) throw new Error("Wait for the task to finish opening.");
		const ticket = this.views.begin("result");
		try {
			const result = await this.readRunSummary(runId);
			if (ticket.current()) await this.showRun(runId, undefined, ticket, false, selectedViewport);
			if (ticket.current()) this.taskStore?.checkpoint({ runId });
			if (ticket.current()) this.appNotes.push(`The user opened the earlier run ${runId} ('${result.title}') in the viewer and results panel.`);
			return result;
		} finally { ticket.finish(); }
	}

	openStudy(id: string): Study {
		if (!this.studies) throw new Error("OpenFOAM is not installed.");
		const study = this.studies.get(id);
		this.appNotes.push(`The user opened study ${id} ('${study.title}') in the results panel.`);
		return study;
	}

	abort(): Promise<void> {
		if (this.documents.active) return this.documents.cancel();
		const stopped = this.session().abort();
		this.cancelPendingDecisions();
		const solver = this.taskContinuation.stop();
		return solver ? Promise.all([stopped, solver]).then(() => undefined) : stopped;
	}

	/** UI promises cannot observe the SDK abort signal themselves. Release them after aborting. */
	private cancelPendingDecisions(): void {
		for (const resolve of this.pendingMeshes.values()) resolve({ cancelled: true, returnToSetup: true, feedback: "Stopped. Return to setup and wait for the user." });
		this.pendingMeshes.clear();
		for (const resolve of this.pendingReviews.values()) resolve({ confirmed: false, feedback: "Stopped. Return to setup and wait for the user." });
		this.pendingReviews.clear();
	}

	async status(): Promise<AppStatus> {
		const status = await this.statusFor(this.agent!, this.project, this.taskStore?.active.id);
		return { ...status, projectNotice: this.projectNotice };
	}

	private async statusFor(agent: Session, project: string, taskId?: string): Promise<AppStatus> {
		const { modelRuntime, session } = agent;
		const rt = runtimeStatus(this.home);
		const available = await modelRuntime.getAvailable();
		const auth = readJson(join(this.home.agent, "auth.json"));
		const catalog = this.providerModelCatalog.forPicker(available, auth, session.model);
		const projects = this.projectSelection.list();
		return {
			home: this.home.root,
			runtime: { openfoam: rt.openfoam, gmsh: rt.gmsh, python: rt.python, calculix: rt.calculix, setupCommand: rt.setupCommand },
			pathProblem: openfoamPathProblem(this.home.projects),
			project,
			taskId,
			projects,
			projectNames: this.projectSelection.names(projects),
			...sessionModelState(session),
			models: catalog.models.map(model => modelInfo(model, session.settingsManager)),
			providerModelCatalogs: catalog.providerModelCatalogs,
			savedCatalogProviders: savedCatalogProviders(auth),
			keys: Object.keys(auth),
			computerUse: this.resources.computerUse ? {
				available: !!agent.computerUse,
				helperPath: this.resources.computerUse.helperPath,
				skillsDirectories: [this.resources.skills, join(this.home.agent, "skills")],
			} : undefined,
		};
	}

	async refreshModelCatalog(provider: "saved"): Promise<ProviderCatalogRefreshResult[]>;
	async refreshModelCatalog(provider: unknown): Promise<ProviderCatalogRefreshResult[] | void>;
	async refreshModelCatalog(provider: unknown): Promise<ProviderCatalogRefreshResult[] | void> {
		this.assertIdle();
		const runtime = this.agent?.modelRuntime;
		if (!runtime) throw new Error("Open a project before refreshing models.");
		this.changing = true;
		try {
			const readAuth = () => readJson(join(this.home.agent, "auth.json"));
			if (provider === "saved") return await this.providerModelCatalog.refreshSaved(readAuth, id => runtime.getModels(id));
			await this.providerModelCatalog.refresh(provider, readAuth, id => runtime.getModels(id));
		} finally { this.changing = false; }
	}

	/** Stores the key in <home>/data/agent/auth.json (owner-only) and uses it at once. */
	async setApiKey(provider: string, key: string): Promise<void> {
		this.assertIdle();
		if (typeof provider !== "string" || !provider.trim() || typeof key !== "string" || !key.trim()) throw new Error("Enter a provider and API key.");
		const file = join(this.home.agent, "auth.json");
		const auth = readJson(file);
		auth[provider] = { type: "api_key", key };
		writeFileSync(file, JSON.stringify(auth, null, 2), { mode: 0o600 });
		await this.agent!.modelRuntime.setRuntimeApiKey(provider, key);
		// With no model yet, reopen so Pi picks its recommended default for the provider (the conversation is kept).
		if (!realModel(this.session().model)) await this.open(this.project);
	}

	/** An OpenAI-compatible server (Ollama, LM Studio, vLLM): written to models.json, then the session reloads. */
	async addEndpoint(e: CustomEndpoint): Promise<void> {
		this.assertIdle();
		const file = join(this.home.agent, "models.json");
		const config = readJson(file) as { providers?: Record<string, unknown> };
		config.providers ??= {};
		config.providers[e.provider] = { baseUrl: e.baseUrl, api: "openai-completions", apiKey: e.apiKey || "none", models: [{ id: e.modelId }] };
		writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
		await this.open(this.project);
		await this.selectModel(e.provider, e.modelId);
	}

	async selectModel(provider: string, id: string, effort?: EffortLevel): Promise<void> {
		this.assertIdle();
		this.changing = true;
		try { await selectModelConfiguration(this.agent!, provider, id, effort); }
		finally { this.changing = false; }
	}

	private session() {
		if (!this.agent) throw new Error("No project is open.");
		return this.agent.session;
	}

	async dispose(): Promise<void> {
		await this.continuousCheckpoints.close();
		await this.checkpoints.close();
		this.meshWindowPreview?.abort();
		this.domainWindowPreview?.abort();
		this.candidateWindowPreview?.abort();
		await this.historicalSections.close();
		await this.workflow?.stopActiveCloudJob();
		await this.workflow?.stopActiveMeshReturn();
		const feedback = this.meshFeedback;
		if (feedback) {
			await this.session().abort();
			await feedback;
		}
		const continuing = this.taskContinuation.settled();
		if (continuing) {
			await this.abort();
			await continuing;
		}
		await this.documents.cancel();
		await this.workflow?.analysis.stopActive();
		await this.workflow?.preparation.stopActive();
		await this.caseExports.close();
		await this.cancelModelPreview();
		this.checkpointTask();
		await this.agent?.dispose();
		await this.runtime?.dispose?.();
	}
}

const APP_NOTE_OPEN = "[App note: ";

function readJson(file: string): Record<string, unknown> {
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
}

function resultText(result: unknown): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
	return content.map((c) => c.text ?? "").join("\n");
}

function toolDetails(tool: string, result: unknown): ToolDetails | undefined {
	const details = (result as { details?: unknown })?.details;
	if (details === undefined) return undefined;
	if (tool === "verify_results") return { tool, checks: details as never };
	if (tool === "compute_metrics") return { tool, metrics: details as never };
	if (tool === "run_solver" && (details as { state?: string }).state) return { tool, status: details as never };
	if ((tool === "start_study" || tool === "study_status" || tool === "compare_materials" || tool === "optimize") && (details as { study?: unknown }).study) return { tool: "study", study: (details as { study: never }).study };
	return undefined;
}

/** Characters of a tool's result shown in its chat entry; the hand estimate's network is worth reading whole. */
const summaryLength = (tool: string) => (tool === "quick_estimate" ? 4000 : 800);

/** Without OpenFOAM the agent still runs and can explain; every engine call says how to install it. */
function missingRuntimeEngine(setupCommand: string) {
	const fail = async (): Promise<never> => {
		throw new Error(`OpenFOAM is not installed in this app's runtime folder. Run: ${setupCommand}`);
	};
	// The hand estimate of a parametric shape needs no solver.
	return new Proxy({}, { get: (_t, prop) => (prop === "quickEstimate" ? async (spec: SimulationSpec) => quickEstimate(spec) : prop === "quickContext" ? async () => ({}) : fail) }) as Engines;
}
