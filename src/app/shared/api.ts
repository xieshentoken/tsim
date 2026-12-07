import type { ReviewGridCheckpoint, ReviewGridCheckpointStatus } from "./review-grid-checkpoint.ts";
import type { HistoricalSectionRequest, HistoricalSectionResponse } from "./historical-section.ts";
import type { CurrentMeshWindowPayload, HistoricalMeshPayload, HistoricalMeshRegion, HistoricalMeshSelection, HistoricalMeshWindow } from "./model-window.ts";
import type { ColabRuntimeChoice, ColabRuntimeInventory, ColabRuntimeStatus } from "./colab-runtime.ts";
/**
 * The contract between the Electron main process and the sandboxed renderer.
 * The renderer has no Node access; everything goes through window.thermal.
 */
import type { MeshDecision, MeshOptionsReport, MetricValue, ReviewDecision, RunStatus, VerificationCheck, ViewRequest } from "../../engine/types.ts";
import type { SolverResultEvidence } from "./solver-result.ts";
import type { SurfaceBundle } from "../../engine/surfaces.ts";
import type { ContourView, ContourSave, ContourImage } from "./contours.ts";
import type { SimulationSpec, Material } from "../../spec/schema.ts";
import type { MaterialIssue } from "../../spec/material-data.ts";
import type { UserMaterial, UserMaterialInput } from "../../spec/user-library.ts";
import type { Study } from "../../engine/study.ts";
import type { SpreaderFigure, SpreaderRun } from "../../engine/spreader/store.ts";
import type { ChatAttachment, ChatAttachmentImport, ChatAttachmentList, ChatAttachmentSend } from "./attachments.ts";
import type { ModelEntry, RunEntry } from "../../engine/history.ts";

export type { ModelEntry, RunEntry };
import type { SliceRequest, SliceResult } from "./slices.ts";
import type { FlowSliceResult, FlowSliceRequest } from "./flow-slices.ts";
import type { TaskAction, TaskList } from "./tasks.ts";
import type { ContextUsage, EffortLevel, ModelInfo } from "./model-settings.ts";
import type { CollaborationApi } from "./collaboration.ts";
import type { ResearchSettings, ResearchSettingsInput } from "./research.ts";
import type { MeshOutcome, MeshProgressUpdate } from "./mesh-progress.ts";
import type { WorkflowAction, WorkflowPreviewModel, WorkflowScope, WorkflowView, WorkflowViewportArtifact } from "./simulation-workflow.ts";
import type { CloudMeshEligibility } from "./cloud-mesh.ts";
import type { LocalCloudCapacity } from "./cloud-capacity.ts";
import type { CloudMpiRecommendation } from "./cloud-mpi.ts";
import type { CloudJobApproval, CloudJobRequest, CloudJobTarget, CloudJobView } from "./cloud-job.ts";
import type { WorkspaceActivitySnapshot } from "./workspace-activity.ts";
export type { ContextUsage, EffortLevel, ModelInfo } from "./model-settings.ts";

/** Agent activity, simplified from Pi's session events. */
export type AgentEvent =
	| ({kind:"reviewGridCheckpointStatusChanged"} & WorkflowScope)
	| ({ kind: "reviewGridCheckpoint"; checkpoint: ReviewGridCheckpoint } & WorkflowScope)
	| { kind: "user"; text: string; attachments?: ChatAttachment[] }
	| { kind: "text"; delta: string }
	| { kind: "messageEnd" }
	| { kind: "notice"; text: string }
	| { kind: "meshConfirmation"; text: string; reporting: boolean }
	| ({ kind: "solverResult"; item: Extract<ChatItem, { kind: "solverResult" }> } & WorkflowScope)
	| ({ kind: "cloudMeshAcceptance"; item: CloudMeshAcceptanceNotice } & WorkflowScope)
	| ({ kind: "workflowFailure"; item: Extract<ChatItem, { kind: "notice" }> } & WorkflowScope)
	| { kind: "openChatGPTPanel" }
	| { kind: "previewProgress"; path: string; text: string; modelId?: string }
	| ({ kind: "openSetupReview" } & WorkflowScope)
	| ({ kind: "openModelReview"; identity: string; step: import("./model-operation-review.ts").ModelReviewStep; targetId?: string } & WorkflowScope)
	| ({ kind: "setupChanged" } & WorkflowScope)
	| { kind: "modelState"; project: string; taskId: string; model?: ModelInfo; contextUsage?: ContextUsage }
	| { kind: "toolStart"; id: string; name: string; args: unknown }
	| { kind: "meshProgress"; id: string; progress: MeshProgressUpdate }
	| { kind: "workflowProgress"; project: string; taskId: string; progress: MeshProgressUpdate }
	| { kind: "workspaceActivity"; snapshot: WorkspaceActivitySnapshot }
	| { kind: "toolEnd"; id: string; name: string; isError: boolean; summary: string; details?: ToolDetails; meshOutcome?: MeshOutcome }
	| { kind: "settled"; aborted: boolean }
	| { kind: "error"; message: string };

