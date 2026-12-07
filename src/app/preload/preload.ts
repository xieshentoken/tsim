import { CHECKPOINT_CHANNELS } from "../shared/review-grid-checkpoint.ts";
/**
 * Exposes window.thermal to the sandboxed renderer: a fixed set of calls and
 * event subscriptions, never ipcRenderer itself.
 */
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import { collaborationChannels, type CollaborationApi } from "../shared/collaboration.ts";
import { CHANNELS, type ThermalApi } from "../shared/api.ts";
import { CLOUD_JOB_CHANNELS, CLOUD_SOLVE_CHANNELS } from "../shared/cloud-solve.ts";
import { WORKFLOW_CHANNELS } from "../shared/simulation-workflow.ts";
import { CAD_EXPORT_CHANNELS } from "../shared/cad-export.ts";
import { REGISTRY_CHANNELS } from "../shared/registry-materials.ts";
import type { RegistryMaterialsApi } from "../shared/registry-materials-api.ts";

const subscribe =
	<T>(channel: string) =>
	(listener: (payload: T) => void) => {
		const handler = (_e: IpcRendererEvent, payload: T) => listener(payload);
		ipcRenderer.on(channel, handler);
		return () => void ipcRenderer.removeListener(channel, handler);
	};

const collaboration = Object.fromEntries(Object.entries(collaborationChannels).map(([name, channel]) =>
	[name, (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)])) as unknown as CollaborationApi;

