import { installReviewCheckpointIpc } from "./review-checkpoint-ipc.ts";
import { installCadExportIpc } from "./cad-export-ipc.ts";
/**
 * Electron main process. Order matters: the isolated home folder is resolved
 * and every Electron/Chromium path is pointed into it before the app is ready,
 * so nothing is written to the user's Library or home folder.
 */
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from "electron";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHome, homeLayout, isolateProcess, resolveHomeRoot } from "../../platform/home.ts";
import { CHANNELS, type CustomEndpoint, type EffortLevel } from "../shared/api.ts";
import type { ResearchSettingsInput } from "../shared/research.ts";
import type { MeshDecision, ReviewDecision } from "../../engine/types.ts";
import type { SliceRequest } from "../shared/slices.ts";
import type { FlowSliceRequest } from "../shared/flow-slices.ts";
import type { ContourSave, ContourImage } from "../shared/contours.ts";
import { saveContourImage } from "./contour-images.ts";
import type { TaskAction } from "../shared/tasks.ts";
import type { HistoricalSectionRequest } from "../shared/historical-section.ts";
import type { HistoricalMeshSelection } from "../shared/model-window.ts";
import { WORKFLOW_CHANNELS, type WorkflowAction, type WorkflowScope, type WorkflowViewportArtifact } from "../shared/simulation-workflow.ts";
import { saveCloudColabNotebook } from "./cloud-colab-notebook.ts";
import { CLOUD_SOLVE_CHANNELS } from "../shared/cloud-solve.ts";
import { installCloudJobIpc } from "./cloud-jobs/ipc.ts";
import { ColabTargetSettings } from "./cloud-jobs/target-settings.ts";
import { AgentHost } from "./agent-host.ts";
import { installCollaborationIpc } from "./collaboration/ipc.ts";
import { installEditContextMenu } from "./edit-context-menu.ts";
import { CHAT_ATTACHMENT_EXTENSIONS } from "../shared/attachments.ts";
import type { ChatAttachmentSend } from "../shared/attachments.ts";
import { computerUseSelection } from "./computer-use-dialog.ts";
import type { UserMaterialInput } from "../../spec/user-library.ts";
import { loadTutorials, resolveResources, tutorialPrompt } from "./resources.ts";
import { studyChartMarkup } from "./report-chart.tsx";
import { RegistryMaterials } from "./registry-materials/client.ts";
import { installRegistryMaterialsIpc } from "./registry-materials/ipc.ts";

// From source the bundle runs from <repo>/dist/app.
const repoRoot = join(import.meta.dirname, "..", "..");
const selectedHome = homeLayout(resolveHomeRoot({ executable: app.isPackaged ? app.getPath("exe") : undefined, repoRoot }));
ensureHome(selectedHome);
// The source launcher permits a .thermal-home link. Anchor task artifacts to the real folder.
const home = homeLayout(realpathSync(selectedHome.root));
isolateProcess(home);
app.setPath("appData", home.data);
app.setPath("userData", home.electron);
app.setPath("sessionData", join(home.electron, "session"));
app.setPath("logs", join(home.electron, "logs"));
app.setPath("crashDumps", join(home.electron, "crashes"));
app.setPath("temp", home.tmp);

// One instance per app folder: two would share session files and OpenFOAM.app's volume.
if (!app.requestSingleInstanceLock()) {
	app.quit();
	process.exit(0);
}
app.on("second-instance", () => {
	if (window?.isMinimized()) window.restore();
	window?.focus();
});

const resources = { ...resolveResources(app.isPackaged, process.resourcesPath, repoRoot), appVersion: app.getVersion() };
let window: BrowserWindow | undefined;