/** Structured results of the tools the UI renders as panels, not just text. */
export type ToolDetails =
	| { tool: "verify_results"; checks: VerificationCheck[] }
	| { tool: "compute_metrics"; metrics: MetricValue[] }
	| { tool: "run_solver"; status: RunStatus }
	| { tool: "study"; study: Study };

export interface CloudMeshAcceptanceNotice {
	kind: "notice";
	noticeType: "cloudMeshAcceptance";
	text: string;
	entryId: string;
	timestamp: string;
}

/** One entry in the chat, live or rebuilt from the saved session. */
export type ChatItem = { entryId?: string; timestamp?: string } & (
	| { kind: "user"; text: string; attachments?: ChatAttachment[] }
	| { kind: "assistant"; text: string }
	| { kind: "tool"; id: string; name: string; state: "running" | "done" | "failed"; summary?: string;
		meshProgress?: MeshProgressUpdate & { receivedAt: number }; meshOutcome?: MeshOutcome }
	| { kind: "error"; text: string }
	| { kind: "solverResult"; outcome: "completed" | "failed" | "stopped"; text: string; entryId: string; runId?: string; evidence?: SolverResultEvidence }
	/** Something the user did outside the chat (imported a file, opened a result). */
	| { kind: "notice"; text: string; reportId?: string; noticeType?: CloudMeshAcceptanceNotice["noticeType"] | "workflowFailure" });

export type ReviewRequest = { id: string; summary: string } & (
	{ spec: SimulationSpec; geometryTitle?: never } | { geometryTitle: string; spec?: never }
);

export interface MeshRequest {
	id: string;
	report: MeshOptionsReport;
	/** The assistant's sentence on the trade-off for this model. */
	summary: string;
}

export type ModelPreviewMode = boolean | "selected" | "fallback";

export interface ViewPayload {
	reviewGridCheckpoint?: ReviewGridCheckpoint;
	/** An explicit selection in the embedded comparison viewport. */
	selectedViewport?: boolean;
	contour?: ContourView;
	agentRequested?: boolean;
	backgroundModel?: boolean;
	nativeWorkflowMesh?: HistoricalMeshRegion[];
	/** Inventory and actual face coverage for the current read-only mesh selection. */
	workflowMeshPreview?: Omit<HistoricalMeshPayload, "topology">;
	workflowMeshArtifact?: Exclude<WorkflowViewportArtifact, { kind: "result" }>;
	/** Fluid regions with a saved internal U at the displayed result time. */
	flowRegions?: string[];
	workflowModel?: WorkflowPreviewModel;
	workflowScope?: WorkflowScope;
	request: ViewRequest;
	bundle: SurfaceBundle;
	/** Region name → solid or fluid, for default visibility. */
	regionKinds: Record<string, "solid" | "fluid">;
}

