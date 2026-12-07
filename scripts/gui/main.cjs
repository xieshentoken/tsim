// Isolated Electron renderer harness. Nothing here is imported by the production app.
const { app, BrowserWindow, ipcMain } = require("electron");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
if (process.env.THERMAL_GUI_DESKTOP_DIALOG) globalThis.__thermalDesktopSelection = require(process.env.THERMAL_GUI_DESKTOP_DIALOG).computerUseSelection;
const fixture = JSON.parse(readFileSync(process.env.THERMAL_GUI_FIXTURE, "utf8"));
const contours = process.env.THERMAL_GUI_CONTOURS ? require(process.env.THERMAL_GUI_CONTOURS).contourBackend(process.env.THERMAL_GUI_PROFILE) : undefined;
const state = { calls: [], failure: "", previewVersion:0, activeId:"fixture-a", tasks:[{id:"fixture-a",title:"Earlier conversation",updatedAt:new Date().toISOString(),archived:false}], histories:{"fixture-a":[]}, attachments:{"fixture-a":[]}, attachmentCounter:0, attachmentAbort:0, exportChecks:[], exportCounter:0 };
const { multiSolidFlowView, sampleFlowSection } = require("./flow-section-fixture.cjs");
const historicalSection = require("./historical-section-fixture.cjs");
const { createCloudJobFixture } = require("./cloud-job-fixture.cjs");
const taskList=()=>({activeId:state.activeId,tasks:state.tasks});
const projectTasks = new Map();
function openFixtureProject(project) {
	projectTasks.set(fixture.status.project, taskList());
	const saved = projectTasks.get(project);
	if (saved) {
		state.activeId = saved.activeId;
		state.tasks = saved.tasks;
	}
	fixture.status.project = fixture.contents.project = project;
	return { status: { ...fixture.status, taskId: state.activeId }, tasks: taskList() };
}
const workflow = new Map();
let finishSetupPreparation;
let finishStepInspection;
const pendingModelWindowViews = new Map();
const holdModelWindowView = (kind, hold = state.failure === "model-window:hold") => hold
	? new Promise(resolve => pendingModelWindowViews.set(kind, resolve)) : Promise.resolve();
const collaboration = fixture.collaboration ? require("./collaboration-fixture.cjs")(fixture.status.project, taskList) : undefined;
let research = { enabled: true, provider: "public", searxngUrl: "", hasBraveKey: false };
for (const key of ["appData", "userData", "sessionData", "logs", "crashDumps", "temp"]) app.setPath(key, process.env.THERMAL_GUI_PROFILE);
app.setName("ThermalSim GUI validation");
let window;
const emit = (kind, payload) => {
	if (kind === "view" && !payload.bundle.preview && contours) payload.contour = contours.prepare(payload);
	window.webContents.send("qa:" + kind, payload);
};
const checkpointFixture = require("./review-checkpoint-fixture.cjs").createReviewCheckpointFixture({ fixture, emit, surface });
const activitySnapshot = () => ({ project: fixture.status.project, taskId: state.activeId, activity: state.activity });
function setActivity(activity) {
	state.activity = activity;
	emit("agent", { kind: "workspaceActivity", snapshot: activitySnapshot() });
}
function surface(preview, existingBundle) {
	const bundle = structuredClone(existingBundle || fixture.surface);
	for (const patch of bundle.patches) {
		patch.positionsMm = Float32Array.from(patch.positionsMm);
		patch.triangles = Uint32Array.from(patch.triangles);
		patch.temperatureC = Float32Array.from(patch.temperatureC);
		if (patch.faceTemperatureC) patch.faceTemperatureC = Float32Array.from(patch.faceTemperatureC);
		if (patch.faceEdges) patch.faceEdges = Uint32Array.from(patch.faceEdges);
	}
	if (preview) { bundle.preview = preview; bundle.previewNote = existingBundle?.previewNote ?? (preview === "mesh" ? "120,096 cells" : "Model preview"); }
	return bundle;
}
const status = (entry) => ({ runId: entry.runId, state: entry.state, iteration: entry.iterations, residuals: {}, logTail: [], cores: 4 });
const exportCheck = selection => {
	const serial=++state.exportCounter;
	const blocked=state.failure==="export:blocked";
	const check={id:"export-check-"+serial,project:fixture.contents.project,selection:structuredClone(selection),label:selection.target==="run"?fixture.contents.runs.find(r=>r.runId===selection.runId)?.title??selection.runId:"Current setup",checkedAt:new Date(Date.now()+serial).toISOString(),ready:!blocked,files:selection.mode==="solver"?24:12,bytes:120000,fingerprint:String(serial).padStart(64,"0"),findings:[{level:blocked?"error":"info",message:blocked?"Required regional mesh file is missing.":selection.mode==="solver"?"Region meshes, initial fields and solver dictionaries are present.":"Source STEP, setup and remote preparation scripts are included."},{level:"warning",message:"Target: ESI/OpenCFD OpenFOAM v2512. Recheck the destination environment."}]};
	state.exportChecks.push(check);return check;
};
const checks = [{ name: "Energy balance", status: "pass", detail: "UI fixture: energy check" }, { name: "Hand estimate", status: "warning", detail: "UI fixture: review this stated limitation" }];
const values = [{ metric: "heatedSurfaceTemperature", value: 35.96, unit: "°C", where: "maximum on heater" }, { metric: "pressureDrop", value: 256.8, unit: "Pa", where: "inlet to outlet" }, { metric: "thermalResistance", value: .0548, unit: "K/W", where: "heater to coolant" }];
const cloudJobActions = new Set(["cloudJobStatus", "connectCloudJobTarget", "prepareCloudJob", "approveCloudJob",
	"reconnectCloudJob", "resumeCloudJob", "cancelCloudJob", "retrieveCloudJob"]);