const cloudTargets = new ColabTargetSettings(home.data);
const host = new AgentHost(home, resources, {
	studyChart: studyChartMarkup,
	computerUseSelect: (title, options, signal) => computerUseSelection(window, title, options, signal),
	chatGPTConnection: async (action, signal) => {
		const result = await collaboration.runAgentConnectionAction(action, signal);
		if (result.openPanel && !signal?.aborted) window?.webContents.send(CHANNELS.agentEvent, { kind: "openChatGPTPanel" });
		return result;
	},
	agentEvent: (e) => window?.webContents.send(CHANNELS.agentEvent, e),
	reviewRequest: (r) => window?.webContents.send(CHANNELS.reviewRequest, r),
	meshRequest: (r) => window?.webContents.send(CHANNELS.meshRequest, r),
	view: (v) => window?.webContents.send(CHANNELS.view, v),
}, cloudTargets.get, app.getPath("downloads"));
installReviewCheckpointIpc(host, () => window!);
installCadExportIpc(host, () => window);
installCloudJobIpc(ipcMain, host, cloudTargets, () => window);

const workerDir = app.isPackaged && repoRoot.endsWith(".asar") ? join(`${repoRoot}.unpacked`, "dist", "app") : import.meta.dirname;
const collaboration = installCollaborationIpc(home.root, host.collaboration, host.continuation, () => window, host.collaborationCadEngine, workerDir);
installRegistryMaterialsIpc(ipcMain, new RegistryMaterials(home.data, {
	isAsyncEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
	encryptStringAsync: token => safeStorage.encryptStringAsync(token),
	decryptStringAsync: async bytes => (await safeStorage.decryptStringAsync(bytes)).result,
}), target => host.registryMaterialSetup(target));

function createWindow(): void {
	window = new BrowserWindow({
		width: 1440,
		height: 900,
		minWidth: 1100,
		minHeight: 700,
		title: "ThermalSim",
		icon: join(import.meta.dirname, "renderer", "app-icon.png"),
		backgroundColor: "#f6f7f9",
		webPreferences: {
			preload: join(import.meta.dirname, "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
		},
	});
	installEditContextMenu(window);
	// The renderer is local files only: no navigation, no new windows; links open in the browser.
	window.webContents.on("will-navigate", (e) => e.preventDefault());
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith("https://")) void shell.openExternal(url);
		return { action: "deny" };
	});
	void window.loadFile(join(import.meta.dirname, "renderer", "index.html"));
}

ipcMain.handle(CHANNELS.status, () => host.status());
ipcMain.handle(CHANNELS.workspaceActivity, () => host.workspaceActivity());
ipcMain.handle(CHANNELS.researchSettings, () => host.researchSettings());
ipcMain.handle(CHANNELS.saveResearchSettings, (_e, settings: ResearchSettingsInput) => host.saveResearchSettings(settings));
ipcMain.handle(CHANNELS.sampleSlice, (_e, request: SliceRequest) => host.sampleSlice(request));
ipcMain.handle(CHANNELS.sampleFlowSlice, (_e, request: FlowSliceRequest) => host.sampleFlowSlice(request));
ipcMain.handle(CHANNELS.saveContourView, (_e, request: ContourSave) => host.saveContourView(request));
ipcMain.handle(CHANNELS.exportContourImage, (_e, request: ContourImage) => saveContourImage(request, key => host.assertContourResult(key), async () => {
	const options = {title:"Export contour PNG",defaultPath:join(app.getPath("downloads"),"thermal-contour.png"),filters:[{name:"PNG image",extensions:["png"]}]};
	const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
	return result.canceled ? undefined : result.filePath;
}));
ipcMain.handle(CHANNELS.tasks, () => host.tasks());
ipcMain.handle(CHANNELS.taskAction, (_e, action: TaskAction) => host.taskAction(action));
ipcMain.handle(CHANNELS.history, () => host.history());
ipcMain.handle(CHANNELS.prompt, (_e, text: string, attachments?: ChatAttachmentSend) => host.prompt(text, attachments));
ipcMain.handle(CHANNELS.chatAttachments, (_e, taskId: string) => host.chatAttachments(taskId));
ipcMain.handle(CHANNELS.removeAttachment, (_e, taskId: string, id: string) => host.removeAttachment(taskId, id));
ipcMain.handle(CLOUD_SOLVE_CHANNELS.notebook, async () => {
	const result = await dialog.showSaveDialog(window!, {
		title: "Save Colab notebook", buttonLabel: "Save notebook",
		defaultPath: join(app.getPath("downloads"), "cloud-solve-colab.ipynb"),
		filters: [{ name: "Colab notebook", extensions: ["ipynb"] }],
	});
	return result.canceled || !result.filePath ? undefined : saveCloudColabNotebook(result.filePath);
});
// The native picker supplies paths; the renderer can only select its current task.
ipcMain.handle(CLOUD_SOLVE_CHANNELS.reviewGrid, (_e, scope: WorkflowScope, meshSha256: string) =>
	host.exportReviewGridColab(scope, meshSha256, join(import.meta.dirname, "review-grid-runtime"), async () => {
		const result = await dialog.showOpenDialog(window!, {
			title: "Save Colab validation ZIP and notebook", buttonLabel: "Save validation files here",
			defaultPath: app.getPath("downloads"), properties: ["openDirectory", "createDirectory"],
			message: "Choose a folder for the selected grid's thermal validation study.",
		});
		return result.canceled ? undefined : result.filePaths[0];
	}));