export interface AppStatus {
	home: string;
	runtime: { openfoam?: string; gmsh?: string; python?: string; calculix?: string; setupCommand: string };
	/** Set when the projects folder's path would make OpenFOAM fail. */
	pathProblem?: string;
	project: string;
	projectNotice?: string;
	taskId?: string;
	projects: string[];
	projectNames?: Record<string, string>;
	model?: ModelInfo;
	models: ModelInfo[];
	contextUsage?: ContextUsage;
	/** Providers with a stored API key. */
	keys: string[];
	providerModelCatalogs?: import("./provider-model-catalog.ts").ProviderModelCatalogs;
	savedCatalogProviders?: import("./provider-model-catalog.ts").CatalogProvider[];
	computerUse?: { available: boolean; helperPath: string; skillsDirectories: string[] };
}

export interface Tutorial {
	id: string;
	title: string;
	guide: string;
	reference?: true;
}

export interface CustomEndpoint {
	provider: string;
	baseUrl: string;
	modelId: string;
	apiKey?: string;
}

/** The open project's files and past work, for the project panel. */
export interface ProjectContents {
	reviewGridCheckpoints?: ReviewGridCheckpoint[];
	spreaderRuns?: SpreaderRun[];
	project: string;
	models: ModelEntry[];
	runs: Array<RunEntry & { headline: Array<{ label: string; value: string }> }>;
	studies: Array<{ id: string; title: string; createdAt: string; state: string; variants: number }>;
	/** Written reports, newest first. */
	reports: Array<{ id: string; title: string; createdAt: string; status: "verified" | "notes"; language: "en" | "zh"; scope: { kind: "run"; runId: string } | { kind: "study"; studyId: string } }>;
}

/** A past run reopened: what the results panel shows (the 3D view arrives through onView). */
export interface OpenedRun {
	title: string;
	cells?: number;
	status: RunStatus;
	checks: VerificationCheck[];
	metrics: MetricValue[];
}

export interface ImportOutcome {
	/** What was added, in words for the chat. */
	message: string;
	/** Models: project-relative paths that were imported. */
	paths: string[];
}

/** The Materials panel: the user's entries and the built-in typical values (read-only). */
export interface MaterialLibraryContents {
	user: UserMaterial[];
	builtin: Array<{ id: string; material: Material; note: string }>;
	/** Where the user's library is stored. */
	file: string;
}

export interface MaterialSaveOutcome {
	saved: boolean;
	issues: MaterialIssue[];
}

export interface CloudJobPanelStatus {
	localCapacity?: LocalCloudCapacity;
	meshEligibility?: CloudMeshEligibility;
	target?: CloudJobTarget;
	job?: CloudJobView;
	mpiTrial?: CloudJobView;
	mpiAvailable?: boolean;
	configurationMessage?: string;
	colabCliChosen?: boolean;
	colabRuntime?: ColabRuntimeStatus;
	colabPendingCreations?: ColabRuntimeInventory["pendingCreations"];
}

export interface CloudJobReturn {
	job: CloudJobView;
	view: WorkflowView;
}

