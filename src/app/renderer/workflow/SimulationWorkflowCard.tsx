import { SetupReviewGrid } from "./SetupReviewGrid.tsx";
import { MeshRepairReview } from "./MeshRepairReview.tsx";
import { EngineerSetupEditor } from "../engineer/EngineerSetupEditor.tsx";
import { GuidedRepairReview } from "./GuidedRepairReview.tsx";
import { GuidedMeshReview } from "./GuidedMeshReview.tsx";
import { Select, SelectOption } from "../ui/Select.tsx";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ModelWindowSummary } from "../../shared/model-window.ts";
import type { ThermalApi } from "../../shared/api.ts";
import { MESH_STAGE_LABELS, type MeshProgressUpdate } from "../../shared/mesh-progress.ts";
import type { SimulationExecutionStage } from "../../shared/simulation-execution.ts";
import type { WorkflowAction, WorkflowPreviewModel, WorkflowScope, WorkflowView } from "../../shared/simulation-workflow.ts";
import type { WorkflowModelOption } from "../../shared/workflow-draft.ts";
import { AnalysisModelContext, PreviousAnalysisModels } from "./AnalysisModelContext.tsx";
import { StandaloneShellSewing } from "./StandaloneShellSewing.tsx";
import { CadProcessingHistory } from "./CadProcessingHistory.tsx";
import { CadRepairTriageDetails } from "./CadRepairTriageDetails.tsx";
import { CadRepairCard, cadRepairStatus } from "./CadRepairCard.tsx";
import { CadPcurveTrialDetails } from "./CadPcurveTrialDetails.tsx";
import { CadPcurveFitDetails } from "./CadPcurveFitDetails.tsx";
import { WorkflowSetupReview } from "./WorkflowSetupReview.tsx";
import { ChatSetupComponents } from "./ChatSetupComponents.tsx";
import { CaseMeshEvidence } from "./CaseMeshEvidence.tsx";
import { SolverCaseReview } from "./SolverCaseReview.tsx";
import { WorkflowPreviewPicker } from "./WorkflowPreviewPicker.tsx";
import { AnalysisWorkflowPanel } from "./AnalysisWorkflowPanel.tsx";
import type { CloudJobView } from "../../shared/cloud-job.ts";
import { cloudJobGate, cloudJobStages } from "./cloud-job-display.ts";
import { CloudJobPanel } from "./CloudJobPanel.tsx";
import { CloudSolvePanel } from "./CloudSolvePanel.tsx";
import { WorkflowStages } from "./WorkflowStages.tsx";
import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";
import { MeshPreparationApproval } from "./MeshPreparationApproval.tsx";
import type { ModelReviewStep } from "../../shared/model-operation-review.ts";

