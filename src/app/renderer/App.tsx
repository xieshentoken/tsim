import { useCallback, useState } from "react";
import { Chat } from "./Chat.tsx";
import { CollaborationPanel } from "./collaboration/CollaborationPanel.tsx";
import { CoolingSetup } from "./cooling/CoolingSetup.tsx";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { MaterialsPanel } from "./MaterialsPanel.tsx";
import { MeshChoiceCard } from "./MeshChoiceCard.tsx";
import { ProjectPanel } from "./ProjectPanel.tsx";
import { ResultsPanel } from "./ResultsPanel.tsx";
import { ReviewCard } from "./ReviewCard.tsx";
import { Settings } from "./Settings.tsx";
import { Tutorials } from "./Tutorials.tsx";
import { Viewer } from "./Viewer.tsx";
import { Workbench, type ResourcePanel } from "./workspace/Workbench.tsx";
import { CreateProjectDialog } from "./workspace/CreateProjectDialog.tsx";
import { ProjectTaskSwitcher } from "./workspace/ProjectTaskSwitcher.tsx";
import { useWorkspaceSession } from "./workspace/useWorkspaceSession.ts";
import type { ModelWindowSummary } from "../shared/model-window.ts";
import type { SimulationWorkflowProps, WorkflowReviewController } from "./workflow/SimulationWorkflowCard.tsx";
import type { WorkflowScope } from "../shared/simulation-workflow.ts";
import type { ModelReviewNavigation } from "./viewer/ModelOperationReview.tsx";