export interface ThermalApi {
	checkpointContinuousSurface(scope: WorkflowScope, id: string): Promise<SurfaceBundle>;
	reviewGridCheckpointStatus(scope: WorkflowScope, meshSha256?: string): Promise<ReviewGridCheckpointStatus>;
	chooseReviewGridReturnDirectory(scope: WorkflowScope, meshSha256?: string, useProjectDefault?: boolean): Promise<ReviewGridCheckpointStatus | undefined>;
	importReviewGridCheckpoint(scope: WorkflowScope, meshSha256: string): Promise<ReviewGridCheckpointStatus | undefined>;
	openReviewGridCheckpoint(scope: WorkflowScope, id: string): Promise<{view: ViewPayload; checkpoint: ReviewGridCheckpoint}>;
	saveCloudColabSetup(): Promise<string | undefined>;
	cloudJobStatus(scope: WorkflowScope): Promise<CloudJobPanelStatus>;
	connectCloudJobTarget(scope: WorkflowScope, session: string): Promise<CloudJobPanelStatus | undefined>;
	listColabRuntimes(scope: WorkflowScope, chooseCli: boolean): Promise<ColabRuntimeInventory | undefined>;
	connectListedColabRuntime(scope: WorkflowScope, choice: ColabRuntimeChoice): Promise<CloudJobPanelStatus | undefined>;
	createColabRuntime(scope: WorkflowScope, request: Pick<ColabRuntimeChoice, "session" | "shape">): Promise<CloudJobPanelStatus | undefined>;
	reconcileColabRuntime(scope: WorkflowScope, session: string): Promise<CloudJobPanelStatus | undefined>;
	checkColabRuntime(scope: WorkflowScope, targetId: string): Promise<CloudJobPanelStatus | undefined>;
	installColabOpenFoam(scope: WorkflowScope, targetId: string, observedAt: string): Promise<CloudJobPanelStatus | undefined>;
	cloudMpiRecommendation(scope: WorkflowScope, targetId: string, attemptId: string): Promise<CloudMpiRecommendation>;
	prepareCloudJob(scope: WorkflowScope, request: CloudJobRequest): Promise<CloudJobView>;
	approveCloudJob(scope: WorkflowScope, approval: CloudJobApproval): Promise<CloudJobView>;
	reconnectCloudJob(scope: WorkflowScope, jobId: string): Promise<CloudJobView>;
	resumeCloudJob(scope: WorkflowScope, jobId: string): Promise<CloudJobView>;
	cancelCloudJob(scope: WorkflowScope, jobId: string): Promise<CloudJobView>;
	retrieveCloudJob(scope: WorkflowScope, jobId: string): Promise<CloudJobReturn>;
	revealCadHistoryEvidence(scope: WorkflowScope, id: string): Promise<void>;
	exportCad(scope: WorkflowScope, request: import("./cad-export.ts").CadExportRequest): Promise<import("./cad-export.ts").CadExportResult | undefined>;
	cancelCadExport(scope: WorkflowScope): Promise<void>;
	revealCadExport(scope: WorkflowScope, id: string): Promise<void>;
	saveCloudColabNotebook(): Promise<string | undefined>;
	exportReviewGridColab(scope: WorkflowScope, meshSha256: string): Promise<import("./cloud-solve.ts").ReviewGridColabExport | undefined>;
	exportCloudSolve(scope: WorkflowScope): Promise<import("./cloud-solve.ts").CloudSolveExport | undefined>;
	importCloudSolve(scope: WorkflowScope): Promise<WorkflowView | undefined>;
	simulationWorkflow(scope: WorkflowScope): Promise<WorkflowView>;
	simulationWorkflowAction(scope: WorkflowScope, action: WorkflowAction): Promise<WorkflowView>;
	registryMaterials?: import("./registry-materials-api.ts").RegistryMaterialsApi;
	previewWorkflowModel(scope: WorkflowScope, modelId: string, manual?: ModelPreviewMode): Promise<void | "external">;
	cancelCandidateMeshPreview(scope: WorkflowScope): Promise<void>;
	previewInterfaceSurface(scope:WorkflowScope,identity:string,id:string,includeSource?:boolean):Promise<import("./interface-repair.ts").InterfacePreview>;
	previewCandidateMesh(scope: WorkflowScope, identity: string, id: string, selection?: import("../../engine/foam/candidate-mesh-preview.ts").CandidateSurfaceSelection): Promise<import("../../engine/foam/candidate-mesh-preview.ts").CandidateSurfacePreview>;
	previewWorkflowDomains(scope: WorkflowScope, identity: string, diagnostics?: import("../../engine/cad/thermal-domain-preview.ts").DomainDiagnosticMode): Promise<import("../../engine/cad/thermal-domain-preview.ts").ThermalDomainPreview>;
	cancelWorkflowDomainPreview(scope: WorkflowScope): Promise<void>;
	previewWorkflowMesh(scope: WorkflowScope, identity: string, selection?: HistoricalMeshSelection): Promise<CurrentMeshWindowPayload>;
	workflowViewport(scope: WorkflowScope, artifact: WorkflowViewportArtifact, selection?: HistoricalMeshSelection): Promise<{ view: ViewPayload; result?: OpenedRun }>;
	readHistoricalWorkflowSection(scope: WorkflowScope, runId: string, request: HistoricalSectionRequest): Promise<HistoricalSectionResponse>;
	previewHistoricalWorkflowMesh(scope: WorkflowScope, runId: string, selection?: HistoricalMeshSelection): Promise<HistoricalMeshWindow>;
	collaboration: CollaborationApi;
	researchSettings(): Promise<ResearchSettings>;
	saveResearchSettings(settings: ResearchSettingsInput): Promise<ResearchSettings>;
	status(): Promise<AppStatus>;
	tasks(): Promise<TaskList>;
	sampleSlice(request: SliceRequest): Promise<SliceResult>;
	sampleFlowSlice(request: FlowSliceRequest): Promise<FlowSliceResult>;
	saveContourView(request: ContourSave): Promise<void>;
	exportContourImage(request: ContourImage): Promise<string | undefined>;
	taskAction(action: TaskAction): Promise<TaskList>;
	/** The open project's conversation so far, from its saved session. */
	history(): Promise<ChatItem[]>;
	prompt(text: string, attachments?: ChatAttachmentSend): Promise<void>;
	chatAttachments(taskId: string): Promise<ChatAttachmentList>;
	importAttachments(taskId: string, paths?: string[], selection?: "files" | "folder"): Promise<ChatAttachmentImport>;
	removeAttachment(taskId: string, id: string): Promise<ChatAttachmentList>;
	abort(): Promise<void>;
	respondReview(id: string, decision: ReviewDecision): Promise<void>;
	respondMesh(id: string, decision: MeshDecision): Promise<void>;
	setApiKey(provider: string, key: string): Promise<void>;
	refreshModelCatalog(provider: "saved"): Promise<import("./provider-model-catalog.ts").ProviderCatalogRefreshResult[]>;
	refreshModelCatalog(provider: import("./provider-model-catalog.ts").CatalogProvider): Promise<void>;
	addEndpoint(endpoint: CustomEndpoint): Promise<void>;
	selectModel(provider: string, id: string, effort?: EffortLevel): Promise<void>;
	/** A selector passes existingOnly so a stale choice cannot recreate a deleted project. */
	openProject(name: string, existingOnly?: boolean): Promise<{ status: AppStatus; tasks: TaskList }>;
	createProject(name: string): Promise<{ status: AppStatus; tasks: TaskList }>;
	renameProject(project: string, name: string): Promise<{ status: AppStatus; tasks: TaskList }>;
	reviewProjectDeletion(project: string): Promise<import("./project-management.ts").ProjectDeletePreview>;
	deleteProject(project: string, token: string): Promise<{ status: AppStatus; tasks: TaskList; error?: string }>;
	tutorials(): Promise<Tutorial[]>;
	/** Copies STEP files into the project's cad/ folder; with no paths, asks with a file dialog. */
	importModels(paths?: string[]): Promise<ImportOutcome | undefined>;
	/** Copies finished cases (or a whole project's) into this project; asks with a folder dialog. */
	importResults(): Promise<ImportOutcome | undefined>;
	projectContents(): Promise<ProjectContents>;
	checkCaseExport(selection: import("./case-export.ts").CaseExportSelection): Promise<import("./case-export.ts").CaseExportCheck>;
	caseExportChecks(): Promise<import("./case-export.ts").CaseExportCheck[]>;
	exportCase(request: import("./case-export.ts").CaseExportRequest): Promise<import("./case-export.ts").CaseExportOutcome>;
	deleteProjectItems(request: import("./project-delete.ts").ProjectDeleteRequest): Promise<import("./project-delete.ts").ProjectDeleteOutcome>;
	openRun(runId: string, selectedViewport?: boolean): Promise<OpenedRun>;
	readRunSummary(runId: string): Promise<OpenedRun>;
	workspaceActivity(): Promise<WorkspaceActivitySnapshot>;
	/** Shows a STEP file of the project in the viewer (coarse surface, no run needed). */
	previewModel(path: string, manual?: ModelPreviewMode): Promise<void | "external">;
	/** Cancels only a pending STEP preview; does not stop an agent or simulation. */
	cancelModelPreview(): Promise<void>;
	/** Shows the surface of a case's mesh in the viewer. */
	previewMesh(runId: string, selectedViewport?: boolean): Promise<void>;
	openStudy(id: string): Promise<Study>;
	/** Opens a written report (HTML) in the system browser. */
	openReport(id: string): Promise<void>;
	spreaderFigure(project: string, runId: string, figure: SpreaderFigure): Promise<string>;
	revealSpreaderArtifact(project: string, runId: string, name: string): Promise<void>;
	/** Saves a report as PDF where the user chooses; resolves with the path, or undefined if cancelled. */
	saveReportPdf(id: string): Promise<string | undefined>;
	/** File system path of a dropped file (Electron's webUtils; File.path no longer exists). */
	pathForFile(file: File): string;
	startTutorial(id: string): Promise<void>;
	materials(): Promise<MaterialLibraryContents>;
	/** Saves (or replaces) an entry; warnings block unless accepted. */
	saveMaterial(entry: UserMaterialInput, acceptWarnings: boolean, replaceExisting?: boolean): Promise<MaterialSaveOutcome>;
	deleteMaterial(id: string): Promise<void>;
	onAgentEvent(listener: (e: AgentEvent) => void): () => void;
	onReviewRequest(listener: (r: ReviewRequest) => void): () => void;
	onMeshRequest(listener: (r: MeshRequest) => void): () => void;
	onView(listener: (v: ViewPayload) => void): () => void;
}