const stageLabel: Record<SimulationExecutionStage, string> = {
	preparing: "Preparing mesh", mesh_ready: "Mesh ready for review", starting: "Starting solver",
	running: "Solver running", verified: "Results verified", failed: "Checks failed", uncertain: "Status needs review",
};
const acceptedMeshStages = new Set<SimulationExecutionStage>(["mesh_ready", "starting", "running", "verified"]);
const sourceLabel = { measured: "Measured", rated: "Rated / reference", assumed: "Assumed", user: "User-provided" };
const modelKey = (model: WorkflowModelOption) => JSON.stringify([model.attachmentId, model.memberPath]);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
	.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:simulationWorkflowAction['"]?:\s*(?:Error:\s*)?/, "");

export interface WorkflowSections {
	cad?: ReactNode;
	cadStatus?: string;
	setup?: ReactNode;
	setupTitle?: string;
	setupStatus?: string;
	checkedMeshCaseId?: string;
	cloudMeshLocation?: string;
	historicalMeshRunIds?: string[];
	hasSetupReview?: boolean;
	preparingMesh?: boolean;
}

export interface WorkflowReviewController extends WorkflowScope {
	view: WorkflowView;
	disabled: boolean;
	pending?: WorkflowAction["kind"];
	stopping: boolean;
	progress?: MeshProgressUpdate;
	error?: string;
	onAction(action: WorkflowAction): Promise<void>;
	onRefresh?(): Promise<void>;
}

export interface SimulationWorkflowProps extends WorkflowScope {
	api: ThermalApi;
	busy: boolean;
	onAsk: (text: string) => void;
	onMaterialInput: (text: string) => void;
	onOpenRun: (runId: string, cells?: number) => Promise<void>;
	projectVersion: number;
	previewId?: string;
	previewFile?: string;
	previewSha256?: string;
	onModelWindow?: (summary?: ModelWindowSummary) => void;
	onReviewController?: (controller?: WorkflowReviewController) => void;
	onOpenModelReview?: (identity: string, step: ModelReviewStep) => void;
	onWorkflowView: (scope: WorkflowScope, view: WorkflowView) => void;
	onCloudReturned?: (scope: WorkflowScope, view: WorkflowView) => void;
	onCheckpointImported?: (checkpoint: ReviewGridCheckpoint) => Promise<void>;
	onPreview: (model: WorkflowPreviewModel) => void;
}

export function SimulationWorkflowCard({ api, project, taskId, busy, onAsk, onMaterialInput, onOpenRun, projectVersion, previewId, previewFile, previewSha256, onWorkflowView, onCloudReturned, onCheckpointImported, onPreview, onModelWindow, onReviewController, onOpenModelReview, reviewJump, render }: SimulationWorkflowProps & {
	reviewJump: number;
	render: (sections: WorkflowSections) => ReactNode;
}) {
	const [view, setView] = useState<WorkflowView>();
	const [modelChoice, setModelChoice] = useState<{ revision: number; key: string }>();
	const [returnedCase, setReturnedCase] = useState("");
	const [cloudPending, setCloudPending] = useState(false);
	const [cloudJob, setCloudJob] = useState<CloudJobView>();
	const [error, setError] = useState("");
	const [confirmationErrors, setConfirmationErrors] = useState<string[]>([]);
	useEffect(() => setConfirmationErrors([]), [view?.draft.model?.sha256]);
	const [cadError, setCadError] = useState("");
	const [pending, setPending] = useState<WorkflowAction["kind"]>();
	const [stopping, setStopping] = useState(false);
	const [progress, setProgress] = useState<MeshProgressUpdate>();
	const request = useRef(0);
	const currentScope = useRef("");
	currentScope.current = JSON.stringify([project, taskId]);
	const receiveCloudReturn = (next: WorkflowView) => {
		if (currentScope.current !== JSON.stringify([project, taskId])) return;
		request.current++;
		setView(next);
		onCloudReturned?.({ project, taskId }, next);
	};
	useEffect(() => () => { currentScope.current = ""; }, []);
	useEffect(() => { onModelWindow?.(view?.modelWindow); }, [onModelWindow, view?.modelWindow]);
	const reviewDetails = useRef<HTMLDetailsElement>(null);
	const previewModels = view?.previewModels;
	useEffect(() => { if (view) onWorkflowView({ project, taskId }, view); }, [project, taskId, view, onWorkflowView]);
	useEffect(() => {
		if (!reviewJump || !view || !reviewDetails.current) return;
		reviewDetails.current.open = true;
		reviewDetails.current.parentElement?.scrollIntoView({ block: "start" });
	}, [reviewJump, !!view]);
	const refresh = useCallback(async () => {
		if (!api.simulationWorkflow) return;
		const id = ++request.current;
		try {
			const next = await api.simulationWorkflow({ project, taskId });
			if (id === request.current) setView(next);
		} catch (error) {
			if (id === request.current) setError(errorText(error));
		}
	}, [api, project, taskId]);

	useEffect(() => {
		void refresh();
		const unsubscribe = api.onAgentEvent(event => {
			if (event.kind === "workflowProgress" && event.project === project && event.taskId === taskId) {
				setProgress(event.progress);
			}
			if (event.kind === "setupChanged" && event.project === project && event.taskId === taskId) void refresh();
			if (event.kind === "settled" || (event.kind === "toolEnd" &&
				["choose_mesh", "inspect_geometry", "preflight_model", "probe_geometry", "measure_feature_envelope", "preview_surface_patch",
					"create_geometry_revision", "simplify_geometry", "close_gaps", "import_stl", "adopt_geometry_candidate", "prepare_conformal_mesh", "prepare_openfoam_case", "run_analysis_workflow"].includes(event.name))) void refresh();
		});
		return () => { request.current++; unsubscribe(); };
	}, [api, project, taskId, projectVersion, refresh]);

	const execution = view?.execution;
	const preparation = view?.preparation;
	const preparingMesh = ["generating","checking"].includes(view?.candidateMesh?.status??"") || !!view?.meshReturn?.verifying || pending === "case-mesh-return" || pending === "prepare" || pending === "case-preparation-approve-mesh" || execution?.stage === "preparing" ||
		preparation?.stage === "preparing_case" || preparation?.stage === "applying_mesh_repair";
	const preparing = !!preparation && ["checking_geometry", "creating_candidate", "adopting_candidate", "checking_repaired_mesh",
		"preparing_case", "applying_mesh_repair"].includes(preparation.stage);
	const executing = execution?.stage === "preparing" || execution?.stage === "starting" || execution?.stage === "running";
	const active = Object.values(view?.interfaceRepair?.runs??{}).some(r=>r?.status==="running") || view?.cadPreprocessing?.candidate?.status === "running" || view?.candidateMesh?.sourceContactAudit?.status === "running" || ["generating", "checking"].includes(view?.candidateMesh?.status ?? "") || !!view?.meshReturn?.verifying || preparing || executing || view?.analysis?.stage === "checking" || view?.analysis?.stage === "reporting";
	useEffect(() => {
		if (!(view?.meshReturn?.requestId || active || pending === "case-mesh-return" || pending === "analysis-start" || pending === "prepare" || pending === "start" || pending === "cad-create-candidate" || pending === "cad-adopt" ||
			pending === "cad-prepare-mesh" || pending === "case-preparation-approve-mesh")) return;
		const timer = window.setInterval(() => void refresh(), 1000);
		return () => window.clearInterval(timer);
	}, [active, pending, refresh, view?.meshReturn?.requestId]);

	const act = async (action: WorkflowAction) => {
		const stop = action.kind === "case-mesh-return-cancel" || action.kind === "stop" || action.kind === "cad-cancel" || action.kind === "cad-occt-cancel" || action.kind === "cad-preprocessing-cancel-pair" || action.kind === "case-preparation-cancel" || action.kind === "analysis-cancel";
		if (stop) setStopping(true);
		else setPending(action.kind);
		if (action.kind === "prepare" || action.kind === "cad-create-candidate" || action.kind === "cad-prepare-mesh") setProgress(undefined);
		const reportError = action.kind.startsWith("cad-") ? setCadError : setError;
		reportError("");
		setConfirmationErrors([]);
		if (["select-model", "engineer-bind-project", "engineer-bind-attachment", "engineer-confirm", "cad-adopt", "prepare",
			"case-preparation-approve-mesh", "case-mesh-return", "start", "guided-mesh-select"].includes(action.kind)) onModelWindow?.(undefined);
		try {
			const current = await api.simulationWorkflowAction({ project, taskId }, action);
			request.current++;
			setView(current);
			if (current.cadInspectionError) reportError(current.cadInspectionError);
		} catch (error) {
			const message = errorText(error);
			if (action.kind === "engineer-confirm") setConfirmationErrors(message.split(/\r?\n/).map(item => item.trim()).filter(Boolean));
			else reportError(message);
		}
		finally {
			if (stop) setStopping(false);
			else setPending(undefined);
			void refresh();
		}
	};
	const disabled = busy || !!pending || !!active || stopping || cloudPending;
	const actionRef = useRef(act);
	actionRef.current = act;
	const sharedAction = useCallback((action: WorkflowAction) => actionRef.current(action), []);
	useEffect(() => {
		onReviewController?.(view ? { project, taskId, view, disabled, pending, stopping, progress, onRefresh: refresh, error: cadError || error, onAction: sharedAction } : undefined);
	}, [project, taskId, view, disabled, pending, stopping, progress, cadError, error, refresh, sharedAction, onReviewController]);
	useEffect(() => () => onReviewController?.(undefined), [onReviewController, project, taskId]);
	if (!view || (!view.draft.revision && !view.models.length && !execution && !view.cad && !view.pcurveTrial && !view.pcurveFit && !view.processingHistory?.length && !view.projectModels?.length && !view.engineerSetup && !view.engineerModeIntent && !preparation && !previewModels?.length)) {
		const problem = error ? <p className="workflow-read-error" role="alert">{error}</p> : undefined;
		return render({ setup: problem, cad: problem, historicalMeshRunIds: view?.historicalMeshRunIds });
	}

	const { draft, models, setup, setupProblems, checkedMesh, meshReturn } = view;
	const currentModel = view.currentAnalysisModel ?? previewModels?.find(model => model.role === "setup");
	const chosenModel = modelChoice?.revision === draft.revision && models.find(model => modelKey(model) === modelChoice.key);
	const modelContext = <AnalysisModelContext model={currentModel} revision={draft.revision}
		scope={{ project, taskId }} exportMode={view.analysisCadExport}
		previewingCurrent={!!currentModel && !!previewFile && (previewSha256 && currentModel.sha256
			? currentModel.sha256 === previewSha256 : currentModel.id === previewId || currentModel.file === previewFile)}
		onPreview={onPreview} />;
	const previousModels = <PreviousAnalysisModels models={view.previousAnalysisModels ?? []} onPreview={onPreview}
		onOpenRun={id => void onOpenRun(id).catch(reason => setError(errorText(reason)))} />;
	const settings = setup?.spec ?? view.reviewSpec;
	const picker = <WorkflowPreviewPicker models={previewModels ?? []} previewId={previewId} onPreview={onPreview} />;
	const matchingMesh = !!setup && !!execution && execution.stage === "mesh_ready" && execution.fingerprint === setup.hash;
	const solverPrecheck = matchingMesh ? execution.precheck : undefined;
	const blockedSolverInputs = solverPrecheck?.applicable && !solverPrecheck.passed;
	const mayPrepare = !!setup && !checkedMesh && !matchingMesh && execution?.stage !== "uncertain" &&
		(!preparation || preparation.setupFingerprint !== setup.hash || preparation.stage === "setup_review" || preparation.stage === "cancelled") &&
		!(execution?.stage === "verified" && execution.fingerprint === setup.hash);
	const blockerCount = view.chatSetupReview ? view.setupProblems.length : draft.fields.filter(field => field.status !== "draft").length;
	const guidedRepair = view.guidedRepair && <GuidedRepairReview key={view.guidedRepair.identity} view={view.guidedRepair} disabled={disabled}
		 onAction={action => void act(action)} onPreview={pairId => { const model = previewModels?.find(row => row.id === `guided-repair-${pairId}`); if (model) onPreview(model); }} />;
	const repairCard = view.cad && <>
		{cadError && <p className="workflow-read-error" role="alert">{cadError}</p>}
		<CadRepairCard key={view.cad.plan.id} view={view.cad}
			disabled={disabled} stopping={stopping} pending={pending} progress={progress} onAction={act}
			onPreview={candidate => {
				const cad = view.cad!;
				const model = previewModels?.find(item => item.file === (candidate ? cad.candidate?.outputFile : cad.plan.sourceFile));
				if (model) onPreview(model);
				else void act({ kind: "cad-preview", planId: cad.plan.id, candidate });
			}}
			continueCase={view.cad.plan.id === preparation?.cadPlanId && preparation.stage === "candidate_review"} />
		{view.cad.diagnostics && ["mesh_failed", "mesh_verified"].includes(view.cad.stage) &&
			<details className="simulation-workflow workflow-diagnostics"><summary>CAD and partition diagnostics</summary>
				<div className="workflow-content"><CadRepairTriageDetails report={view.cad.diagnostics} /></div>
			</details>}
	</>;
	const history = view.processingHistory ?? [];
	const cad = (guidedRepair || repairCard || view.pcurveTrial || view.pcurveFit || previewModels?.length || history.length) ? <>
		{modelContext}
		{view.modelReview && onOpenModelReview && <button type="button" onClick={() => onOpenModelReview(view.modelReview!.identity, "inspection")}>CAD preprocessing…</button>}
		{view.occtPreprocessing?.shellSewingAvailable && <StandaloneShellSewing key={view.occtPreprocessing.identity}
			scope={{ project, taskId }} view={view.occtPreprocessing} disabled={disabled} onAction={action => void act(action)} onPreview={onPreview} />}
		{!history.length && !repairCard && !view.pcurveTrial && !view.pcurveFit && <p className="assistant-panel-empty">No processing history for this task yet.</p>}
		{guidedRepair}
		{view.pcurveFit && <CadPcurveFitDetails result={view.pcurveFit} />}
		{view.pcurveTrial && <CadPcurveTrialDetails receipt={view.pcurveTrial} />}
		{repairCard}
		{(!repairCard || previewModels?.some(model => model.role === "history")) && picker}
		{previousModels}
		<CadProcessingHistory entries={history} models={previewModels ?? []} onPreview={onPreview}
			onReveal={id => api.revealCadHistoryEvidence({ project, taskId }, id)} />
	</> : undefined;
	const hasSetup = !!(draft.revision || models.length || view.projectModels?.length || view.engineerSetup || view.engineerModeIntent || execution || preparation);
	const cloudSetup = setup && { hash: setup.hash, revision: draft.revision };
	const cloudGate = cloudJobGate(cloudJob, matchingMesh ? execution.attemptId : undefined, cloudSetup);
	const cloudMeshPending = cloudGate?.stage === "mesh";
	const residentMesh = cloudGate?.residentMesh;
	const meshInUse = cloudMeshPending || !!residentMesh;
	const acceptedCells = setup && execution?.fingerprint === setup.hash && acceptedMeshStages.has(execution.stage) && execution.mesh?.checkMeshPassed
		? execution.mesh.cells : undefined;
	const stages = cloudGate && view.stages ? cloudJobStages(view.stages, cloudGate) : view.stages;
	const setupStatus = cloudGate?.label ?? (blockedSolverInputs ? "Solver precheck blocked" : view.meshReturn?.verifying || preparing ? "Preparing Case" : executing || execution?.stage === "uncertain" ? stageLabel[execution.stage]
		: checkedMesh ? "Mesh checks passed" : view.reviewMesh ? view.reviewMesh.label : blockerCount ? `${blockerCount} to resolve` : execution ? stageLabel[execution.stage] : "Setup draft");
	const originalMeshPlan=view.guidedMesh&&<GuidedMeshReview view={view.guidedMesh} revision={draft.revision} specHash={view.guidedMesh.specHash??setup?.hash} disabled={disabled||meshInUse} onAction={action=>void act(action)} spec={settings} actual={execution?.fingerprint===setup?.hash?execution?.mesh:undefined}/>;
	const reviewRoute=!!view.reviewMesh;
	const grid = view.currentReviewGrid;
	const reviewGridStatus = grid?.selection && grid.status
		? `${grid.status} · ${grid.selection.cells.toLocaleString()} cells · ${grid.selection.regions.length} regions`
		: view.reviewMesh?.label;
	const engineeringMeshStatus = checkedMesh || acceptedCells !== undefined ? "Strict checks passed"
		: cloudGate?.stage === "mesh" ? cloudGate.label
		: preparingMesh ? "Preparing"
		: view.modelReview?.domainFailure ? "Blocked by computational domains"
		: execution?.meshFailure || preparation?.meshFailure ? "Checks failed" : "Awaiting preparation";
	const setupCard = hasSetup ? <div className="simulation-workflow">
		<div className="workflow-content">
			{modelContext}
			{stages && <WorkflowStages stages={stages.stages} current={stages.current}
				meshContext={reviewGridStatus ? { grid: reviewGridStatus, engineering: engineeringMeshStatus } : undefined}
				runId={view.analysis?.stage === "verified" ? undefined : execution?.run?.runId} />}
			{view.modelReview&&<SetupReviewGrid view={view} disabled={busy||!!pending||stopping||cloudPending||preparing||executing||meshInUse} onAction={action=>void act(action)}/>}
			{reviewRoute&&view.analysis?.stage==="blocked"?<details><summary>Previous full-analysis preparation record</summary><AnalysisWorkflowPanel receipt={view.analysis} canStart={!!draft.model} busy={disabled || meshInUse} cloudGate={cloudGate} onAction={action => void act(action)}
				onOpenReport={id => void api.openReport(id).catch(error => setError(errorText(error)))} /></details>:<AnalysisWorkflowPanel receipt={view.analysis} canStart={!!draft.model} busy={disabled || meshInUse} cloudGate={cloudGate} onAction={action => void act(action)}
				onOpenReport={id => void api.openReport(id).catch(error => setError(errorText(error)))} />}
			{checkedMesh && <div className="workflow-receipt">
				<p role="status"><strong>Mesh checks passed</strong> · {checkedMesh.cells.toLocaleString()} cells · {checkedMesh.regions.join(" / ")}</p>
				<p>Checked Case <code>{checkedMesh.caseId}</code></p>
			</div>}
			{error && <p role="alert" className="msg-error">{error}</p>}
			{setupProblems.length > 0 && <div className="workflow-review-blockers">
				<strong>{reviewRoute?"Resolve before final mesh acceptance and solver preparation":"Resolve before preparing the mesh"}</strong>
				<ul className="workflow-problems">{setupProblems.map((message, index) => <li key={index}>{message}</li>)}</ul>
			</div>}
			{originalMeshPlan&&(reviewRoute?<details><summary>Original preparation-route mesh plan</summary>{originalMeshPlan}</details>:originalMeshPlan)}
			<CloudJobPanel api={api} scope={{ project, taskId }} disabled={disabled} setup={cloudSetup}
				acceptedCells={acceptedCells} runId={execution?.run?.runId} guidedMesh={view.guidedMesh?.specHash === setup?.hash ? view.guidedMesh : undefined}
				solve={matchingMesh ? { attemptId: execution.attemptId, memoryEstimateGiB: execution.estimate && execution.estimate.memoryGB * 1e9 / 2 ** 30 } : undefined}
				onPending={setCloudPending} onJobChange={setCloudJob} onSetupChanged={refresh}
				onReturned={receiveCloudReturn} />
			{view.chatSetupReview && <ChatSetupComponents review={view.chatSetupReview} disabled={disabled}
				onInspect={() => void act({ kind: "engineer-inspect", revision: draft.revision })} />}
			<details ref={reviewDetails} className="workflow-review">
				<summary>Review settings</summary>
				{mayPrepare && setup && (!view.guidedMesh || view.guidedMesh.selected || view.guidedMesh.chatSelected) && !["blocked", "decision"].includes(view.guidedRepair?.status ?? "") && <MeshPreparationApproval review={view.modelReview} disabled={disabled || meshInUse} onOpenReview={onOpenModelReview} onPrepare={() => void act({
					kind: "prepare", revision: draft.revision, specHash: setup.hash,
				})} />}
				{settings ? <WorkflowSetupReview spec={settings} showParts={!view.chatSetupReview} /> : view.chatSetupReview ? <>
					<p>These parameters were saved by the conversation. Complete the missing fields before confirming.</p>
					<details><summary>Current parameter draft</summary><pre>{JSON.stringify(view.chatSetupReview.draft, null, 2)}</pre></details>
				</> : <p>Prepare the remaining settings in chat to review the complete setup here.</p>}
			</details>
			{setup && meshReturn && <details className="workflow-review">
				<summary>Receive a checked project mesh</summary>
				{meshReturn.candidateIds.length > 0 && <>
					<label>Project Case
						<Select aria-label="Project Case" value={meshReturn.candidateIds.includes(returnedCase) ? returnedCase : ""} disabled={disabled}
							onValueChange={setReturnedCase}>
							<SelectOption value="" disabled>Select a checked Case</SelectOption>
							{meshReturn.candidateIds.map(id => <SelectOption key={id} value={id}>{id}</SelectOption>)}
						</Select>
					</label>
					<button disabled={disabled || meshInUse || !meshReturn.candidateIds.includes(returnedCase)} onClick={() => void act({
						kind: "case-mesh-return", caseId: returnedCase, revision: draft.revision, specHash: setup.hash, attemptId: meshReturn.attemptId,
					})}>Verify and use this mesh</button>
				</>}
				{meshReturn.requestId ? <>
					<p>Local mesh request <code>{meshReturn.requestId}</code></p>
					<p>Task <code>{taskId}</code></p>
				</> : <button disabled={disabled || meshInUse} onClick={() => void act({
					kind: "case-mesh-return", revision: draft.revision, specHash: setup.hash, attemptId: meshReturn.attemptId,
				})}>Accept a local mesh result</button>}
				{(meshReturn.verifying || meshReturn.requestId || pending === "case-mesh-return") && <button disabled={stopping}
					onClick={() => void act({ kind: "case-mesh-return-cancel" })}>Cancel mesh return</button>}
			</details>}

			{view.engineerModeIntent === "stationaryAir" && !draft.model && <p role="status">Stationary-air setup selected. Choose the STEP for this analysis below, or import a model containing an explicit air region. This selection is saved for this task.</p>}
			{view.projectModels && view.projectModels.length > 0 && <details className="workflow-review" open={!draft.model}>
				<summary>Project STEP models · use for this analysis</summary>
				{view.projectModels.map(model => <div key={model.file} className="row"><code>{model.name}</code><button disabled={disabled} onClick={() => void act({ kind: "engineer-bind-project", revision: draft.revision, file: model.file })}>Use for current analysis</button></div>)}
			</details>}
			{!view.chatSetupReview && view.engineerSetup && <EngineerSetupEditor key={view.engineerSetup.modelSha256} view={view.engineerSetup} disabled={disabled} confirmationErrors={confirmationErrors} onChatInput={onMaterialInput}
				registryScope={{ project, taskId, revision: draft.revision }}
				onInspect={() => void act({ kind: "engineer-inspect", revision: draft.revision })}
				onSave={(input, confirm) => void act({ kind: confirm ? "engineer-confirm" : "engineer-save", revision: draft.revision, modelSha256: view.engineerSetup!.modelSha256, input })} />}
			{picker}
				{previousModels}
			<label>STEP baseline
					<Select aria-label="STEP baseline" value={chosenModel ? modelKey(chosenModel) : draft.model ? modelKey(draft.model) : ""} disabled={disabled || !models.length}
					onValueChange={value => {
						const selected = models.find(model => modelKey(model) === value);
							setModelChoice(selected && selected.sha256 !== draft.model?.sha256 ? { revision: draft.revision, key: value } : undefined);
					}}>
					<SelectOption value="" disabled>Select a sent STEP</SelectOption>
					{models.map(model => <SelectOption value={modelKey(model)} key={modelKey(model)}>{model.name}</SelectOption>)}
				</Select>
			</label>
				{chosenModel && <div className="row">
					<button disabled={disabled} onClick={() => {
						setModelChoice(undefined);
						void act({ kind: "select-model", revision: draft.revision, attachmentId: chosenModel.attachmentId, memberPath: chosenModel.memberPath });
					}}>Adopt as analysis model</button>
				</div>}
			{draft.model && <div className="workflow-identity">
				{(draft.model.bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 3 })} MiB · Revision {draft.revision}
				<details><summary>STEP SHA-256</summary><code>{draft.model.sha256}</code></details>
			</div>}
			{draft.fields.length > 0 && <details className="workflow-review" open={!view.chatSetupReview}>
				<summary>Conversation references and source evidence</summary>
				<ul className="workflow-fields">
				{draft.fields.map(field => <li key={field.key}>
					<strong>{field.label}</strong>
					{field.status !== "draft" && <span className="workflow-blocker"> {field.status === "missing" ? "Missing" : "Conflicting evidence"}</span>}
					{field.candidates.map((candidate, index) => <details key={index}>
						<summary>{candidate.value}{candidate.unit ? ` ${candidate.unit}` : ""} · {sourceLabel[candidate.kind]}</summary>
						{candidate.source && <div>{candidate.source.fileName} · {candidate.source.locator}
							<blockquote>{candidate.source.quote}</blockquote>
						</div>}
						{candidate.userMessage && <blockquote>{candidate.userMessage.quote}</blockquote>}
						{candidate.note && <div>{candidate.note}</div>}
					</details>)}
				</li>)}
				</ul>
			</details>}
			{preparation && !checkedMesh && !(reviewRoute&&preparation.meshFailure) && <div className="workflow-receipt">
				<p role="status">{preparation.message}</p>
				{preparation.meshFailure && <CaseMeshEvidence evidence={preparation.meshFailure} />}
				{setup && <MeshRepairReview key={preparation.meshRepair?.id} preparation={preparation} revision={draft.revision} specHash={setup.hash} disabled={disabled || meshInUse} onAction={action => void act(action)} />}
				{preparation.stage === "mesh_ready" && preparation.case && <p><code>{preparation.case.directory}</code></p>}
				{preparation.stage === "mesh_ready" && preparation.case && <button disabled={disabled}
					onClick={() => void act({ kind: "case-preparation-open", id: preparation.id })}>Open Case folder</button>}
				{!["mesh_ready", "cancelled"].includes(preparation.stage) && <button disabled={stopping}
					onClick={() => void act({ kind: "case-preparation-cancel", id: preparation.id })}>Cancel Case preparation</button>}
			</div>}
			{checkedMesh && execution && !cloudGate && <details className="workflow-receipt">
				<summary>Previous mesh attempt · Checks failed</summary>
				<p>{execution.message}</p>
				{execution.meshFailure && <CaseMeshEvidence evidence={execution.meshFailure} />}
			</details>}
			{execution && (!checkedMesh || cloudGate) && !(reviewRoute&&execution.meshFailure) && <div className="workflow-receipt">
				<p role="status"><strong>{cloudGate?.label ?? stageLabel[execution.stage]}</strong> · {cloudGate?.detail ?? execution.message}</p>
				{execution.meshFailure && !preparation?.meshFailure && <CaseMeshEvidence evidence={execution.meshFailure} />}
				{setup && execution.fingerprint !== setup.hash && <p>These checks belong to an earlier setup.</p>}
				{execution.estimate && <p>{execution.estimate.memoryGB.toFixed(2)} GB estimated solver memory · {execution.estimate.cores} processes</p>}
				{execution.estimate?.transient && <p>At least {execution.estimate.transient.minimumSteps.toLocaleString()} time steps
					{execution.estimate.transient.courantLimited && " · Flow Courant limit can add steps"}</p>}
				{execution.mesh && <p>{execution.mesh.cells.toLocaleString()} cells · {execution.mesh.regions.length} regions · {execution.mesh.checkMeshPassed ? "checkMesh passed" : "checkMesh failed"}</p>}
				{execution.mesh?.conformalInterfaces?.map(link => <div key={link.regions.join("/")}>{link.regions.join(" / ")} · {link.faces.toLocaleString()} shared faces</div>)}
				{execution.mesh?.coverPorts?.some(port => port.comparison) && <details className="workflow-review">
					<summary>Port opening areas</summary>
					<ul>{execution.mesh.coverPorts.map(({ patch, region, areaM2, comparison }) => comparison && <li key={`${region}/${patch}`}>
						<strong>{patch}</strong> · {comparison.passed ? "Passed" : "Failed"} · CAD net {(comparison.openAreaM2 * 1e6).toFixed(3)} mm²
						· Mesh {(areaM2 * 1e6).toFixed(3)} mm² · Difference {(comparison.differenceM2 * 1e6).toFixed(3)} mm²
						· Rim allowance {(comparison.toleranceM2 * 1e6).toFixed(3)} mm²
					</li>)}</ul>
				</details>}
				{execution.run && <p>{execution.run.transient
					? `${execution.run.transient.timeS} / ${execution.run.transient.endTimeS} s · ${execution.run.iteration} steps`
					: `Iteration ${execution.run.iteration}`}{execution.run.energyImbalancePercent === undefined ? "" : ` · ${execution.run.energyImbalancePercent.toFixed(2)}% energy imbalance`}</p>}
				{execution.verification?.map(check => <details key={check.name}><summary>{check.name} · {check.status}</summary>{check.detail}</details>)}
				{execution.metrics?.map((metric, index) => <div key={index}>{metric.metric} {metric.where ?? ""} · {metric.value.toPrecision(5)} {metric.unit}</div>)}
			</div>}
			{(meshReturn?.verifying || pending === "prepare" || execution?.stage === "preparing") && <p role="status">
				{progress ? `${MESH_STAGE_LABELS[progress.phase]} · ${Math.floor(progress.elapsedMs / 1000)} s` : "Checking the selected STEP and preparing the mesh"}
			</p>}
			<SolverCaseReview check={solverPrecheck} diagnosis={view.solverDiagnosis} disabled={disabled}
				checking={pending === "solver-precheck"} diagnosing={pending === "solver-diagnose"}
				onCheck={matchingMesh && !residentMesh ? () => void act({ kind: "solver-precheck", revision: draft.revision,
					specHash: setup.hash, attemptId: execution.attemptId }) : undefined}
				onDiagnose={execution && (execution.stage === "uncertain" || execution.stage === "failed" && !execution.meshFailure && execution.mesh?.checkMeshPassed) ?
					() => void act({ kind: "solver-diagnose", attemptId: execution.attemptId }) : undefined} />
			<div className="workflow-actions">
				<button disabled={disabled} onClick={() => onAsk("Use the sent STEP and supporting documents to draft the simulation conditions. Show sources, assumptions, conflicts and missing inputs. When the inputs are complete, prepare the simulation settings for the selected STEP for my review.")}>Work on setup in chat</button>
				{matchingMesh && !residentMesh && <button className="primary" disabled={disabled || !!cloudGate || !!blockedSolverInputs}
					title={cloudGate ? "Resolve the cloud job for this checked mesh before starting a local run." : blockedSolverInputs ? "Resolve the solver precheck findings and check again." : undefined} onClick={() => void act({
					kind: "start", revision: draft.revision, specHash: setup.hash, attemptId: execution.attemptId,
				})}>Start solver</button>}
				{executing && !preparing && <button disabled={stopping} onClick={() => void act({ kind: "stop", attemptId: execution.attemptId })}>Stop {execution.stage === "preparing" ? "preparation" : "solver"}</button>}
				{execution?.stage === "uncertain" && <button onClick={() => void refresh()}>Check solver status</button>}
				{execution?.run && (execution.stage === "verified" || execution.stage === "failed" && !residentMesh) &&
					<button onClick={() => void onOpenRun(execution.run!.runId, execution.mesh?.cells).catch(error => setError(errorText(error)))}>Open result</button>}
			</div>
			{(execution || view.currentReviewGrid?.status === "current") && <CloudSolvePanel key={`${project}:${taskId}:${execution?.attemptId ?? view.currentReviewGrid?.selection?.meshSha256}`} api={api} scope={{ project, taskId }} view={view}
				disabled={disabled} mayExport={matchingMesh && !residentMesh} onPending={setCloudPending}
				onImported={receiveCloudReturn} onCheckpointImported={onCheckpointImported} />}
		</div>
	</div> : error ? <p className="workflow-read-error" role="alert">{error}</p> : undefined;
	return render({
		cad,
		cadStatus: view.cad ? cadRepairStatus(view.cad) : view.pcurveFit ? "Fit diagnostic saved" : undefined,
		setup: setupCard,
		setupTitle: hasSetup ? draft.title : undefined,
		setupStatus: hasSetup ? setupStatus : undefined,
		checkedMeshCaseId: checkedMesh?.caseId ?? (matchingMesh ? preparation?.case?.directory.split("/").at(-1) : undefined),
		cloudMeshLocation: residentMesh?.targetLabel,
		historicalMeshRunIds: view.historicalMeshRunIds,
		hasSetupReview: hasSetup,
		preparingMesh,
	});
}