ipcMain.handle(CLOUD_SOLVE_CHANNELS.export, (_e, scope: WorkflowScope) => host.exportCloudSolve(scope, async () => {
	const result = await dialog.showSaveDialog(window!, {
		title: "Export cloud solve package", buttonLabel: "Export package folder",
		defaultPath: join(app.getPath("downloads"), `thermal-cloud-${Date.now()}`),
		message: "Choose a new package folder name. The current task's accepted mesh and inputs will be frozen there.",
	});
	return result.canceled ? undefined : result.filePath;
}));
ipcMain.handle(CLOUD_SOLVE_CHANNELS.import, (_e, scope: WorkflowScope) => host.importCloudSolve(scope, async () => {
	const result = await dialog.showOpenDialog(window!, {
		title: "Import cloud solve results", buttonLabel: "Verify and import",
		message: "Choose the downloaded return folder or its result manifest for this task.",
		properties: ["openDirectory", "openFile"], filters: [{ name: "Cloud result manifest", extensions: ["json"] }],
	});
	return result.canceled ? undefined : result.filePaths[0];
}));
ipcMain.handle(WORKFLOW_CHANNELS.read, (_e, scope: WorkflowScope) => host.simulationWorkflow(scope));
ipcMain.handle(WORKFLOW_CHANNELS.revealEvidence, (_e, scope: WorkflowScope, id: string) => shell.showItemInFolder(host.cadHistoryEvidenceFile(scope, id)));
ipcMain.handle(WORKFLOW_CHANNELS.cancelCandidateMeshPreview, (_e, scope: WorkflowScope) => host.cancelCandidateMeshPreview(scope));
ipcMain.handle(WORKFLOW_CHANNELS.interfaceSurface, (_e, scope: WorkflowScope,identity:string,id:string,includeSource?:boolean)=>host.previewInterfaceSurface(scope,identity,id,includeSource === true));
ipcMain.handle(WORKFLOW_CHANNELS.candidateMeshPreview, (_e, scope: WorkflowScope, identity: string, id: string, selection) => host.previewCandidateMesh(scope, identity, id, selection));
ipcMain.handle(WORKFLOW_CHANNELS.domainPreview, (_e, scope: WorkflowScope, identity: string, diagnostics?: unknown) => host.previewWorkflowDomains(scope, identity, diagnostics));
ipcMain.handle(WORKFLOW_CHANNELS.cancelDomainPreview, (_e, scope: WorkflowScope) => host.cancelWorkflowDomainPreview(scope));
ipcMain.handle(WORKFLOW_CHANNELS.meshPreview, (_e, scope: WorkflowScope, identity: string, selection?: HistoricalMeshSelection) => host.previewWorkflowMesh(scope, identity, selection));
ipcMain.handle(WORKFLOW_CHANNELS.viewport, (_e, scope: WorkflowScope, artifact: WorkflowViewportArtifact, selection?: HistoricalMeshSelection) => host.workflowViewport(scope, artifact, selection));
ipcMain.handle(WORKFLOW_CHANNELS.historicalMeshSection, (_e, scope: WorkflowScope, runId: string, request: HistoricalSectionRequest) =>
	host.readHistoricalWorkflowSection(scope, runId, request));