export const CHANNELS = {
	researchSettings: "thermal:researchSettings",
	saveResearchSettings: "thermal:saveResearchSettings",
	status: "thermal:status",
	tasks: "thermal:tasks",
	sampleSlice: "thermal:sampleSlice",
	sampleFlowSlice: "thermal:sampleFlowSlice",
	saveContourView: "thermal:saveContourView",
	exportContourImage: "thermal:exportContourImage",
	taskAction: "thermal:taskAction",
	history: "thermal:history",
	prompt: "thermal:prompt",
	chatAttachments: "thermal:chatAttachments",
	importAttachments: "thermal:importAttachments",
	removeAttachment: "thermal:removeAttachment",
	abort: "thermal:abort",
	respondReview: "thermal:respondReview",
	respondMesh: "thermal:respondMesh",
	setApiKey: "thermal:setApiKey",
	refreshModelCatalog: "thermal:refreshModelCatalog",
	addEndpoint: "thermal:addEndpoint",
	selectModel: "thermal:selectModel",
	openProject: "thermal:openProject",
	createProject: "thermal:createProject",
	renameProject: "thermal:renameProject",
	reviewProjectDeletion: "thermal:reviewProjectDeletion",
	deleteProject: "thermal:deleteProject",
	tutorials: "thermal:tutorials",
	importModels: "thermal:importModels",
	importResults: "thermal:importResults",
	projectContents: "thermal:projectContents",
	checkCaseExport: "thermal:checkCaseExport",
	caseExportChecks: "thermal:caseExportChecks",
	exportCase: "thermal:exportCase",
	deleteProjectItems: "thermal:deleteProjectItems",
	openRun: "thermal:openRun",
	readRunSummary: "thermal:readRunSummary",
	previewModel: "thermal:previewModel",
	cancelModelPreview: "thermal:cancelModelPreview",
	previewMesh: "thermal:previewMesh",
	openStudy: "thermal:openStudy",
	openReport: "thermal:openReport",
	spreaderFigure: "thermal:spreaderFigure",
	revealSpreaderArtifact: "thermal:revealSpreaderArtifact",
	saveReportPdf: "thermal:saveReportPdf",
	startTutorial: "thermal:startTutorial",
	materials: "thermal:materials",
	saveMaterial: "thermal:saveMaterial",
	deleteMaterial: "thermal:deleteMaterial",
	agentEvent: "thermal:agentEvent",
	workspaceActivity: "thermal:workspaceActivity",
	reviewRequest: "thermal:reviewRequest",
	meshRequest: "thermal:meshRequest",
	view: "thermal:view",
} as const;