const api: ThermalApi = {
	checkpointContinuousSurface: (scope, id) => ipcRenderer.invoke(CHECKPOINT_CHANNELS.continuous, scope, id),
	reviewGridCheckpointStatus: (scope, hash) => ipcRenderer.invoke(CHECKPOINT_CHANNELS.status, scope, hash),
	chooseReviewGridReturnDirectory: (scope, hash, reset) => ipcRenderer.invoke(CHECKPOINT_CHANNELS.destination, scope, hash, reset),
	importReviewGridCheckpoint: (scope, hash) => ipcRenderer.invoke(CHECKPOINT_CHANNELS.import, scope, hash),
	openReviewGridCheckpoint: (scope, id) => ipcRenderer.invoke(CHECKPOINT_CHANNELS.open, scope, id),
	collaboration,
	registryMaterials: Object.fromEntries(Object.entries(REGISTRY_CHANNELS).map(([name, channel]) =>
		[name, (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)])) as unknown as RegistryMaterialsApi,
	revealCadHistoryEvidence: (scope, id) => ipcRenderer.invoke(WORKFLOW_CHANNELS.revealEvidence, scope, id),
	exportCad: (scope, request) => ipcRenderer.invoke(CAD_EXPORT_CHANNELS.save, scope, request),
	cancelCadExport: scope => ipcRenderer.invoke(CAD_EXPORT_CHANNELS.cancel, scope),
	revealCadExport: (scope, id) => ipcRenderer.invoke(CAD_EXPORT_CHANNELS.reveal, scope, id),
	saveCloudColabNotebook: () => ipcRenderer.invoke(CLOUD_SOLVE_CHANNELS.notebook),
	exportReviewGridColab: (scope, hash) => ipcRenderer.invoke(CLOUD_SOLVE_CHANNELS.reviewGrid, scope, hash),
	exportCloudSolve: (scope) => ipcRenderer.invoke(CLOUD_SOLVE_CHANNELS.export, scope),
	importCloudSolve: (scope) => ipcRenderer.invoke(CLOUD_SOLVE_CHANNELS.import, scope),
	saveCloudColabSetup: () => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.saveSetup),
	cloudJobStatus: (scope) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.status, scope),
	connectCloudJobTarget: (scope, session) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.connect, scope, session),
	listColabRuntimes: (scope, chooseCli) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.listColab, scope, chooseCli),
	connectListedColabRuntime: (scope, choice) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.connectListed, scope, choice),
	createColabRuntime: (scope, request) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.createColab, scope, request),
	reconcileColabRuntime: (scope, session) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.reconcileColab, scope, session),
	checkColabRuntime: (scope, targetId) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.checkColab, scope, targetId),
	installColabOpenFoam: (scope, targetId, observedAt) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.installColabOpenFoam, scope, targetId, observedAt),
	cloudMpiRecommendation: (scope, targetId, attemptId) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.mpiRecommendation, scope, targetId, attemptId),
	prepareCloudJob: (scope, request) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.prepare, scope, request),
	approveCloudJob: (scope, approval) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.approve, scope, approval),
	reconnectCloudJob: (scope, id) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.reconnect, scope, id),
	resumeCloudJob: (scope, id) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.resume, scope, id),
	cancelCloudJob: (scope, id) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.cancel, scope, id),
	retrieveCloudJob: (scope, id) => ipcRenderer.invoke(CLOUD_JOB_CHANNELS.retrieve, scope, id),
	simulationWorkflow: (scope) => ipcRenderer.invoke(WORKFLOW_CHANNELS.read, scope),
	simulationWorkflowAction: (scope, action) => ipcRenderer.invoke(WORKFLOW_CHANNELS.action, scope, action),
	cancelCandidateMeshPreview: scope => ipcRenderer.invoke(WORKFLOW_CHANNELS.cancelCandidateMeshPreview, scope),
	previewInterfaceSurface: (scope,identity,id,includeSource) => ipcRenderer.invoke(WORKFLOW_CHANNELS.interfaceSurface,scope,identity,id,includeSource),
	previewCandidateMesh: (scope, identity, id, selection) => ipcRenderer.invoke(WORKFLOW_CHANNELS.candidateMeshPreview, scope, identity, id, selection),
	previewWorkflowDomains: (scope, identity, diagnostics) => ipcRenderer.invoke(WORKFLOW_CHANNELS.domainPreview, scope, identity, diagnostics),
	cancelWorkflowDomainPreview: scope => ipcRenderer.invoke(WORKFLOW_CHANNELS.cancelDomainPreview, scope),
	previewWorkflowMesh: (scope, identity, selection) => ipcRenderer.invoke(WORKFLOW_CHANNELS.meshPreview, scope, identity, selection),
	workflowViewport: (scope, artifact, selection) => ipcRenderer.invoke(WORKFLOW_CHANNELS.viewport, scope, artifact, selection),
	readHistoricalWorkflowSection: (scope, runId, request) => ipcRenderer.invoke(WORKFLOW_CHANNELS.historicalMeshSection, scope, runId, request),
	previewHistoricalWorkflowMesh: (scope, runId, selection) =>
		ipcRenderer.invoke(WORKFLOW_CHANNELS.historicalMeshPreview, scope, runId, ...(selection === undefined ? [] : [selection])),
	previewWorkflowModel: (scope, modelId, manual) => ipcRenderer.invoke(WORKFLOW_CHANNELS.preview, scope, modelId, manual),
	researchSettings: () => ipcRenderer.invoke(CHANNELS.researchSettings),
	saveResearchSettings: (settings) => ipcRenderer.invoke(CHANNELS.saveResearchSettings, settings),
	status: () => ipcRenderer.invoke(CHANNELS.status),
	workspaceActivity: () => ipcRenderer.invoke(CHANNELS.workspaceActivity),
	sampleSlice: (request) => ipcRenderer.invoke(CHANNELS.sampleSlice, request),
	sampleFlowSlice: (request) => ipcRenderer.invoke(CHANNELS.sampleFlowSlice, request),
	saveContourView: (request) => ipcRenderer.invoke(CHANNELS.saveContourView, request),
	exportContourImage: (request) => ipcRenderer.invoke(CHANNELS.exportContourImage, request),
	tasks: () => ipcRenderer.invoke(CHANNELS.tasks),
	taskAction: (action) => ipcRenderer.invoke(CHANNELS.taskAction, action),
	history: () => ipcRenderer.invoke(CHANNELS.history),
	prompt: (text, attachments) => ipcRenderer.invoke(CHANNELS.prompt, text, attachments),
	chatAttachments: (taskId) => ipcRenderer.invoke(CHANNELS.chatAttachments, taskId),
	importAttachments: (taskId, paths, selection) => ipcRenderer.invoke(CHANNELS.importAttachments, taskId, paths, selection),
	removeAttachment: (taskId, id) => ipcRenderer.invoke(CHANNELS.removeAttachment, taskId, id),
	abort: () => ipcRenderer.invoke(CHANNELS.abort),
	respondReview: (id, decision) => ipcRenderer.invoke(CHANNELS.respondReview, id, decision),
	respondMesh: (id, decision) => ipcRenderer.invoke(CHANNELS.respondMesh, id, decision),
	setApiKey: (provider, key) => ipcRenderer.invoke(CHANNELS.setApiKey, provider, key),
	refreshModelCatalog: (provider) => ipcRenderer.invoke(CHANNELS.refreshModelCatalog, provider),
	addEndpoint: (endpoint) => ipcRenderer.invoke(CHANNELS.addEndpoint, endpoint),
	selectModel: (provider, id, effort) => ipcRenderer.invoke(CHANNELS.selectModel, provider, id, effort),
	openProject: (name, existingOnly) => ipcRenderer.invoke(CHANNELS.openProject, name, existingOnly),
	createProject: name => ipcRenderer.invoke(CHANNELS.createProject, name),
	renameProject: (project, name) => ipcRenderer.invoke(CHANNELS.renameProject, project, name),
	reviewProjectDeletion: project => ipcRenderer.invoke(CHANNELS.reviewProjectDeletion, project),
	deleteProject: (project, token) => ipcRenderer.invoke(CHANNELS.deleteProject, project, token),
	tutorials: () => ipcRenderer.invoke(CHANNELS.tutorials),
	importModels: (paths) => ipcRenderer.invoke(CHANNELS.importModels, paths),
	importResults: () => ipcRenderer.invoke(CHANNELS.importResults),
	projectContents: () => ipcRenderer.invoke(CHANNELS.projectContents),
	checkCaseExport: (selection) => ipcRenderer.invoke(CHANNELS.checkCaseExport, selection),
	caseExportChecks: () => ipcRenderer.invoke(CHANNELS.caseExportChecks),
	exportCase: (request) => ipcRenderer.invoke(CHANNELS.exportCase, request),
	deleteProjectItems: (request) => ipcRenderer.invoke(CHANNELS.deleteProjectItems, request),
	openRun: (runId, selected) => ipcRenderer.invoke(CHANNELS.openRun, runId, selected),
	readRunSummary: (runId) => ipcRenderer.invoke(CHANNELS.readRunSummary, runId),
	previewModel: (path, manual) => ipcRenderer.invoke(CHANNELS.previewModel, path, manual),
	cancelModelPreview: () => ipcRenderer.invoke(CHANNELS.cancelModelPreview),
	previewMesh: (runId, selected) => ipcRenderer.invoke(CHANNELS.previewMesh, runId, selected),
	openStudy: (id) => ipcRenderer.invoke(CHANNELS.openStudy, id),
	openReport: (id) => ipcRenderer.invoke(CHANNELS.openReport, id),
	spreaderFigure: (project, runId, figure) => ipcRenderer.invoke(CHANNELS.spreaderFigure, project, runId, figure),
	revealSpreaderArtifact: (project, runId, name) => ipcRenderer.invoke(CHANNELS.revealSpreaderArtifact, project, runId, name),
	saveReportPdf: (id) => ipcRenderer.invoke(CHANNELS.saveReportPdf, id),
	pathForFile: (file) => webUtils.getPathForFile(file),
	startTutorial: (id) => ipcRenderer.invoke(CHANNELS.startTutorial, id),
	materials: () => ipcRenderer.invoke(CHANNELS.materials),
	saveMaterial: (entry, acceptWarnings, replaceExisting) => ipcRenderer.invoke(CHANNELS.saveMaterial, entry, acceptWarnings, replaceExisting),
	deleteMaterial: (id) => ipcRenderer.invoke(CHANNELS.deleteMaterial, id),
	onAgentEvent: subscribe(CHANNELS.agentEvent),
	onReviewRequest: subscribe(CHANNELS.reviewRequest),
	onMeshRequest: subscribe(CHANNELS.meshRequest),
	onView: subscribe(CHANNELS.view),
};

contextBridge.exposeInMainWorld("thermal", api);