ipcMain.handle(WORKFLOW_CHANNELS.historicalMeshPreview, (_e, scope: WorkflowScope, runId: string, selection?: HistoricalMeshSelection) =>
	host.previewHistoricalWorkflowMesh(scope, runId, selection));
ipcMain.handle(WORKFLOW_CHANNELS.preview, (_e, scope: WorkflowScope, modelId: string, manual?: boolean | "selected") => host.previewWorkflowModel(scope, modelId, manual));
ipcMain.handle(WORKFLOW_CHANNELS.action, async (_e, scope: WorkflowScope, action: WorkflowAction) => {
	if(action?.kind==="candidate-mesh-show-evidence"){
		const file=await host.candidateMeshEvidence(scope,action.identity,action.id,action.target);
		if(action.target==="case"){const problem=await shell.openPath(file);if(problem)throw new Error(problem);}
		else shell.showItemInFolder(file);
		return host.simulationWorkflow(scope);
	}
	if (action?.kind === "candidate-mesh-load-contact-audit") return host.loadCandidateContactAudit(scope,action.identity,action.id,async()=>{
		const result=await dialog.showOpenDialog(window!,{title:"Load source contact audit evidence",buttonLabel:"Load audit",properties:["openFile"],filters:[{name:"Source contact audit",extensions:["json"]}]});
		return result.canceled?undefined:result.filePaths[0];
	});
	if (action?.kind === "candidate-mesh-select") return host.selectCandidateMesh(scope, action.identity, async () => {
		const result = await dialog.showOpenDialog(window!, { title: "Select a source-bound candidate mesh", buttonLabel: "Review candidate", properties: ["openDirectory"] });
		return result.canceled ? undefined : result.filePaths[0];
	});
	if (action?.kind !== "case-preparation-open") return host.simulationWorkflowAction(scope, action);
	const problem = await shell.openPath(await host.checkedCaseFolder(scope, action.id));
	if (problem) throw new Error(problem);
	return host.simulationWorkflow(scope);
});
ipcMain.handle(CHANNELS.importAttachments, async (_e, taskId: string, paths?: string[], selection?: "files" | "folder") => {
	host.chatAttachments(taskId);
	if (selection !== undefined && selection !== "files" && selection !== "folder") throw new Error("Invalid attachment picker selection.");
	if (paths === undefined) {
		const result = await dialog.showOpenDialog(window!, selection === "folder" ? { title: "Attach a reference folder", buttonLabel: "Attach folder", properties: ["openDirectory"] } : { title: "Attach STEP models, documents or ZIP archives", buttonLabel: "Attach", properties: ["openFile", "multiSelections"], filters: [{ name: "STEP models, documents and ZIP archives", extensions: [...CHAT_ATTACHMENT_EXTENSIONS] }, { name: "All files", extensions: ["*"] }] });
		if (result.canceled) return { ...host.chatAttachments(taskId), errors: [] };
		paths = result.filePaths;
	}
	return host.importAttachments(taskId, paths);
});
ipcMain.handle(CHANNELS.abort, () => host.abort());
ipcMain.handle(CHANNELS.respondReview, (_e, id: string, decision: ReviewDecision) => host.respondReview(id, decision));
ipcMain.handle(CHANNELS.respondMesh, (_e, id: string, decision: MeshDecision) => host.respondMesh(id, decision));
ipcMain.handle(CHANNELS.setApiKey, (_e, provider: string, key: string) => host.setApiKey(provider, key));
ipcMain.handle(CHANNELS.refreshModelCatalog, (event, provider: unknown) => {
	if (event.sender !== window?.webContents || event.senderFrame?.parent !== null) throw new Error("Refresh models from the ThermalSim settings window.");
	return host.refreshModelCatalog(provider);
});
ipcMain.handle(CHANNELS.addEndpoint, (_e, endpoint: CustomEndpoint) => host.addEndpoint(endpoint));
ipcMain.handle(CHANNELS.selectModel, (_e, provider: string, id: string, effort?: EffortLevel) => host.selectModel(provider, id, effort));
ipcMain.handle(CHANNELS.openProject, (_e, name: string, existingOnly?: boolean) => {
	collaboration.assertProjectCanChange();
	return host.open(name, existingOnly === true);
});
ipcMain.handle(CHANNELS.createProject, (_e, name: unknown) => {
	collaboration.assertProjectCanChange();
	return host.createProject(name);
});
ipcMain.handle(CHANNELS.renameProject, (event, project: string, name: unknown) => {
	if (event.sender !== window?.webContents || event.senderFrame?.parent !== null) throw new Error("Manage projects from the ThermalSim workbench.");
	collaboration.assertProjectCanChange();
	return host.renameProject(project, name);
});
ipcMain.handle(CHANNELS.reviewProjectDeletion, (event, project: string) => {
	if (event.sender !== window?.webContents || event.senderFrame?.parent !== null) throw new Error("Manage projects from the ThermalSim workbench.");
	collaboration.assertProjectCanChange();
	return host.reviewProjectDeletion(project);
});
ipcMain.handle(CHANNELS.deleteProject, (event, project: string, token: string) => {
	if (event.sender !== window?.webContents || event.senderFrame?.parent !== null) throw new Error("Manage projects from the ThermalSim workbench.");
	collaboration.assertProjectCanChange();
	return host.deleteProject(project, token, path => shell.trashItem(path));
});
ipcMain.handle(CHANNELS.tutorials, () => loadTutorials(resources.tutorials));
// Paths come from the native dialog, or from files dropped on the window (resolved in the preload).
ipcMain.handle(CHANNELS.importModels, async (_e, paths?: string[]) => {
	if (!paths?.length) {
		const r = await dialog.showOpenDialog(window!, {
			title: "Import a 3D model",
			buttonLabel: "Import",
			properties: ["openFile", "multiSelections"],
			filters: [{ name: "STEP files", extensions: ["step", "stp", "STEP", "STP"] }],
		});
		if (r.canceled || r.filePaths.length === 0) return undefined;
		paths = r.filePaths;
	}
	return host.importModels(paths);
});
ipcMain.handle(CHANNELS.importResults, async () => {
	const r = await dialog.showOpenDialog(window!, {
		title: "Import earlier results",
		message: "Choose a project folder, its cases folder, or single case folders from this app.",
		buttonLabel: "Import",
		properties: ["openDirectory", "multiSelections"],
	});
	if (r.canceled || r.filePaths.length === 0) return undefined;
	return host.importResults(r.filePaths);
});
ipcMain.handle(CHANNELS.projectContents, () => host.projectContents());
ipcMain.handle(CHANNELS.checkCaseExport, (_e, selection) => host.checkCaseExport(selection));
ipcMain.handle(CHANNELS.caseExportChecks, () => host.caseExportChecks());
ipcMain.handle(CHANNELS.exportCase, (_e, request) => host.exportCase(request, async check => {
	const name = check.label.toLowerCase().replace(/[^a-z0-9]+/g,"-").slice(0,48) || "thermal-case";
	const options = {title:"Export OpenFOAM package",defaultPath:join(app.getPath("downloads"),`${name}-${check.selection.mode}-${check.selection.start}.tar.gz`),filters:[{name:"OpenFOAM export archive",extensions:["tar.gz"]}]};
	const result = window ? await dialog.showSaveDialog(window,options) : await dialog.showSaveDialog(options);
	return result.canceled ? undefined : result.filePath;
}));
ipcMain.handle(CHANNELS.deleteProjectItems, (_e, request) => host.deleteProjectItems(request, path => shell.trashItem(path)));
ipcMain.handle(CHANNELS.previewModel, (_e, path: string, manual?: boolean | "selected") => host.previewModel(path, manual));
ipcMain.handle(CHANNELS.cancelModelPreview, () => host.cancelModelPreview());
ipcMain.handle(CHANNELS.previewMesh, (_e, runId: string, selected?: boolean) => host.previewMesh(runId, selected === true));
ipcMain.handle(CHANNELS.openRun, (_e, runId: string, selected?: boolean) => host.openRun(runId, selected === true));
ipcMain.handle(CHANNELS.readRunSummary, (_e, runId: string) => host.readRunSummary(runId));
ipcMain.handle(CHANNELS.openStudy, (_e, id: string) => host.openStudy(id));
ipcMain.handle(CHANNELS.openReport, async (_e, id: string) => {
	const problem = await shell.openPath(host.reportHtml(id));
	if (problem) throw new Error(problem);
});
ipcMain.handle(CHANNELS.spreaderFigure, (_e, project, runId, figure) => host.spreaderFigure(project, runId, figure));
ipcMain.handle(CHANNELS.revealSpreaderArtifact, (_e, project, runId, name) => shell.showItemInFolder(host.spreaderArtifact(project, runId, name)));
// A report is printed in a hidden, sandboxed window without JavaScript; the user chooses where the PDF goes.
ipcMain.handle(CHANNELS.saveReportPdf, async (_e, id: string) => {
	const html = host.reportHtml(id);
	const name = `${host.reportTitle(id).replace(/[\\/:*?"<>|]+/g, "-").slice(0, 80) || "report"}.pdf`;
	const r = await dialog.showSaveDialog(window!, { title: "Save report as PDF", defaultPath: name, filters: [{ name: "PDF", extensions: ["pdf"] }] });
	if (r.canceled || !r.filePath) return undefined;
	const printer = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
	try {
		printer.webContents.on("will-navigate", (e) => e.preventDefault());
		await printer.loadFile(html);
		const pdf = await printer.webContents.printToPDF({ pageSize: "A4", printBackground: true, preferCSSPageSize: true });
		writeFileSync(r.filePath, pdf);
		return r.filePath;
	} finally {
		printer.destroy();
	}
});
ipcMain.handle(CHANNELS.materials, () => host.materialLibrary());
ipcMain.handle(CHANNELS.saveMaterial, (_e, entry: UserMaterialInput, acceptWarnings: boolean, replaceExisting?: boolean) => host.saveMaterial(entry, acceptWarnings === true, replaceExisting === true));
ipcMain.handle(CHANNELS.deleteMaterial, (_e, id: string) => host.deleteMaterial(id));
ipcMain.handle(CHANNELS.startTutorial, async (_e, id: string) => {
	const tutorial = loadTutorials(resources.tutorials).find((t) => t.id === id);
	if (!tutorial) throw new Error(`Unknown tutorial ${id}.`);
	const prompt = tutorialPrompt(tutorial);
	collaboration.assertProjectCanChange();
	await host.open("tutorials");
	await host.prompt(prompt);
});

app.whenReady().then(async () => {
	// Expose the workbench controls to macOS accessibility clients even after a locked-screen restart.
	if (process.platform === "darwin") app.setAccessibilitySupportEnabled(true);
	app.dock?.setIcon(join(import.meta.dirname, "renderer", "app-icon.png"));
	await host.restoreProject();
	createWindow();
});

// Native Quit (including the .command controls) must finish the same cleanup
// as closing the last window, before Electron tears down the process.
let quitting = false;
let shutdownComplete = false;
app.on("before-quit", (event) => {
	if (shutdownComplete) return;
	event.preventDefault();
	if (quitting) return;
	quitting = true;
	cloudTargets.close();
	void Promise.allSettled([host.dispose(), collaboration.dispose()]).then(results => {
		for (const result of results) if (result.status === "rejected") console.error("Shutdown failed:", result.reason);
	}).finally(() => {
		shutdownComplete = true;
		app.quit();
	});
});
app.on("window-all-closed", () => app.quit());
process.on("SIGUSR2", () => app.quit());