export function App() {
	const [panel, setPanel] = useState<ResourcePanel>();
	const openChatGPTPanel = useCallback(() => setPanel("collaboration"), []);
	const workspace = useWorkspaceSession(openChatGPTPanel);
	const [dragging, setDragging] = useState(false);
	const [caseExportOpen, setCaseExportOpen] = useState(false);
	const [newProjectOpen, setNewProjectOpen] = useState(false);
	const modalOpen = newProjectOpen || panel === "settings" || panel === "cooling" || !!workspace.review || !!workspace.meshRequest || workspace.deleting || caseExportOpen;
	const safely = (action: () => Promise<unknown>) => { void action().catch(workspace.failed); };
	const closePanel = () => setPanel(undefined);
	const askAssistant = (text: string) => { workspace.setSeed({ text }); closePanel(); };
	const askExportCheck = (text: string) => { workspace.setSeed({ text, append: true }); closePanel(); };
	const openRun = async (runId: string, cells?: number) => { await workspace.openRun(runId, cells); closePanel(); };
	const openStudy = async (id: string) => { await workspace.openStudy(id); closePanel(); };
	const taskId = workspace.status?.taskId;
	const { historicalMesh } = workspace;
	const [shownMeshIdentity, setShownMeshIdentity] = useState<string>();
	const [shownDomainIdentity, setShownDomainIdentity] = useState<string>();
	const [savedReviewController, setReviewController] = useState<WorkflowReviewController>();
	const reviewController = !workspace.projectSwitch.pending && !workspace.changingTask && savedReviewController?.project === workspace.status?.project && savedReviewController?.taskId === taskId ? savedReviewController : undefined;
	const [reviewNavigation, setReviewNavigation] = useState<WorkflowScope & ModelReviewNavigation>();
	const currentReviewNavigation = reviewNavigation?.project === reviewController?.project && reviewNavigation?.taskId === reviewController?.taskId
		? reviewNavigation : undefined;
	const shownDomain = shownDomainIdentity && shownDomainIdentity === reviewController?.view.modelReview?.identity ? reviewController.view.modelReview : undefined;
	const shownDomainName = shownDomain && (reviewController?.view.previewModels?.find(model => model.file === shownDomain.geometryFile)?.name ?? reviewController?.view.draft.model?.name ?? shownDomain.geometryFile);
	const [savedModelWindow, setModelWindow] = useState<ModelWindowSummary>();
	const modelWindow = !workspace.projectSwitch.pending && !workspace.changingTask && savedModelWindow?.scope.project === workspace.status?.project &&
		savedModelWindow?.scope.taskId === taskId ? savedModelWindow : undefined;
	const shownMesh = shownMeshIdentity && shownMeshIdentity === modelWindow?.mesh.identity ? modelWindow.mesh : undefined;
	const workflow: SimulationWorkflowProps | undefined = workspace.status && taskId ? {
		api: workspace.api, project: workspace.status.project, taskId,
		busy: workspace.busy || !!workspace.checkingStep || modalOpen || workspace.projectSwitch.pending,
		onAsk: text => workspace.setSeed({ text, append: true }), onMaterialInput: text => workspace.setSeed({ text, preserveDraft: true }), onOpenRun: openRun,
		projectVersion: workspace.projectVersion, previewId: workspace.view?.workflowModel?.id,
		previewFile: workspace.view?.bundle.preview === "geometry" && !historicalMesh && !shownMesh ? workspace.view.request.runId : undefined,
		previewSha256: workspace.view?.workflowModel?.sha256,
		onWorkflowView: workspace.receiveWorkflowView, onModelWindow: setModelWindow, onReviewController: setReviewController,
		onOpenModelReview: (identity, step) => {
			workspace.resumeWorkflow();
			setReviewNavigation(previous => ({ project: workspace.status!.project, taskId, identity, step, request: (previous?.request ?? 0) + 1, openOnly: true }));
		},
		onCloudReturned: workspace.receiveCloudReturn,
		onCheckpointImported: checkpoint => workspace.openReviewGridCheckpoint(checkpoint, checkpoint.id),
		onPreview: model => safely(() => workspace.selectWorkflowPreview({ project: workspace.status!.project, taskId }, model)),
	} : undefined;

	const useForAnalysis = async (source: { file: string } | { attachmentId: string }) => {
		if (!workspace.status || !taskId) throw new Error("Open a local analysis task first.");
		const scope = { project: workspace.status.project, taskId };
		return workspace.runStepSelection(scope, async () => {
			setModelWindow(undefined);
			const view = await workspace.api.simulationWorkflow(scope);
			const next = await workspace.api.simulationWorkflowAction(scope, "file" in source
				? { kind: "engineer-bind-project", revision: view.draft.revision, file: source.file }
				: { kind: "engineer-bind-attachment", revision: view.draft.revision, attachmentId: source.attachmentId });
			await workspace.refresh();
			workspace.projectModelsChanged();
			workspace.clearImportedModel();
			workspace.receiveWorkflowView(scope, next);
			workspace.resumeWorkflow();
			closePanel();
			if (!next.cadInspectionError) workspace.openLocalSetup();
			return next;
		});
	};

	const previewStep = workspace.view?.bundle.preview === "geometry" && /\.(step|stp)$/i.test(workspace.view.request.runId) ? workspace.view.request.runId : undefined;
	const openLocalStationaryAir = async () => {
		if (!workspace.status || !taskId) throw new Error("Open a local task first.");
		const scope = { project: workspace.status.project, taskId };
		await workspace.cancelPreview();
		const view = await workspace.api.simulationWorkflowAction(scope, { kind: "engineer-mode-intent", mode: "stationaryAir" });
		// Import identity is available before its optional preview; never depend on tessellation timing.
		const file = workspace.lastImportedModel ?? view.draft.model?.projectFile ?? (view.projectModels?.length === 1 ? view.projectModels[0]!.file : undefined);
		if (file && (!view.engineerSetup || workspace.lastImportedModel)) {
			const selected = await useForAnalysis({ file });
			if (selected?.cadInspectionError) return;
		}
		workspace.projectModelsChanged(); workspace.openLocalSetup(); closePanel();
	};

	const resources = panel === "project"
		? <ErrorBoundary name="project panel"><ProjectPanel key={workspace.status?.project} version={workspace.projectVersion} projectNames={workspace.status?.projectNames} onClose={closePanel}
			locked={workspace.busy || !!workspace.checkingStep || !!workspace.review || !!workspace.meshRequest || !!workspace.previewing || workspace.importingModel} onDelete={workspace.deleteProjectItems}
			onAskExport={askExportCheck} onExportModalChange={setCaseExportOpen}
			onImportModels={workspace.importModels} onImportResults={workspace.importResults} onOpenRun={openRun} onOpenStudy={openStudy}
			onOpenCheckpoint={async checkpoint => { await workspace.openReviewGridCheckpoint(checkpoint, checkpoint.id); closePanel(); }}
			onUseForAnalysis={async file => { await useForAnalysis({ file }); }} onPreviewModel={workspace.previewModel} onPreviewMesh={workspace.previewMesh}
			onAskAbout={(path) => askAssistant("Please inspect " + path + " and tell me what you find.")} /></ErrorBoundary>
		: panel === "materials"
			? <ErrorBoundary name="materials"><MaterialsPanel onClose={closePanel} onAsk={askAssistant} /></ErrorBoundary>
			: panel === "tutorials"
				? <ErrorBoundary name="tutorials"><Tutorials onClose={closePanel} onStart={(id) => safely(async () => { await workspace.api.startTutorial(id); await workspace.refresh(); closePanel(); })} /></ErrorBoundary>
				: panel === "collaboration"
					? <ErrorBoundary name="ChatGPT collaboration"><CollaborationPanel key={workspace.sessionKey} api={workspace.api.collaboration}
						busy={workspace.busy || !!workspace.review || !!workspace.meshRequest || !!workspace.previewing}
						onClose={closePanel} onOpenRun={openRun} onModelImported={workspace.projectModelsChanged}
						onConfigureModel={path => {
							workspace.setSeed({ text: `Inspect the project STEP model ${path}. Report any geometry issues and ask me for the materials, loads, boundaries and contacts needed to set up a simulation. Wait for my answers before changing the setup.`, append: true });
							closePanel();
						}} /></ErrorBoundary>
					: undefined;

	return <div className="app"
		onDragOver={(event) => {
			if (!event.dataTransfer.types.includes("Files") || modalOpen || workspace.projectSwitch.pending) return;
			if (event.target instanceof Element && event.target.closest(".chat")) { setDragging(false); return; }
			event.preventDefault();
			setDragging(true);
		}}
		onDragLeave={(event) => { if (!event.relatedTarget) setDragging(false); }}
		onDropCapture={() => setDragging(false)}
		onDrop={(event) => {
			event.preventDefault();
			setDragging(false);
			if (modalOpen || workspace.projectSwitch.pending) return;
			const files = [...event.dataTransfer.files];
			const steps = files.filter((file) => /\.(step|stp)$/i.test(file.name));
			if (!steps.length) {
				if (files.length) workspace.failed(new Error("Only STEP files (.step, .stp) can be dropped here. Export STEP from your CAD tool."));
				return;
			}
			safely(() => workspace.importModels(steps.map((file) => workspace.api.pathForFile(file))));
		}}>
		{dragging && <div className="drop-overlay">Drop STEP files to import them into this project</div>}
		<Workbench status={workspace.status} activity={workspace.activity} projectPending={workspace.projectSwitch.pending}
			navigation={<ProjectTaskSwitcher project={workspace.status?.project} projects={workspace.status?.projects ?? []} tasks={workspace.tasks}
				projectNames={workspace.status?.projectNames} onRenameProject={workspace.renameProject} reviewProjectDeletion={workspace.reviewProjectDeletion} onDeleteProject={workspace.deleteProject}
				disabled={workspace.projectSwitch.disabled} onAction={workspace.taskAction} onProjectChange={workspace.openProject}
				onCreateProject={() => setNewProjectOpen(true)} />}
			title={historicalMesh?.runId ?? shownDomainName ?? shownMesh?.caseId ?? (workspace.view && !workspace.view.bundle.preview && workspace.runContext?.runId === workspace.view.request.runId ? workspace.runContext.title : workspace.viewTitle)}
			viewKind={historicalMesh || shownMesh ? "mesh" : shownDomain ? "geometry" : workspace.view?.bundle.preview} previewSummary={shownDomain ? "Native domain surface preview · Volume mesh not generated" : historicalMesh ? "Historical run mesh" : shownMesh ? "Actual OpenFOAM mesh" : workspace.view?.bundle.preview ? workspace.view.bundle.previewNote : undefined} run={workspace.run} checkpoint={workspace.view?.reviewGridCheckpoint} panel={panel} onPanel={setPanel} assistantRequest={workspace.seed}
			historicalMeshRequest={historicalMesh?.requestId}
			setupReviewRequest={workspace.setupReviewRequest}
			onImport={() => safely(workspace.importModels)} importingModel={workspace.importingModel}
			analysisSelectionPending={workspace.importingModel || !!workspace.checkingStep || !!workspace.previewing || !!workspace.previewError}
			onUseForAnalysis={previewStep && !shownMesh && !shownDomain && !historicalMesh ? () => safely(() => useForAnalysis({ file: previewStep })) : undefined} modalOpen={modalOpen} resources={resources} workflow={workflow}
			assistant={({preparingMesh, historicalMeshRunIds, panelControls, headerActions}) => <ErrorBoundary name="chat"><Chat key={workspace.sessionKey} sessionKey={workspace.sessionKey} panelControls={panelControls} headerActions={headerActions} items={workspace.items} busy={workspace.busy} checkingStep={workspace.checkingStep} preparingMesh={preparingMesh} seed={workspace.seed}
				taskId={taskId} onOpenResult={openRun} onOpenResultSetup={workspace.openSolverSetup} onReverifyResult={workspace.reverifySolverResult}
				historicalMeshRunIds={historicalMeshRunIds} onOpenHistoricalMesh={workspace.openHistoricalMesh}
				model={workspace.status?.model} contextUsage={workspace.status?.contextUsage} project={workspace.status?.project} onSend={workspace.send} onStop={() => workspace.api.abort()}
				attachments={workspace.attachments} attachmentsLoading={workspace.attachmentsLoading} attachmentBusy={workspace.attachmentBusy} attachmentError={workspace.attachmentError}
				onUseForAnalysis={attachmentId => safely(() => useForAnalysis({ attachmentId }))} onAttach={workspace.attachFiles} onRemoveAttachment={workspace.removeAttachment} pathForFile={workspace.api.pathForFile} /></ErrorBoundary>}
			viewer={<ErrorBoundary name="3D viewer"><Viewer key={workspace.sessionKey} following={workspace.followingWorkflow} canFollow={workspace.canFollowWorkflow} canSelect={workspace.canShowSelected}
				workflowMeshOptions={workspace.workflowMeshOptions} onSelectWorkflowMesh={workspace.selectWorkflowMesh} onSelectView={workspace.showSelected} onFollowStep={workspace.resumeWorkflow} reviewController={reviewController} reviewNavigation={currentReviewNavigation} payload={workspace.view} modelWindow={modelWindow} modelNavigation={workspace.viewerNavigation} onMeshViewChange={setShownMeshIdentity} onDomainViewChange={setShownDomainIdentity}
				historicalMesh={historicalMesh} onCloseHistoricalMesh={workspace.closeHistoricalMesh}
				onShowWorkflowModel={modelWindow && (model => safely(() => workspace.selectWorkflowPreview(modelWindow.scope, model, true)))} previewing={workspace.previewing} previewError={workspace.previewError} previewProgress={workspace.previewProgress} onCancelPreview={() => safely(workspace.cancelPreview)} onRetryPreview={() => safely(workspace.retryPreview)} /></ErrorBoundary>}
			results={<ErrorBoundary name="results panel"><ResultsPanel run={workspace.run} context={workspace.runContext}
				checks={workspace.checks} metrics={workspace.metrics} study={workspace.study} checkpoint={workspace.view?.reviewGridCheckpoint}
				onOpenRunView={workspace.view?.bundle.preview && workspace.run && workspace.runContext
					? () => safely(() => openRun(workspace.runContext!.runId, workspace.runContext!.cells)) : undefined} /></ErrorBoundary>}
		/>
		{newProjectOpen && <CreateProjectDialog disabled={workspace.projectSwitch.disabled} onClose={() => setNewProjectOpen(false)}
			onCreate={async name => { await workspace.createProject(name); closePanel(); setNewProjectOpen(false); }} />}
		{panel === "settings" && workspace.status && <ErrorBoundary name="settings"><Settings status={workspace.status} busy={workspace.busy || !!workspace.review || !!workspace.meshRequest} onClose={closePanel} refresh={workspace.refresh}
			projectSwitchDisabled={workspace.projectSwitch.disabled} onOpenProject={workspace.openProject} onCreateProject={workspace.createProject} /></ErrorBoundary>}
		{panel === "cooling" && <ErrorBoundary name="cooling setup"><CoolingSetup onLocalStationaryAir={() => safely(openLocalStationaryAir)} onClose={closePanel} onDraft={(text) => { workspace.setSeed({ text, append: true }); closePanel(); }} /></ErrorBoundary>}
		{workspace.review && <ErrorBoundary name="review card"><ReviewCard request={workspace.review} pending={workspace.deciding} error={workspace.decisionError} onDecide={(decision) => void workspace.decide(decision)} /></ErrorBoundary>}
		{workspace.meshRequest && <ErrorBoundary name="mesh choice"><MeshChoiceCard key={workspace.meshRequest.id} request={workspace.meshRequest} pending={workspace.deciding} error={workspace.decisionError} onDecide={(decision) => void workspace.decideMesh(decision)} /></ErrorBoundary>}
	</div>;
}