const cloudJobs = createCloudJobFixture({
	activeScope: () => ({ project: fixture.status.project, taskId: state.activeId }),
	readWorkflow: key => workflow.get(key),
	acceptMesh: (scope, mesh) => {
		const item = { kind: "notice", noticeType: "cloudMeshAcceptance", entryId: "mesh-accepted-" + mesh.jobId,
			timestamp: new Date().toISOString(), text: `Cloud mesh accepted on runtime. ${mesh.cells.toLocaleString("en")} cells passed strict checkMesh on ${mesh.targetLabel}. Mesh job ${mesh.jobId}. Review Simulation Setup for in-place solver approval.` };
		const history = state.histories[scope.taskId];
		if (!history.some(entry => entry.entryId === item.entryId)) history.push(item);
		emit("agent", { kind: "cloudMeshAcceptance", ...scope, item });
	},
	acceptResult: (scope, job, view) => {
		const runId = "colab-fixture@1774497600000";
		const run = { ...fixture.contents.runs[0], title: "Colab fixture return", runId };
		if (!fixture.contents.runs.some(entry => entry.runId === runId)) fixture.contents.runs.push(run);
		const hottest = { metric: "maxTemperature", value: 35.96, unit: "°C", where: "plate at (0.25, 0.25, 0) mm" };
		view.execution = { ...view.execution, ...(job.residentMesh && { attemptId: "in-place-" + job.id, fingerprint: view.setup.hash,
			mesh: { cells: job.residentMesh.cells, checkMeshPassed: true, regions: job.residentMesh.regions.map(region => region.name) } }),
			stage: "verified", message: "Cloud results passed local verification.",
			metrics: [hottest], verification: checks, run: status(run) };
		view.viewportArtifact = { kind: "result", attemptId: view.execution.attemptId, fingerprint: view.execution.fingerprint, runId };
		if (view.analysis) view.analysis = { ...view.analysis, stage: "verified", message: view.execution.message, runId };
		const item = { kind: "solverResult", outcome: "completed", text: "Cloud result verified", entryId: "returned-" + job.id,
			evidence: { version: 1, scope, attemptId: view.execution.attemptId, runId, reportEligible: true,
				hottest, checks: checks.filter(check => check.status === "warning"), guidance: "云端回传已通过本地核验。" } };
		const history = state.histories[scope.taskId];
		if (!history.some(entry => entry.entryId === item.entryId)) {
			history.push(item);
			emit("agent", { kind: "solverResult", ...scope, item });
		}
		return runId;
	},
});
ipcMain.handle("qa:call", async (_event, name, ...args) => {
	state.calls.push({ name, args:name==="exportContourImage"?[{key:args[0]?.key,bytes:args[0]?.dataUrl?.length}]:args });
	if (state.failure === name) throw new Error("UI fixture failure: " + name);
	if (cloudJobActions.has(name)) return cloudJobs(name, args[0], args[1], state.failure);
	if (name.startsWith("collaboration:")) {
		const action = name.slice("collaboration:".length);
		if (!collaboration || ["receive", "setAutomaticStepStatus", "setContinuation", "saveCadDraft", "authorizeConnection", "setBrowserStepStatus"].includes(action) ||
			!Object.hasOwn(collaboration, action)) throw new Error("Unexpected collaboration fixture action: " + action);
		return collaboration[action](...args);
	}
	switch (name) {
		case "reviewGridCheckpointStatus":
		case "chooseReviewGridReturnDirectory":
		case "importReviewGridCheckpoint":
		case "openReviewGridCheckpoint":
		case "checkpointContinuousSurface":
		case "exportReviewGridColab": return checkpointFixture.call(name, args, state.failure);
		case "revealCadHistoryEvidence": {
			const [{ project, taskId }, id] = args;
			if (project !== fixture.status.project || taskId !== state.activeId || !workflow.get(JSON.stringify([project, taskId]))?.processingHistory?.some(item => item.id === id && item.evidence))
				throw new Error("Evidence is no longer available.");
			return;
		}
		case "saveCloudColabSetup": return "/fixture/My Files/thermal-colab-setup.py";
		case "saveCloudColabNotebook": return state.failure === "cloud:cancel" ? undefined : "/fixture/downloads/cloud-solve-colab.ipynb";
		case "exportCloudSolve":
		case "importCloudSolve": {
			const [{ project, taskId }] = args;
			if (project !== fixture.status.project || taskId !== state.activeId) throw new Error("Workflow scope changed");
			const view = workflow.get(JSON.stringify([project, taskId]));
			if (state.failure === "cloud:cancel") return undefined;
			if (name === "exportCloudSolve") {
				if (view.execution?.stage !== "mesh_ready") throw new Error("Export requires an accepted mesh.");
				return { exportId: "cloud-fixture", caseId: "accepted-case", path: "/fixture/exports/cloud-fixture" };
			}
			view.execution = { ...view.execution, stage: "verified", message: "Cloud result verified",
				metrics: values, verification: checks, run: status(fixture.contents.runs[0]) };
			view.viewportArtifact = { kind: "result", attemptId: view.execution.attemptId, fingerprint: view.execution.fingerprint, runId: view.execution.run.runId };
			return view;
		}
		case "simulationWorkflow":
		case "simulationWorkflowAction": {
			const [{ project, taskId }, action] = args;
			if (project !== fixture.status.project || taskId !== state.activeId) throw new Error("Workflow scope changed");
			const key = JSON.stringify([project, taskId]);
			const view = workflow.get(key) ?? { draft: { taskId, revision: 0 }, models: [], setupProblems: [] };
			if (!action) return view;
			if (action.kind === "engineer-bind-attachment" && state.failure === "step-inspection:hold") {
				const pending = new Promise(resolve => { finishStepInspection = resolve; });
				setActivity({ kind: "stepInspection", detail: "Reading the STEP geometry" });
				const reason = await pending;
				if (reason) {
					const item = { kind: "notice", noticeType: "workflowFailure", entryId: "fixture-step-inspection", text: "STEP inspection failed. " + reason };
					state.histories[taskId].push(item);
					emit("agent", { kind: "workflowFailure", project, taskId, item });
				}
				setActivity(undefined);
				return { ...view, cadInspectionError: reason };
			}
			if (fixture.modelReview && action.kind === "model-review-confirm") {
				if (action.identity !== view.modelReview.identity) throw new Error("Stale review identity");
				const step = view.modelReview.steps.find(row => row.step === action.step);
				if (step.status === "blocked" && step.canAcknowledge) step.acknowledged = true;
				else step.status = "confirmed";
				return view;
			}
			if (fixture.modelReview && action.kind === "model-review-edit") {
				if (action.identity !== view.modelReview.identity) throw new Error("Stale review identity");
				view.modelReview.identity += "-edit";
				view.modelReview.previewIdentity += "-edit";
				view.modelReview.steps.forEach(row => { if (row.step !== "inspection") row.status = "pending"; });
				return view;
			}
			if (action.kind === "reverify-result") {
				if (action.attemptId !== view.execution?.attemptId || action.runId !== view.execution?.run?.runId) throw new Error("This verification request no longer matches the current saved run.");
				return view;
			}
			if (action.kind === "solver-diagnose") {
				if (action.attemptId !== view.execution?.attemptId || view.execution.stage !== "failed") throw new Error("Stale fixture attempt");
				view.solverDiagnosis = view.diagnosisFixture;
				return view;
			}
			if (action.kind === "case-preparation-open" && view.preparation?.stage === "mesh_ready" && action.id === view.preparation.id) return view;
			if (view.setup?.hash !== action.specHash || view.draft.revision !== action.revision) throw new Error("Stale fixture approval");
			if (action.kind === "solver-precheck") {
				if (action.attemptId !== view.execution?.attemptId || view.execution.stage !== "mesh_ready") throw new Error("Stale fixture attempt");
				view.execution.precheck = view.precheckFixture;
				return view;
			}
			if (action.kind === "prepare") {
				if (state.failure === "workflow:hold-prepare") await new Promise(resolve => { finishSetupPreparation = resolve; });
				view.execution = {
					stage: "mesh_ready", attemptId: "fixture-attempt", fingerprint: view.setup.hash,
					message: "Checks passed", mesh: { cells: 4200, regions: [], checkMeshPassed: true, conformalInterfaces: [{ regions: ["al", "pc"], faces: 44 }] },
				};
			}
			else if (action.kind === "case-mesh-return" && action.attemptId === view.meshReturn?.attemptId &&
				view.meshReturn.candidateIds.includes(action.caseId)) {
				view.execution = { stage: "mesh_ready", attemptId: "returned-attempt", fingerprint: view.setup.hash,
					message: "Returned mesh passed strict checks.", mesh: { cells: 4200, regions: [], checkMeshPassed: true,
						coverPorts: [{ region: "coolant", patch: "inlet", areaM2: 30.54e-6,
							comparison: { openAreaM2: 30.20e-6, differenceM2: 0.34e-6, toleranceM2: 0.97e-6, passed: true } }] } };
				view.preparation = { stage: "mesh_ready", id: "returned-preparation", setupFingerprint: view.setup.hash,
					case: { directory: "cases/returned-fixture", attemptId: "returned-attempt", inputsSha256: "6".repeat(64) } };
				delete view.meshReturn;
			}
			else if (action.kind === "start" && action.attemptId === view.execution?.attemptId) view.execution = {
				...view.execution, stage: "verified", message: "Results passed verification",
				metrics: values, verification: checks, run: status(fixture.contents.runs[0]),
			};
			else if (action.kind === "case-preparation-approve-mesh" && view.preparation?.meshRepair?.id === action.id) view.preparation = {
				...view.preparation, stage: "preparing_case", message: "Preparing the approved retry",
			};
			else throw new Error("Unexpected workflow action");
			return view;
		}
		case "saveContourView": return contours.save(args[0]);
		case "exportContourImage": return contours.export(args[0],state.failure==="contour:export-cancel");
		case "researchSettings": return research;
		case "saveResearchSettings": {
			const input=args[0];
			research={enabled:input.enabled,provider:input.provider,searxngUrl:input.searxngUrl,hasBraveKey:input.braveApiKey===undefined?research.hasBraveKey:!!input.braveApiKey};
			return research;
		}
		case "status": return { ...fixture.status,taskId:state.activeId,...(state.failure==="model-missing"?{model:undefined}:{}) };
		case "workspaceActivity": return activitySnapshot();
		case "openProject": {
			const [project, existingOnly] = args;
			if (!fixture.status.projects.includes(project)) {
				if (existingOnly) throw new Error("Fixture project no longer exists");
				fixture.status.projects.push(project);
			}
			return openFixtureProject(project);
		}
		case "createProject": {
			const project = args[0].trim().replace(/\s+/g, "-");
			if (fixture.status.projects.includes(project)) throw new Error("A project named " + project + " already exists.");
			const id = "project-" + project;
			projectTasks.set(project, { activeId: id, tasks: [{ id, title: "New conversation", updatedAt: new Date().toISOString(), archived: false }] });
			state.histories[id] = [];
			state.attachments[id] = [];
			fixture.status.projects.push(project);
			return openFixtureProject(project);
		}
		case "renameProject": {
			const [project, name] = args;
			if (!fixture.status.projects.includes(project)) throw new Error("Fixture project no longer exists");
			fixture.status.projectNames = { ...fixture.status.projectNames, [project]: name.trim() };
			return { status: {...fixture.status, taskId: state.activeId}, tasks: taskList() };
		}
		case "reviewProjectDeletion": {
			const [project] = args;
			return { project, name: fixture.status.projectNames?.[project] ?? project, token: `review-${project}`,
				projectDirectory: `/fixture/ThermalSim/projects/${project}`, externalReturns: [], preservedReturns: [] };
		}
		case "deleteProject": {
			const [project, token] = args;
			if (token !== `review-${project}`) throw new Error("Review the fixture before confirming");
			fixture.status.projects = fixture.status.projects.filter(name => name !== project);
			if (fixture.status.projectNames) delete fixture.status.projectNames[project];
			return fixture.status.project === project ? openFixtureProject(fixture.status.projects[0]) :
				{ status: {...fixture.status, taskId: state.activeId}, tasks: taskList() };
		}
		case "refreshModelCatalog": {
			if (args[0] !== "saved") throw new Error("Expected a batch refresh of saved providers");
			fixture.status.providerModelCatalogs = { openai: {
				refreshedAt: new Date().toISOString(), reportedCount: 2, selectableCount: 1,
				otherModelIds: ["new-reported-model"],
			} };
			return [{ provider: "openai", status: "updated" },
				{ provider: "deepseek", status: "failed", message: "The saved key does not have permission to list models (403)." },
				{ provider: "opencode-go", status: "updated" }];
		}
		case "selectModel": {
			const model=fixture.status.models.find(m=>m.provider===args[0] && m.id===args[1]);
			if(!model)throw new Error("Unknown fixture model");
			if(args[2]!==undefined)model.effort=args[2];
			fixture.status.model={...model};
			fixture.status.contextUsage={tokens:32000,contextWindow:model.contextWindow,percent:32000/model.contextWindow*100};
			return;
		}
		case "tasks": return taskList();
		case "taskAction": {
			const a=args[0];
			if(a.kind==="create") {const id="fixture-"+state.tasks.length;state.tasks.push({id,title:a.title || "New task",runId:a.runId,updatedAt:new Date().toISOString(),archived:false});state.histories[id]=[];state.attachments[id]=[];state.activeId=id;}
			if(a.kind==="switch")state.activeId=a.id;
			if(a.kind==="rename")state.tasks.find(t=>t.id===a.id).title=a.title;
			if(a.kind==="archive")state.tasks.find(t=>t.id===a.id).archived=a.archived;
			if(a.kind==="delete") {
				state.tasks.find(task=>task.id===a.id).deleted=true;
				if(state.activeId===a.id) state.activeId=state.tasks.find(task=>!task.deleted&&!task.archived).id;
			}
			if(a.kind==="restoreDeleted") delete state.tasks.find(task=>task.id===a.id).deleted;
			return taskList();
		}
		case "sampleFlowSlice": return sampleFlowSection(args[0],state.failure);
		case "sampleSlice": {
			const request=args[0],behavior=state.failure;
			if(request.region==="cover")return {request,patch:null,rangeC:null};
			if(behavior==="empty-plate" && request.region==="plate")return {request,patch:null,rangeC:null};
			if(behavior==="fail-plate" && request.region==="plate")throw new Error("UI fixture failure: plate sampling");
			if(behavior==="slowSlices")await new Promise(resolve=>setTimeout(resolve,1200));
			const fluid=request.region==="coolant",lo=(fluid?25:40)+(behavior==="slowSlices"?50:0),hi=lo+(fluid?5:10);
			const axis={x:0,y:1,z:2}[request.axis],other=[0,1,2].filter(a=>a!==axis);
			const positionsMm=new Float32Array(12);
			for(const [i,[x,y]]of [[0,0],[1,0],[1,1],[0,1]].entries()){
				positionsMm[i*3+axis]=request.positionMm;positionsMm[i*3+other[0]]=(fluid?20:0)+x*18;positionsMm[i*3+other[1]]=y*20;
			}
			const patch={region:request.region,regionKind:fluid?"fluid":"solid",role:"section",patch:"temperatureSlice",positionsMm,triangles:Uint32Array.from([0,1,2,0,2,3]),temperatureC:Float32Array.from([lo,hi,hi,lo])};
			state.calls.push({name:"sampleSliceResolved",args:[request]});
			return {request,patch,rangeC:[lo,hi]};
		}
		case "history": return state.histories[state.activeId];
		case "chatAttachments": {
			const taskId=args[0];
			if(state.failure==="attachments:list-slow")await new Promise(resolve=>setTimeout(resolve,350));
			if(!state.attachments[taskId])throw new Error("Unknown attachment task.");
			return {taskId,attachments:structuredClone(state.attachments[taskId])};
		}
		case "importAttachments": {
			const taskId=args[0],paths=args[1]??[args[2]==="folder"?"/fixture/reference-folder":"/fixture/part-properties.xlsx"],abort=state.attachmentAbort;
			if(taskId!==state.activeId)throw new Error("Attachment task changed.");
			if(state.failure==="attachments:cancel-dialog")return {taskId,attachments:structuredClone(state.attachments[taskId]),errors:[]};
			const errors=[];
			const stage=path=>{
				const name=path.split(/[\\/]/).at(-1),extension=name==="reference-folder"?"folder":name.split(".").at(-1).toLowerCase();
				if(!["xlsx","pdf","docx","csv","tsv","md","markdown","txt","json","yaml","yml","zip","folder","step","stp"].includes(extension)||name.startsWith("bad-")) {errors.push({name,message:"This file could not be read in the synthetic fixture."});return;}
				const id="attachment-"+(++state.attachmentCounter);
				const geometry=["step","stp"].includes(extension)?{projectFile:`.thermal/attachments/${taskId}/${id}.source.${extension}`,sha256:"a".repeat(64)}:undefined;
				state.attachments[taskId].push({id,name,extension,bytes:2048,characters:geometry?0:550,...(geometry?{geometry}:{}),...(["zip","folder"].includes(extension)?{collection:{kind:extension,files:754,expandedBytes:554315433}}:{}),warnings:name.includes("formula")?["Sheet Properties!D3 has no cached formula value."]:[],createdAt:new Date().toISOString(),status:"pending"});
			};
			const partial=state.failure==="attachments:slow-partial";
			if(partial)stage(paths[0]);
			if(state.failure==="attachments:slow"||partial)await new Promise(resolve=>setTimeout(resolve,600));
			if(abort!==state.attachmentAbort)throw new Error("Attachment import cancelled.");
			for(const path of paths.slice(partial?1:0))stage(path);
			return {taskId,attachments:structuredClone(state.attachments[taskId]),errors};
		}
		case "removeAttachment": {
			const [taskId,id]=args;
			if(taskId!==state.activeId)throw new Error("Attachment task changed.");
			state.attachments[taskId]=state.attachments[taskId].filter(file=>file.id!==id||file.status!=="pending");
			return {taskId,attachments:structuredClone(state.attachments[taskId])};
		}
		case "abort": state.attachmentAbort++; return;
		case "tutorials": return fixture.tutorials;
		case "projectContents": {
			if (state.failure === "project-navigation:running") {
				return { ...fixture.contents, runs: fixture.contents.runs.map((run, index) => index === 0 ? { ...run, state: "running" } : run) };
			}
			return fixture.contents;
		}
		case "caseExportChecks": return structuredClone(state.exportChecks);
		case "checkCaseExport": {
			if(state.failure==="export:slow")await new Promise(resolve=>setTimeout(resolve,450));
			return exportCheck(args[0]);
		}
		case "exportCase": {
			const check=state.exportChecks.find(c=>c.id===args[0].checkId&&c.project===args[0].project);
			if(!check?.ready)throw new Error("No passing completeness check.");
			if(state.failure==="export:stale")throw new Error("Files changed after the check. Check completeness again.");
			return state.failure==="export:cancel"?{cancelled:true}:{cancelled:false,path:"/fixture/exports/"+check.selection.mode+"-project.tar.gz"};
		}
		case "deleteProjectItems": {
			const request=args[0];if(request.project!==fixture.contents.project)throw new Error("Project changed");
			const deleted=[],failures=[];
			for(const item of request.items){
				if(state.failure==="delete:partial"&&item.kind==="run"){failures.push({item,message:"Trash temporarily unavailable"});continue;}
				if(item.kind==="model")fixture.contents.models=fixture.contents.models.filter(m=>m.path!==item.id);
				if(item.kind==="run"){fixture.contents.runs=fixture.contents.runs.filter(r=>r.runId!==item.id);for(const task of state.tasks)if(task.runId===item.id)delete task.runId;}
				if(item.kind==="study")fixture.contents.studies=fixture.contents.studies.filter(s=>s.id!==item.id);
				deleted.push(item);
			}
			return {deleted,failures};
		}
		case "materials": return fixture.materials;
		case "readRunSummary":
		case "openRun": {
			const entry = fixture.contents.runs.find((run) => run.runId === args[0]);
			const actual = fixture.existing?.[entry.runId];
			if (name === "openRun") {
				state.tasks.find(t=>t.id===state.activeId).runId=entry.runId;
				emit("view", { request: { runId: entry.runId, field: "T", display: "surface" }, selectedViewport: args[1] === true, bundle: surface(undefined,actual?.bundle), regionKinds: actual?.regionKinds || { plate: "solid" } });
			}
			return actual ? { title:actual.title,cells:entry.cells,status:actual.status,checks:actual.checks,metrics:actual.metrics } : { title: entry.title, cells:entry.cells, status: status(entry), checks: entry.state === "stopped" ? [{ name: "Convergence", status: "fail", detail: "UI fixture: run was stopped" }] : checks, metrics: values };
		}
		case "openStudy": return fixture.study;
		case "previewWorkflowModel": {
			const [{ project, taskId }, modelId, manual] = args;
			if (project !== fixture.status.project || taskId !== state.activeId) throw new Error("Workflow scope changed");
			const model = workflow.get(JSON.stringify([project, taskId]))?.previewModels?.find(item => item.id === modelId);
			if (!model) throw new Error("This STEP preview no longer belongs to the current task");
			const version = ++state.previewVersion;
			if (manual === true && state.failure === "viewport:external") return "external";
			if (state.failure === "previewModel:slow") await new Promise(resolve => setTimeout(resolve, 1200));
			if (fixture.modelWindow) await holdModelWindowView("step");
			if (version !== state.previewVersion || state.activeId !== taskId) return;
			emit("view", { request: { runId: model.file ?? model.id, field: "T", display: "surface" }, workflowModel: model, backgroundModel: manual === false || manual === "fallback", selectedViewport: manual === "selected",
				workflowScope: { project, taskId },
				bundle: surface("geometry", fixture.modelPreview), regionKinds: { [fixture.modelPreview ? "model" : "plate"]: "solid" } });
			return;
		}
		case "workflowViewport": {
			const [scope, artifact] = args;
			const current = workflow.get(JSON.stringify([scope.project, scope.taskId]));
			if (scope.project !== fixture.status.project || scope.taskId !== state.activeId ||
				JSON.stringify(current?.viewportArtifact) !== JSON.stringify(artifact)) throw new Error("Artifact no longer current");
			if (state.failure === "viewport:hold") await holdModelWindowView("workflow", true);
			if (state.failure === "viewport:broken") throw new Error("Saved temperature field unreadable");
			const mesh = artifact.kind !== "result";
			const runId = mesh ? "native-mesh-case" : artifact.runId;
			return { view: { workflowScope: scope, request: { runId, field: "T", display: "surface" },
				bundle: surface(mesh ? "mesh" : undefined),
				nativeWorkflowMesh: mesh ? [{ region: "plate", regionKind: "solid", positionsMm: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
					faceOffsets: new Uint32Array([0, 3]), faceVertices: new Uint32Array([0, 1, 2]), triangles: new Uint32Array([0, 1, 2]),
					patches: [{ name: "outer", startFace: 0, faces: 1, triangleStart: 0, triangleEnd: 3 }] }] : undefined,
				regionKinds: { plate: "solid" } },
				...(mesh ? {} : { result: { title: "Verified result", status: current.execution.run, checks, metrics: values } }) };
		}
		case "previewWorkflowDomains": {
			const [{ project, taskId }, identity] = args;
			const review = workflow.get(JSON.stringify([project, taskId]))?.modelReview;
			if (!fixture.modelReview || review?.previewIdentity !== identity) throw new Error("Stale native domain preview");
			await holdModelWindowView("domains:" + identity, state.failure === "domains:hold");
			if (fixture.nativeDomainPreview) return { ...fixture.nativeDomainPreview, surfaces: surface("geometry", fixture.nativeDomainPreview.surfaces) };
			const patch = (region, name, x) => ({ region, patch: name, role: "boundary", regionKind: region === "coolant" ? "fluid" : "solid",
				positionsMm: Float32Array.from([x,0,0,x+10,0,0,x,10,0,x,0,10]), triangles: Uint32Array.from([0,2,1,0,1,3,0,3,2,1,2,3]), temperatureC: new Float32Array(4) });
			return { schemaVersion: 1, identity: { geometryFile: review.geometryFile, geometrySha256: review.sourceSha256, specSha256: "c".repeat(64) },
				surfaces: { time: "", twoD: false, preview: "geometry", rangeC: [0,1], patches: [patch("plate", "outer", 0),patch("coolant", "inlet", 11),patch("coolant", "outlet", 22)] },
				regions: [{ id: "plate",name: "Plate", kind: "solid",material: "al",sourceBodyIndices:[0],volumeMm3: 1000,boundsMm:[0,10,0,10,0,10] },{ id:"coolant",name:"Coolant",kind:"fluid",material:"water",sourceBodyIndices:[],volumeMm3:2000,boundsMm:[11,32,0,10,0,10] }],
				faces: [{id:"plate/outer",regionId:"plate",patchId:"outer",role:"interface",neighborRegionId:"coolant",areaMm2:50,centerMm:[5,5,0],normal:[0,0,1],faceTags:[1]}, {id:"coolant/inlet",regionId:"coolant",portId:"physical-in",patchId:"inlet",role:"inlet",areaMm2:20,centerMm:[15,5,0],normal:[-1,0,0],faceTags:[2]}, {id:"coolant/outlet",regionId:"coolant",portId:"physical-out",patchId:"outlet",role:"outlet",areaMm2:20,centerMm:[25,5,0],normal:[1,0,0],faceTags:[3]}],
				interfaces:[{id:"plate-coolant",regions:["plate","coolant"],faceIds:["plate/outer"],areaMm2:50}],warnings:["Synthetic GUI fixture; native producer verified separately."],volumeMeshGenerated:false };
		}
		case "cancelWorkflowDomainPreview": return;
		case "previewWorkflowMesh": {
			const [{ project, taskId }, identity] = args;
			const mesh = workflow.get(JSON.stringify([project, taskId]))?.modelWindow?.mesh;
			if (!fixture.modelWindow || project !== fixture.status.project || taskId !== state.activeId || mesh?.identity !== identity)
				throw new Error("The fixture mesh no longer belongs to the current task.");
			await holdModelWindowView("mesh");
			return { identity, bundle: surface("mesh"), cells: mesh.cells, problems: [] };
		}
		case "previewHistoricalWorkflowMesh": {
			const [scope, runId, selection] = args;
			const { project, taskId } = scope;
			if (!fixture.historicalMesh || project !== fixture.status.project || taskId !== state.activeId ||
				!workflow.get(JSON.stringify([project, taskId]))?.historicalMeshRunIds?.includes(runId))
				throw new Error("The requested run has no accepted mesh in this conversation.");
			const holdPatch = state.failure === "historical-mesh:budget-hold";
			const budget = holdPatch || state.failure === "historical-mesh:budget";
			await holdModelWindowView("historical:" + runId + (selection ? `:${selection.region}/${selection.patch}` : ""),
				state.failure === "model-window:hold" || holdPatch && !!selection);
			if (state.failure === "historical-mesh:corrupt") throw new Error("Saved mesh evidence digest does not match.");
			const all = ["coldPlate", "coolant"].map((region, index) => {
				const x = index * 1.1;
				const positionsMm = new Float32Array([x, 0, 0, x + 1, 0, 0, x, 1, 0, x, 0, 1]);
				const faceVertices = Uint32Array.from([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
				return { region, regionKind: index ? "fluid" : "solid", positionsMm, faceVertices, triangles: faceVertices,
					faceOffsets: Uint32Array.from([0, 3, 6, 9, 12]),
					patches: [
						{ name: index ? "inlet" : "heater", startFace: 0, faces: 1, triangleStart: 0, triangleEnd: 3 },
						{ name: "outer", startFace: 1, faces: 3, triangleStart: 3, triangleEnd: 12 },
					] };
			});
			let topology = budget ? undefined : all;
			let unavailable = budget ? "Saved surface exceeds the overview budget." : undefined;
			if (selection) {
				const region = all.find(row => row.region === selection.region);
				const patch = region?.patches.find(row => row.name === selection.patch);
				if (!patch) throw new Error("No such saved patch.");
				if (patch.name === "outer") {
					topology = undefined;
					unavailable = "Saved patch exceeds the patch budget.";
				} else {
					const faceVertices = region.faceVertices.slice(0, 3);
					topology = [{ ...region, triangles: faceVertices, faceVertices, faceOffsets: Uint32Array.from([0, 3]), patches: [patch] }];
					unavailable = undefined;
				}
			}
			return { scope, runId, caseId: runId.split("@")[0], source: { kind: "step", file: "attachments/original.step", sha256: "a".repeat(64) },
				mesh: { identity: runId, topology, unavailable, selection, cells: 42, problems: [],
					bounds: historicalSection.bounds, sectionRegionKinds: historicalSection.regionKinds, regions: all.map(({ region, patches }) => ({
					name: region, cells: 21, check: "passed", coverage: { faces: 4, displayedFaces: (topology?.find(item => item.region === region)
						?.patches ?? []).reduce((sum, patch) => sum + patch.faces, 0) },
					patches: patches.map(patch => ({ name: patch.name, faces: patch.faces,
						displayedFaces: topology?.find(item => item.region === region)?.patches.some(item => item.name === patch.name) ? patch.faces : 0 })),
				})) } };
		}
		case "readHistoricalWorkflowSection": {
			const [scope, runId, request] = args;
			const { project, taskId } = scope;
			if (!fixture.historicalSection || project !== fixture.status.project || taskId !== state.activeId ||
				request.identity !== runId || !workflow.get(JSON.stringify([project, taskId]))?.historicalMeshRunIds?.includes(runId))
				throw new Error("The requested section no longer belongs to the fixture run.");
			await holdModelWindowView(`section:${runId}:${request.axis}:${request.coordinateMm}`, state.failure === "historical-section:hold");
			return historicalSection.sectionReply(scope, runId, request);
		}
		case "previewModel": {
			const version=++state.previewVersion;
			if(state.failure==="previewModel:slow"){emit("agent",{kind:"previewProgress",path:args[0],text:"Reading STEP model (up to 10 min)"});await new Promise(resolve=>setTimeout(resolve,1200));}
			if(version!==state.previewVersion)return;
			emit("view", { request: { runId: args[0], field: "T", display: "surface" }, selectedViewport: args[1] === "selected", bundle: surface("geometry",fixture.modelPreview), regionKinds: { [fixture.modelPreview?"model":"plate"]: "solid" } });
			return;
		}
		case "cancelModelPreview": state.previewVersion++; return;
		case "previewMesh": emit("view", { request: { runId: args[0], field: "T", display: "surface" }, selectedViewport: args[1] === true, bundle: surface(name === "previewModel" ? "geometry" : "mesh"), regionKinds: { plate: "solid" } }); return;
		case "prompt": {
			const request=args[1],all=state.attachments[state.activeId],selected=request?request.ids.map(id=>all.find(file=>file.id===id&&file.status==="pending")):[];
			if(args[0]==="/compact") {
				if(request) throw new Error("Commands cannot send pending attachments.");
				state.histories[state.activeId].push({kind:"notice",text:"Context compacted. The full conversation is still available in History."});
				return;
			}
			if(request&&(request.taskId!==state.activeId||selected.some(file=>!file)))throw new Error("Selected attachment is not pending in this task.");
			for(const file of selected)file.status="sent";
			const text=args[0]||"Please read the attached files.",attachments=selected.length?structuredClone(selected):undefined;
			state.histories[state.activeId].push({kind:"user",text,attachments,entryId:"u"+state.histories[state.activeId].length,timestamp:new Date().toISOString()},{kind:"assistant",text:"Synthetic GUI response. No model was called."});
			emit("agent",{kind:"user",text,attachments});emit("agent",{kind:"text",delta:"Synthetic GUI response. No model was called."});emit("agent",{kind:"settled",aborted:false});return;
		}
		case "saveMaterial": {
			if (!fixture.fluidEditing) return { saved: false, issues: [{ level: "error", field: "values", message: "UI fixture: values need review; input has been kept." }] };
			const entry = {...structuredClone(args[0]),createdAt:"2026-11-01",updatedAt:"2026-11-01"};
			fixture.materials.user = [...fixture.materials.user.filter(m=>m.id!==entry.id),entry];
			return {saved:true,entry,issues:[]};
		}
		case "deleteMaterial": fixture.materials.user=fixture.materials.user.filter(m=>m.id!==args[0]); return;
		case "importModels": return fixture.modelPreview?{message:"Imported synthetic assembly into the isolated fixture project.",paths:["cad/imported-assembly.step"]}:undefined;
		case "importResults": return undefined;
	}
});
ipcMain.handle("qa:calls", () => state.calls);
ipcMain.handle("qa:failure", (_event, name) => { state.failure = name; });
ipcMain.handle("qa:trigger", (_event, name, payload) => {
	if (name === "receive-review-checkpoint") checkpointFixture.receive(payload);
	if (name === "set-checkpoint-status") checkpointFixture.updateStatus({ project: fixture.status.project, taskId: state.activeId }, payload);
	if (name === "release-checkpoint-continuous") checkpointFixture.releaseContinuous();
	if (name === "set-activity") setActivity(payload);
	if (name === "finish-step-inspection") {
		if (!finishStepInspection) throw new Error("No pending STEP inspection.");
		finishStepInspection(payload);
		finishStepInspection = undefined;
	}
	if (name === "release-model-window-view") {
		const finish = pendingModelWindowViews.get(payload);
		if (!finish) throw new Error("No held fixture view for " + payload);
		pendingModelWindowViews.delete(payload);
		finish();
	}
	if (name === "set-solver-results") {
		state.histories[state.activeId] = payload;
	}
	if (name === "set-workflow") {
		workflow.set(JSON.stringify([fixture.status.project, state.activeId]), payload);
		emit("agent", { kind: "settled", aborted: false });
	}
	if (name === "set-chat-setup") {
		workflow.set(JSON.stringify([fixture.status.project, state.activeId]), payload);
		emit("agent", { kind: "setupChanged", project: fixture.status.project, taskId: state.activeId });
	}
	if (name === "finish-setup-preparation") {
		if (!finishSetupPreparation) throw new Error("No pending fixture mesh preparation");
		finishSetupPreparation();
		finishSetupPreparation = undefined;
	}
	if (name === "open-setup-review") emit("agent", { kind: "openSetupReview", project: fixture.status.project, taskId: state.activeId });
	if (name === "receive-collaboration-fixture") collaboration?.receive(payload?.automatic);
	if (name === "save-collaboration-cad-draft") collaboration?.saveCadDraft();
	if (name === "authorize-collaboration-fixture") collaboration?.authorizeConnection();
	if (name === "set-browser-step-status") collaboration?.setBrowserStepStatus(payload);
	if (name === "set-automatic-step-status") collaboration?.setAutomaticStepStatus(payload);
	if (name === "set-collaboration-continuation") collaboration?.setContinuation(payload);
	if (name === "export-pi-check") exportCheck(payload);
	if (name === "preview-presentation") {
		if (payload.note !== undefined) fixture.modelPreview.previewNote=payload.note;
		if (payload.warnings !== undefined) fixture.modelPreview.previewWarnings=payload.warnings;
		emit("view",{request:{runId:payload.file??"cad/assembly.step",field:"T",display:"surface"},bundle:surface("geometry",fixture.modelPreview),regionKinds:{model:"solid"}});
	}
	if (name === "large-model-preview") fixture.modelPreview=fixture.modelPreviewLarge;
	if (name === "model-catalog") Object.assign(fixture.status,payload);
	if (name === "seed-history-rail") state.histories[state.activeId]=Array.from({length:16},(_,i)=>[
		{kind:"user",text:`Thermal question ${i}: compare inlet and outlet temperatures across the complete coolant domain`,entryId:`rail-user-${i}`},
		{kind:"tool",name:"get_spec",state:"done",summary:"Tool output must not become the answer preview"},
		...(i===15?[]:[{kind:"assistant",text:`**Response ${i}.** The coolant temperature rises from inlet to outlet. [Inspect the section](https://example.test/section) to compare the flow and solid interface. This is a synthetic preview for the local GUI test.`,entryId:`rail-answer-${i}`}]),
	]).flat();
	if (name === "seed-task-history") state.histories[state.activeId]=Array.from({length:600},(_,i)=>[{kind:"user",text:"Question "+String(i).padStart(4,"0"),entryId:"user-"+i,timestamp:new Date(2026,0,1,0,i).toISOString()},{kind:"assistant",text:"Result **"+i+"** with $T = 25 + x$.",entryId:"assistant-"+i}]).flat();
	if (name === "view-flow-multi-solid") emit("view",multiSolidFlowView(surface()));
	if (name === "view-fluid") { const bundle=surface();const fluid=structuredClone(bundle.patches[0]);fluid.region="coolant";fluid.regionKind="fluid";fluid.temperatureC=Float32Array.from(fluid.temperatureC,t=>t-.25);bundle.patches.push(fluid);emit("view",{request:{runId:fixture.contents.runs[0].runId,field:"T",display:"surface"},bundle,regionKinds:{plate:"solid",coolant:"fluid"}}); }
	if (name === "view-stress") {
		const bundle=surface();bundle.fields=[{id:"displacementUm",label:"Displacement",unit:"µm"},{id:"vonMisesMPa",label:"von Mises stress",unit:"MPa"}];
		for(const patch of bundle.patches){patch.fields={displacementUm:Float32Array.from(patch.temperatureC,t=>(t-25)*2),vonMisesMPa:Float32Array.from(patch.temperatureC,t=>(t-25)*10)};patch.displacementMm=Float32Array.from(patch.positionsMm,(_,i)=>i%3===2?.001:0);}
		emit("view",{request:{runId:"fixture-mechanical",field:"T",display:"surface"},bundle,regionKinds:{plate:"solid"}});
	}
	if (name === "view-temperature-modes") {
		const patch = { region: "plate", regionKind: "solid", patch: "outer", role: "boundary",
			positionsMm: Float32Array.of(0,0,0, 100,0,0, 0,100,0, 100,100,0), triangles: Uint32Array.of(0,1,2, 1,3,2),
			temperatureC: Float32Array.of(20,25,30,35), faceEdges: Uint32Array.of(5,0,1,3,2,0),
			...(payload?.native && { faceTemperatureC: Float32Array.of(10,50) }) };
		emit("view", { request: { runId: "temperature-modes-" + (payload?.native ? "native" : "nodal"), field: "T", display: "surface" },
			bundle: { time: "50", twoD: false, rangeC: [20,35], patches: [patch] }, regionKinds: { plate: "solid" } });
	}
	if (name === "agent") emit("agent", payload);
	if (name === "view") emit("view", { request: { runId: payload.runId, field: "T", display: "surface" }, bundle: surface(), regionKinds: { plate: "solid" } });
	if (name === "review") emit("review", payload ?? { id: "review-fixture", spec: fixture.spec, summary: "Review the fixture setup. No case will be generated by this test." });
	if (name === "mesh") emit("mesh", payload ?? { id: "mesh-fixture", ...fixture.mesh });
	if (name === "long-history") {
		for (let index=0;index<50;index++) emit("agent", { kind: "user", text: "Earlier test message " + index + ". " + "This history should remain readable. ".repeat(6) });
		emit("agent", { kind: "settled", aborted: false });
	}
	if (name === "new-message") emit("agent", { kind: "text", delta: "A new fixture message arrived." });
	if (name === "markdown") {
		emit("agent", { kind: "user", text: "Render **Markdown** and $R_\\theta$ locally; no model request was made." });
		emit("agent", { kind: "text", delta: fixture.markdownReply });
		emit("agent", { kind: "settled", aborted: false });
	}
});
app.whenReady().then(() => {
	window = new BrowserWindow({ width: 1440, height: 900, show: false, webPreferences: { preload: join(__dirname,"preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false } });
	if(process.env.THERMAL_GUI_CONTEXT_MENU) require(process.env.THERMAL_GUI_CONTEXT_MENU).installEditContextMenu(window);
	window.loadFile(process.env.THERMAL_GUI_RENDERER);
});
app.on("window-all-closed", () => app.quit());
