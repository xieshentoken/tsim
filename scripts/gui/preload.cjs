const { contextBridge, ipcRenderer } = require("electron");
const invoke = (name, ...args) => ipcRenderer.invoke("qa:call", name, ...args);
const events = (name) => (callback) => {
	const listener = (_event, value) => callback(value);
	ipcRenderer.on("qa:" + name, listener);
	return () => ipcRenderer.removeListener("qa:" + name, listener);
};
const api = {};
for (const name of ["reviewGridCheckpointStatus", "chooseReviewGridReturnDirectory", "importReviewGridCheckpoint", "openReviewGridCheckpoint", "checkpointContinuousSurface", "exportReviewGridColab"]) api[name] = (...args) => invoke(name, ...args);
for (const name of ["saveCloudColabNotebook", "exportCloudSolve", "importCloudSolve", "revealCadHistoryEvidence", "simulationWorkflow", "simulationWorkflowAction", "previewWorkflowModel", "previewWorkflowMesh", "previewWorkflowDomains", "cancelWorkflowDomainPreview", "previewHistoricalWorkflowMesh", "readHistoricalWorkflowSection"]) api[name] = (...args) => invoke(name, ...args);
api.workflowViewport = (...args) => invoke("workflowViewport", ...args);
api.workspaceActivity = () => invoke("workspaceActivity");
for (const name of ["saveCloudColabSetup", "cloudJobStatus", "connectCloudJobTarget", "prepareCloudJob", "approveCloudJob",
	"reconnectCloudJob", "resumeCloudJob", "cancelCloudJob", "retrieveCloudJob"]) api[name] = (...args) => invoke(name, ...args);
api.collaboration = Object.fromEntries([
	"overview", "connectionState", "configure", "connect", "disconnect", "shareConnection", "clearConnectionShare",
	"openChatGPT", "preview", "publish", "publishSavedDraft", "list",
	"details", "result", "validate", "importCad", "importBrowserCadModel", "saveCadSource", "reject", "adopt", "adoptAndContinue", "continueSimulation", "revoke", "copyInstructions",
	"browserStepPreview", "browserStepState", "startBrowserStep", "cancelBrowserStep",
].map(name => [name, (...args) => invoke("collaboration:" + name, ...args)]));
for (const name of ["saveContourView", "exportContourImage"]) api[name] = (...args) => invoke(name, ...args);
for (const name of ["researchSettings", "saveResearchSettings"]) api[name] = (...args) => invoke(name, ...args);
for (const name of ["status","history","tasks","taskAction","sampleSlice","sampleFlowSlice","prompt","chatAttachments","importAttachments","removeAttachment","abort","respondReview","respondMesh","setApiKey","refreshModelCatalog","addEndpoint","selectModel","openProject","tutorials","importModels","importResults","projectContents","caseExportChecks","checkCaseExport","exportCase","deleteProjectItems","openRun","readRunSummary","openStudy","previewModel","cancelModelPreview","previewMesh","materials","saveMaterial","deleteMaterial","startTutorial"]) api[name] = (...args) => invoke(name, ...args);
api.createProject = name => invoke("createProject", name);
api.renameProject = (project, name) => invoke("renameProject", project, name);
api.reviewProjectDeletion = project => invoke("reviewProjectDeletion", project);
api.deleteProject = (project, token) => invoke("deleteProject", project, token);
api.pathForFile = (file) => file.name;
api.onAgentEvent = events("agent");
api.onReviewRequest = events("review");
api.onMeshRequest = events("mesh");
api.onView = events("view");
contextBridge.exposeInMainWorld("thermal", api);
contextBridge.exposeInMainWorld("__thermalQA", {
	trigger: (name, payload) => ipcRenderer.invoke("qa:trigger", name, payload),
	calls: () => ipcRenderer.invoke("qa:calls"),
	setFailure: (name) => ipcRenderer.invoke("qa:failure", name),
});
