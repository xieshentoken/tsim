import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { MeshDecision, ReviewDecision } from "../../../engine/types.ts";
import type { AgentEvent, AppStatus, MeshRequest, ReviewRequest, ViewPayload } from "../../shared/api.ts";
import type { TaskAction, TaskList } from "../../shared/tasks.ts";
import { workflowArtifactKey, type WorkflowPreviewModel, type WorkflowScope, type WorkflowView, type WorkflowViewportArtifact } from "../../shared/simulation-workflow.ts";
import { chatCommand, chatGPTCommand, CHATGPT_COMMAND_HELP, materialCommand, reportCommand } from "../../shared/chat-commands.ts";
import type { ProjectDeleteRequest } from "../../shared/project-delete.ts";
import { removeProjectPreferences } from "./project-preferences.ts";
import type { SolverResultEvidence } from "../../shared/solver-result.ts";
import { sameSolverResult, solverResultMatches } from "../../shared/solver-result.ts";
import type { Study } from "../../../engine/study.ts";
import type { ChatItem } from "../Chat.tsx";
import { emptyResults, runResultsReducer } from "./runResults.ts";
import { useChatAttachments } from "../chat/useChatAttachments.ts";
import { useWorkspaceActivity } from "./useWorkspaceActivity.ts";
import type { WorkspaceActivity } from "../../shared/workspace-activity.ts";
import { createHistoricalMeshPreview, type HistoricalMeshPreview } from "./historicalMeshPreview.ts";

import { selectedPath, selectionOwns, type PreviewSelection, type SelectedTarget } from "./viewportSelection.ts";
import { useReviewGridCheckpoints } from "./useReviewGridCheckpoints.ts";
import { frameMatchesScope, loadWorkflowViewport, workflowFallbackModel } from "./workflowViewportRecovery.ts";
import type { HistoricalMeshPayload, HistoricalMeshSelection } from "../../shared/model-window.ts";
import { checkpointPayloadMatches } from "./reviewGridCheckpointSelection.ts";
import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";

function mergeSavedNotices(history: ChatItem[], current: ChatItem[]): ChatItem[] {
	const ids = new Set(history.map(item => item.entryId));
	return [...history, ...current.filter(item => {
		if (ids.has(item.entryId)) return false;
		if (item.kind === "notice") return item.noticeType === "cloudMeshAcceptance" || item.noticeType === "workflowFailure";
		return item.kind === "solverResult" && !history.some(saved => saved.kind === "solverResult" && sameSolverResult(saved, item));
	})];
}

/** Existing IPC/session events adapted to presentation state; no solver logic lives in the renderer. */
export function useWorkspaceSession(openChatGPTPanel: () => void) {
	const api = window.thermal;
	const [tasks, setTasks] = useState<TaskList>();
	const [changingTask, setChangingTask] = useState(false);
	const generation = useRef(0);
	const [status, setStatus] = useState<AppStatus>();
	const [items, setItems] = useState<ChatItem[]>([]);
	const [busy, setBusy] = useState(false);
	const [sending, setSending] = useState(false);
	const stepSelection = useRef<WorkflowScope | undefined>(undefined);
	const [pendingStepSelection, setPendingStepSelection] = useState<WorkflowScope>();
	const [openingProject, setOpeningProject] = useState(false);
	const [importingModel, setImportingModel] = useState(false);
	const importingModelRef = useRef(false);
	const [deleting, setDeleting] = useState(false);
	const [review, setReview] = useState<ReviewRequest>();
	const [meshRequest, setMeshRequest] = useState<MeshRequest>();
	const [view, setView] = useState<ViewPayload>();
	const [historicalMesh, setHistoricalMesh] = useState<HistoricalMeshPreview>();
	const [historyPreview] = useState(() => createHistoricalMeshPreview(
		(scope, runId) => api.previewHistoricalWorkflowMesh(scope, runId), setHistoricalMesh,
	));
	const currentView = useRef<ViewPayload | undefined>(undefined);
	const viewIntent = useRef(0);
	const manualNavigation = useRef(0);
	const currentSessionKey = useRef("");
	const [viewerNavigation, setViewerNavigation] = useState(0);
	const previewSelection = useRef<PreviewSelection | undefined>(undefined);
	const [followingWorkflow, setFollowingWorkflow] = useState(true);
	const pinned = useRef(false);
	const selectedTarget = useRef<SelectedTarget | undefined>(undefined);
	const selectedFrame = useRef<ViewPayload | undefined>(undefined);
	const displayedArtifactKey = useRef<string | undefined>(undefined);
	const stepFrame = useRef<{ key: string; payload: ViewPayload } | undefined>(undefined);
	const lastStepFrame = useRef<{ scope: string; payload: ViewPayload; artifactKey?: string } | undefined>(undefined);
	const [viewportRetry, setViewportRetry] = useState(0);
	const [workflowMeshOptions, setWorkflowMeshOptions] = useState<{ scope: string; artifactKey: string; preview: Omit<HistoricalMeshPayload, "topology"> }>();
	const workflowNeedsRead = useRef(false);
	const workflowMeshSelectionKey = useRef<string | undefined>(undefined);
	const workflowMeshSelection = useRef<HistoricalMeshSelection | undefined>(undefined);
	const stepResult = useRef<string | undefined>(undefined);
	const managedView = useRef<{ scope: string; holdFrame: boolean; artifactKey?: string; verifiedRun?: string } | undefined>(undefined);
	const [latestWorkflow, setLatestWorkflow] = useState<{ key: string; holdFrame: boolean; model?: WorkflowPreviewModel; artifact?: WorkflowViewportArtifact; fallbackModel?: WorkflowPreviewModel }>();
	const [setupReviewRequest, setSetupReviewRequest] = useState<WorkflowScope>();
	const lastAutomaticPreview = useRef<string | undefined>(undefined);
	const lastAutomaticArtifact = useRef<string | undefined>(undefined);
	const [previewing, setPreviewing] = useState<string>();
	const [previewError, setPreviewError] = useState<string>();
	const [previewProgress, setPreviewProgress] = useState<string>();
	const toolRuns = useRef(new Map<string, string>());
	const [results, dispatchResult] = useReducer(runResultsReducer, emptyResults);
	const selected = results.activeId ? results.records[results.activeId] : undefined;
	const { run, context: runContext, checks = [], metrics = [] } = selected ?? {};
	const [study, setStudy] = useState<Study>();
	const [viewTitle, setViewTitle] = useState("");
	const [seed, setSeed] = useState<{ text: string; append?: boolean; preserveDraft?: boolean }>();
	const [lastImportedModel, setLastImportedModel] = useState<{ project: string; taskId: string; file: string }>();
	const [projectVersion, setProjectVersion] = useState(0);
	const projectModelsChanged = () => setProjectVersion(value => value + 1);
	const [deciding, setDeciding] = useState(false);
	const [decisionError, setDecisionError] = useState<string>();
	const notice = useCallback((text: string) => setItems((xs) => [...xs, { kind: "notice", text }]), []);
	const failed = useCallback((error: unknown) => {
		setItems((xs) => [...xs, { kind: "error", text: error instanceof Error ? error.message : String(error) }]);
	}, []);
	const refresh = useCallback(async () => {
		try { const [status, tasks] = await Promise.all([api.status(), api.tasks()]); setStatus(status); setTasks(tasks); }
		catch (error) { failed(error); }
	}, [api, failed]);
	const taskAction = async (action: TaskAction) => {
		if (busy || checkingStep || changingTask || review || meshRequest || attachmentState.working) throw new Error("Finish the current operation before changing tasks.");
		historyPreview.clear();
		setChangingTask(true);
		try {
			await cancelPreview();
			const next = await api.taskAction(action);
			if (next.activeId !== tasks?.activeId) { generation.current++; setItems([]); setSeed(undefined); }
			setTasks(next);
			setStatus(await api.status());
		} catch (error) {
			if (action.kind === "delete") await refresh();
			throw error;
		} finally { setChangingTask(false); }
	};
	const send = async (text: string, attachmentIds?: string[]) => {
		if (checkingStep || stepSelection.current) throw new Error("Wait for the STEP inspection to finish. Your draft has been kept.");
		const owner = generation.current;
		if (attachmentState.working || attachmentState.loading) throw new Error("Wait for the attached files to finish loading.");
		const local = chatGPTCommand(text);
		if (local === "invalid") throw new Error(CHATGPT_COMMAND_HELP);
		if (local) {
			setSending(true);
			try {
				const result = await api.collaboration.connectionCommand(local);
				if (generation.current === owner) {
					if (result.status === "error") failed(result.message); else notice(result.message);
					if (result.openPanel) openChatGPTPanel();
				}
			} finally { setSending(false); }
			return;
		}
		const report = reportCommand(text);
		const localMaterial = materialCommand(text);
		const command = report || localMaterial || chatCommand(text);
		if (command) setBusy(true);
		setSending(true);
		try {
			await api.prompt(text, attachmentIds?.length ? { taskId: taskId!, ids: attachmentIds } : undefined);
			await attachmentState.refresh();
			const [history, tasks] = await Promise.all([api.history(), api.tasks()]);
			if (generation.current === owner) {
				setItems(items => mergeSavedNotices(history, items));
				setTasks(tasks);
				if (report || localMaterial) setProjectVersion(value => value + 1);
			}
		} catch (error) {
			if (report && error instanceof Error) {
				const message = error.message.replace(/^Error invoking remote method ['"]?thermal:prompt['"]?:\s*(?:Error:\s*)?/, "");
				if (message !== error.message) throw new Error(message, { cause: error });
			}
			throw error;
		} finally {
			if (command && generation.current === owner) setBusy(false);
			setSending(false);
		}
	};

	useEffect(() => { void refresh(); }, [refresh]);
	const project = status?.project;
	const taskId = status?.taskId;
	const nativeActivity = useWorkspaceActivity(api, project, taskId);
	const selectingStep = !!pendingStepSelection && pendingStepSelection.project === project && pendingStepSelection.taskId === taskId;
	const checkingStep = nativeActivity?.kind === "stepInspection" ? nativeActivity :
		selectingStep ? { kind: "stepInspection" as const, detail: "Preparing the selected STEP" } : undefined;
	const runStepSelection = async <T>(scope: WorkflowScope, select: () => Promise<T>) => {
		if (stepSelection.current || checkingStep) return;
		stepSelection.current = scope;
		setPendingStepSelection(scope);
		try { return await select(); }
		finally { stepSelection.current = undefined; setPendingStepSelection(undefined); }
	};
	const sessionKey = `${project ?? "loading"}:${taskId ?? "legacy"}`;
	currentSessionKey.current = sessionKey;
	const currentWorkflow = latestWorkflow?.key === sessionKey ? latestWorkflow : undefined;
	const stepFrameKey = JSON.stringify([sessionKey, currentWorkflow?.model?.id, currentWorkflow?.artifact && workflowArtifactKey(currentWorkflow.artifact)]);
	const receiveWorkflowView = useCallback((scope: WorkflowScope, snapshot: WorkflowView) => {
		const key = `${scope.project}:${scope.taskId}`;
		if (key !== currentSessionKey.current) return;
		const model = snapshot.previewModels?.[0] ?? snapshot.currentAnalysisModel;
		const fallbackModel = workflowFallbackModel(snapshot);
		const artifact = snapshot.viewportArtifact;
		const holdFrame = snapshot.execution?.stage === "failed" || snapshot.execution?.stage === "uncertain" || snapshot.preparation?.stage === "blocked";
		managedView.current = snapshot.draft.model || snapshot.execution
			? { scope: key, holdFrame, artifactKey: artifact && workflowArtifactKey(artifact),
				verifiedRun: artifact?.kind === "result" ? artifact.runId : undefined } : undefined;
		setLatestWorkflow(previous => previous?.key === key && previous.model?.id === model?.id && previous.fallbackModel?.id === fallbackModel?.id && previous.holdFrame === holdFrame &&
			(previous.artifact && workflowArtifactKey(previous.artifact)) === (artifact && workflowArtifactKey(artifact))
			? previous : { key, model, artifact, fallbackModel, holdFrame });
	}, []);
	const receiveCloudReturn = (scope: WorkflowScope, snapshot: WorkflowView) => {
		if (`${scope.project}:${scope.taskId}` !== currentSessionKey.current || openingProject || changingTask) return;
		projectModelsChanged();
		if (snapshot.viewportArtifact?.kind === "result") {
			++viewIntent.current;
			manualNavigation.current++;
			historyPreview.clear();
			pinned.current = false;
			lastAutomaticArtifact.current = undefined;
			setFollowingWorkflow(true);
		}
		receiveWorkflowView(scope, snapshot);
	};
	const attachmentState = useChatAttachments(api, taskId, sessionKey);
	const projectSwitchLocked = busy || !!checkingStep || sending || changingTask || openingProject || importingModel || deleting || !!review || !!meshRequest ||
		(!!previewing && !followingWorkflow) || attachmentState.working;
	const changeProject = async (open: () => Promise<Awaited<ReturnType<typeof api.openProject>> & { error?: string }>) => {
		if (projectSwitchLocked) throw new Error("Finish the current operation before changing projects.");
		setOpeningProject(true);
		try {
			await api.cancelModelPreview();
			const { status: nextStatus, tasks: nextTasks, error } = await open();
			if (nextStatus.project !== project) {
				historyPreview.clear();
				generation.current++;
				setItems([]);
				setSeed(undefined);
			}
			setStatus(nextStatus);
			setTasks(nextTasks);
			if (error) throw new Error(error);
		} finally { setOpeningProject(false); }
	};
	const openProject = async (name: string) => {
		if (name !== project) await changeProject(() => api.openProject(name, true));
	};
	const createProject = (name: string) => changeProject(() => api.createProject(name));
	const renameProject = (name: string, nextName: string) => changeProject(() => api.renameProject(name, nextName));
	const reviewProjectDeletion = useCallback((name: string) => api.reviewProjectDeletion(name), [api]);
	const deleteProject = async (name: string, token: string) => {
		await changeProject(() => api.deleteProject(name, token));
		try { removeProjectPreferences(name); } catch (error) { console.error("Could not remove project preferences", error); }
	};
	useEffect(() => {
		if (!project) return;
		let current = true;
		historyPreview.clear();
		generation.current++;
		const restoredViewIntent = ++viewIntent.current;
		previewSelection.current = undefined;
		lastAutomaticPreview.current = undefined;
		lastAutomaticArtifact.current = undefined;
		pinned.current = false;
		selectedTarget.current = undefined; selectedFrame.current = undefined; stepFrame.current = undefined; stepResult.current = undefined; displayedArtifactKey.current = undefined;
		setFollowingWorkflow(true);
		lastStepFrame.current = undefined; workflowMeshSelection.current = undefined; workflowMeshSelectionKey.current = undefined; setWorkflowMeshOptions(undefined); workflowNeedsRead.current = false;
		setSetupReviewRequest(previous => previous?.project === project && previous?.taskId === taskId ? previous : undefined);
		setPreviewing(undefined);
		setPreviewError(undefined);
		setPreviewProgress(undefined);
		setSeed(undefined);
		dispatchResult({ type: "reset" });
		currentView.current = undefined;
		toolRuns.current.clear();
		setView(undefined);
		setViewTitle("");
		setStudy(undefined);
		void (async () => {
			const history = await api.history();
			if (!current) return;
			setItems(items => mergeSavedNotices(history, items));
			const list = await api.tasks();
			if (!current || (taskId && list.activeId !== taskId)) return;
			const runId = list.tasks.find(t => t.id === list.activeId)?.runId;
			if (runId) {
				const workflow = taskId ? await api.simulationWorkflow({ project, taskId }).catch(() => undefined) : undefined;
				if (!current) return;
				const result = workflow?.previewModels?.length || workflow?.viewportArtifact || viewIntent.current !== restoredViewIntent
					? await api.readRunSummary(runId) : await api.openRun(runId);
				if (current) dispatchResult({ type: "update", runId, activateIfEmpty: true, patch: {
					run: result.status, context: { title: result.title, runId, cells: result.cells }, checks: result.checks, metrics: result.metrics,
				} });
			}
		})().catch(error => { if (current) failed(error); });
		return () => { current = false; };
	}, [api, project, taskId, failed, historyPreview]);

	useEffect(() => {
		const onEvent = (event: AgentEvent) => {
			switch (event.kind) {
				case "modelState":
					setStatus(current => current?.project === event.project && current.taskId === event.taskId ? {...current, model:event.model, contextUsage:event.contextUsage} : current);
					break;
				case "user":
					setBusy(true);
					attachmentState.accepted(event.attachments ?? []);
					setItems((xs) => [...xs, { kind: "user", text: event.text, attachments: event.attachments }]);
					break;
				case "notice":
					setItems((xs) => [...xs, { kind: "notice", text: event.text }]);
					break;
				case "cloudMeshAcceptance":
				case "workflowFailure":
					if (event.project === project && event.taskId === taskId) {
						setItems(items => items.some(item => item.entryId === event.item.entryId) ? items : [...items, event.item]);
					}
					break;
				case "solverResult":
					if (event.project === project && event.taskId === taskId) {
						setItems(items => {
							const previous = items.findIndex(item => item.entryId === event.item.entryId || item.kind === "solverResult" && sameSolverResult(item, event.item));
							return previous < 0 ? [...items, event.item] : items.map((item, index) => index === previous ? event.item : item);
						});
					}
					break;
				case "meshConfirmation":
					if (event.reporting) setBusy(true);
					setItems((xs) => [...xs, { kind: "notice", text: event.text }]);
					break;
				case "openChatGPTPanel":
					openChatGPTPanel();
					break;
				case "openSetupReview":
					setSetupReviewRequest({ project: event.project, taskId: event.taskId });
					break;
				case "previewProgress":
					if (previewSelection.current && ("model" in previewSelection.current
						? previewSelection.current.model.id === event.modelId : previewSelection.current.path === event.path)) setPreviewProgress(event.text);
					break;
				case "text":
					setItems((xs) => {
						const last = xs.at(-1);
						return last?.kind === "assistant"
							? [...xs.slice(0, -1), { kind: "assistant", text: last.text + event.delta }]
							: [...xs, { kind: "assistant", text: event.delta }];
					});
					break;
				case "toolStart":
					setItems((xs) => [...xs, { kind: "tool", id: event.id, name: event.name, state: "running" }]);
					if (event.args && typeof event.args === "object" && "runId" in event.args && typeof event.args.runId === "string") {
						toolRuns.current.set(event.id, event.args.runId);
					}
					break;
				case "meshProgress": {
					const receivedAt = performance.now();
					setItems(xs => xs.map(x => x.kind === "tool" && x.id === event.id && x.state === "running"
						? { ...x, meshProgress: { ...event.progress, receivedAt } } : x));
					break;
				}
				case "toolEnd": {
					if (["design_graded_spreader", "design_spreader_example", "verify_graded_spreader"].includes(event.name))
						setProjectVersion(value => value + 1);
					const failedMesh = event.meshOutcome === "quality-failed" || event.meshOutcome === "mesh-failed" || event.meshOutcome === "blocked";
					setItems((xs) => xs.map((x) => x.kind === "tool" && x.id === event.id
						? { ...x, state: event.isError || failedMesh ? "failed" : "done", summary: event.summary, meshOutcome: event.meshOutcome } : x));
					const runId = toolRuns.current.get(event.id);
					toolRuns.current.delete(event.id);
					if (event.isError) break;
					if (runId && event.details?.tool === "verify_results") dispatchResult({ type: "update", runId, patch: { checks: event.details.checks }, activateIfEmpty: true });
					if (runId && event.details?.tool === "compute_metrics") dispatchResult({ type: "update", runId, patch: { metrics: event.details.metrics }, activateIfEmpty: true });
					if (event.details?.tool === "run_solver") {
						const next = event.details.status;
						dispatchResult({ type: "update", runId: next.runId, patch: { run: next }, activateIfEmpty: true });
					}
					if (event.details?.tool === "study") setStudy(event.details.study);
					break;
				}
				case "settled":
				case "error":
					setBusy(false);
					setMeshRequest(undefined);
					setReview(undefined);
					toolRuns.current.clear();
					if (event.kind === "error") failed(new Error(event.message));
					break;
			}
		};
		const off = [
			api.onAgentEvent(onEvent),
			api.onReviewRequest((request) => { setDecisionError(undefined); setReview(request); }),
			api.onMeshRequest((request) => { setDecisionError(undefined); setMeshRequest(request); }),
			api.onView((payload) => {
				if (payload.workflowScope && (payload.workflowScope.project !== project || payload.workflowScope.taskId !== taskId)) return;
				const gate = managedView.current;
				if (payload.selectedViewport && (!pinned.current || !selectionOwns(selectedTarget.current, payload))) return;
				if (pinned.current && selectionOwns(selectedTarget.current, payload) && !payload.backgroundModel && !payload.agentRequested) selectedFrame.current = payload;
				if (payload.backgroundModel) {
					const selection = previewSelection.current;
					if (pinned.current || !selection || !("model" in selection) || payload.workflowModel?.id !== selection.model.id ||
						!frameMatchesScope(payload, selection.scope)) return;
					if (gate?.scope === sessionKey && gate.holdFrame && currentView.current && !currentView.current.selectedViewport) return;
				}
				if (payload.agentRequested && (pinned.current || gate?.scope === sessionKey && gate.verifiedRun !== payload.request.runId)) return;
				displayedArtifactKey.current = undefined;
				currentView.current = payload;
				if (!pinned.current && frameMatchesScope(payload, { project: project!, taskId: taskId! }))
					lastStepFrame.current = { scope: sessionKey, payload };
				setView(payload);
				if (!payload.bundle.preview && !payload.reviewGridCheckpoint) {
					dispatchResult({ type: "select", runId: payload.request.runId });
					setStudy(undefined);
				}
				setViewTitle(payload.workflowModel?.name ?? (payload.bundle.preview === "geometry" ? payload.request.runId : payload.request.runId.split("@")[0]));
			}),
		];
		return () => off.forEach((unsubscribe) => unsubscribe());
	}, [api, failed, attachmentState.accepted, openChatGPTPanel, project, taskId, sessionKey]);

	const importModels = async (paths?: string[]) => {
		if (importingModelRef.current) return;
		importingModelRef.current = true;
		setImportingModel(true);
		const owner = generation.current;
		try {
			const result = await api.importModels(paths);
			if (!result) return;
			notice(result.message);
			setProjectVersion((value) => value + 1);
			if (owner !== generation.current) return;
			if (result.paths.length) {
				setLastImportedModel(result.paths.length === 1 && project && taskId ? { project, taskId, file: result.paths[0]! } : undefined);
				if (result.paths.length > 1) notice("Previewing the first imported model; the others are available in Project & results.");
				await previewModel(result.paths[0]);
			}
		} finally {
			importingModelRef.current = false;
			setImportingModel(false);
		}
	};
	const importResults = async () => {
		const result = await api.importResults();
		if (!result) return;
		notice(result.message);
		setProjectVersion((value) => value + 1);
	};
	const reverifySolverResult = async (evidence: SolverResultEvidence) => {
		const owner = generation.current;
		const scope = project && taskId ? { project, taskId } : undefined;
		if (!scope || !solverResultMatches(evidence, scope)) throw new Error("Return to the project and task that owns this result.");
		const next = await api.simulationWorkflowAction(scope, { kind: "reverify-result", attemptId: evidence.attemptId, runId: evidence.runId });
		if (owner !== generation.current) return;
		if (next.execution?.stage === "uncertain") throw new Error(next.execution.message);
		setProjectVersion(value => value + 1);
	};
	const openSolverSetup = async (evidence: SolverResultEvidence) => {
		const owner = generation.current;
		const scope = project && taskId ? { project, taskId } : undefined;
		if (!scope || !solverResultMatches(evidence, scope)) throw new Error("Return to the project and task that owns this result.");
		const view = await api.simulationWorkflow(scope);
		if (owner !== generation.current) return;
		if (view.execution?.attemptId !== evidence.attemptId || view.execution.run?.runId !== evidence.runId)
			throw new Error("The current setup belongs to a newer attempt. Open this saved run to inspect its results and checks.");
		setSetupReviewRequest({ ...scope });
	};
	const openRun = async (runId: string, cells?: number) => {
		historyPreview.clear();
		setViewerNavigation(value => value + 1);
		const intent = ++viewIntent.current;
		const owner = generation.current;
		pinView({ kind: "result", runId });
		setPreviewing(undefined); setPreviewError(undefined);
		const result = await api.openRun(runId, true);
		if (intent !== viewIntent.current || owner !== generation.current) return;
		dispatchResult({ type: "update", runId, patch: { run: result.status, context: { title: result.title, runId, cells: cells ?? result.cells }, checks: result.checks, metrics: result.metrics } });
		notice('Showing the earlier run "' + result.title + '".');
	};
	const pinView = (target: SelectedTarget) => {
		manualNavigation.current++;
		const previous = currentView.current;
		if (!pinned.current) stepResult.current = results.activeId;
		if (!pinned.current && previous && (currentWorkflow?.artifact
			? displayedArtifactKey.current === workflowArtifactKey(currentWorkflow.artifact)
			: currentWorkflow?.model && previous.workflowModel?.id === currentWorkflow.model.id)) {
			stepFrame.current = { key: stepFrameKey, payload: previous };
			lastStepFrame.current = { scope: sessionKey, payload: previous, artifactKey: displayedArtifactKey.current };
		}
		if (selectedFrame.current && !selectionOwns(target, selectedFrame.current)) selectedFrame.current = undefined;
		selectedTarget.current = target;
		pinned.current = true; setFollowingWorkflow(false);
	};
	const requestPreview = useCallback(async (selection: PreviewSelection, mode: boolean | "fallback" = false, fromModelWindow = false) => {
		const manual = mode === true;
		const intent = ++viewIntent.current;
		const owner = generation.current;
		const previousView = currentView.current;
		previewSelection.current = selection;
		const name = "model" in selection ? selection.model.name : selection.path;
		setPreviewing(name); setPreviewError(undefined); setPreviewProgress(undefined);
		try {
			const disposition = "model" in selection ? await api.previewWorkflowModel(selection.scope, selection.model.id, manual ? "selected" : mode)
				: await api.previewModel(selection.path, manual ? "selected" : false);
			if (intent !== viewIntent.current || owner !== generation.current) return;
			if (disposition === "external") { notice("Opened " + name + " in ModelPeek."); return; }
			if (manual) {
				historyPreview.clear();
				if (!fromModelWindow) setViewerNavigation(value => value + 1);
			}
			// The view event owns its title, so an older completion cannot rename a newer view.
			if (manual && "path" in selection && currentView.current?.bundle.preview === "geometry" && currentView.current.request.runId === selection.path) {
				notice("Showing the model in " + selection.path + ".");
			}
		} catch (error) {
			if (intent === viewIntent.current && owner === generation.current && currentView.current === previousView) setPreviewError(error instanceof Error ? error.message : String(error));
		} finally {
			if (intent === viewIntent.current && owner === generation.current) { setPreviewing(undefined); setPreviewProgress(undefined); }
		}
	}, [api, historyPreview, notice]);
	const previewModel = (path: string) => {
		pinView({ kind: "step", selection: { path } });
		return requestPreview({ path }, true);
	};
	const selectWorkflowPreview = (scope: WorkflowScope, model: WorkflowPreviewModel, fromModelWindow = false) => {
		const selection = { scope, model };
		if (fromModelWindow && !pinned.current) return requestPreview(selection, false, true);
		pinView({ kind: "step", selection });
		return requestPreview(selection, true, fromModelWindow);
	};
	const restoreFrame = (payload: ViewPayload) => {
		currentView.current = payload; setView(payload);
		setViewTitle(payload.workflowModel?.name ?? payload.request.runId);
		if (!payload.bundle.preview) dispatchResult({ type: "select", runId: payload.request.runId });
	};
	const resumeWorkflow = () => {
		if (!pinned.current) return;
		manualNavigation.current++;
		++viewIntent.current;
		void api.cancelModelPreview().catch(() => {});
		setPreviewing(undefined); setPreviewError(undefined); setPreviewProgress(undefined);
		pinned.current = false;
		dispatchResult({ type: "select", runId: stepResult.current });
		const saved = stepFrame.current;
		if (saved?.key === stepFrameKey || currentWorkflow?.holdFrame && lastStepFrame.current?.scope === sessionKey) {
			const retained = saved?.key === stepFrameKey ? saved.payload : lastStepFrame.current!.payload;
			restoreFrame(retained);
			displayedArtifactKey.current = lastStepFrame.current?.artifactKey;
		}
		else {
			lastAutomaticPreview.current = undefined;
			lastAutomaticArtifact.current = undefined;
		}
		if (workflowNeedsRead.current) lastAutomaticArtifact.current = undefined;
		setFollowingWorkflow(true);
	};
	const showSelected = () => {
		if (pinned.current || !project || !taskId) return;
		const target = selectedTarget.current ?? (currentWorkflow?.model && { kind: "step" as const, selection: { scope: { project, taskId }, model: currentWorkflow.model } });
		if (!target) return;
		const saved = selectedFrame.current;
		setViewerNavigation(value => value + 1);
		pinView(target);
		++viewIntent.current;
		setPreviewing(undefined); setPreviewError(undefined); setPreviewProgress(undefined);
		if (target.kind === "history" && historicalMesh?.runId === target.runId) return;
		if (saved && selectionOwns(target, saved)) { restoreFrame(saved); return; }
		if (target.kind === "step") void requestPreview(target.selection, true).catch(failed);
		else if (target.kind === "checkpoint") void openReviewGridCheckpoint({ project, taskId }, target.checkpointId).catch(failed);
		else if (target.kind === "result") void openRun(target.runId).catch(failed);
		else if (target.kind === "mesh") void previewMesh(target.runId).catch(failed);
		else void historyPreview.open({ project, taskId }, target.runId);
	};
	const selectWorkflowMesh = (selection?: HistoricalMeshSelection) => {
		workflowMeshSelection.current = selection;
		lastAutomaticArtifact.current = undefined;
		setViewportRetry(value => value + 1);
	};
	useEffect(() => {
		if (!project || !taskId || !currentWorkflow || !followingWorkflow || pinned.current || openingProject || changingTask) return;
		const scope = { project, taskId };
		const { model, artifact, fallbackModel } = currentWorkflow;
		if (!artifact) {
			lastAutomaticArtifact.current = undefined;
			if (currentWorkflow.holdFrame && lastStepFrame.current?.scope === sessionKey) {
				++viewIntent.current;
				previewSelection.current = undefined;
				void api.cancelModelPreview().catch(() => {});
				setPreviewing(undefined); setPreviewProgress(undefined);
				if (currentView.current !== lastStepFrame.current.payload) restoreFrame(lastStepFrame.current.payload);
				return;
			}
			const source = currentWorkflow.holdFrame ? fallbackModel : model;
			if (source && lastAutomaticPreview.current !== source.id) {
				lastAutomaticPreview.current = source.id;
				void requestPreview({ scope, model: source }, currentWorkflow.holdFrame ? "fallback" : false);
			}
			return;
		}
		lastAutomaticPreview.current = model?.id;
		const key = workflowArtifactKey(artifact);
		if (lastAutomaticArtifact.current === key) return;
		lastAutomaticArtifact.current = key;
		workflowNeedsRead.current = true;
		if (workflowMeshSelectionKey.current !== key) workflowMeshSelection.current = undefined;
		workflowMeshSelectionKey.current = key;
		const owner = generation.current;
		const intent = ++viewIntent.current;
		const current = () => generation.current === owner && viewIntent.current === intent && !pinned.current &&
			currentSessionKey.current === sessionKey && managedView.current?.scope === sessionKey && managedView.current?.artifactKey === key;
		previewSelection.current = undefined;
		void api.cancelModelPreview().catch(() => {});
		setPreviewing("verified " + (artifact.kind === "result" ? "result" : "mesh")); setPreviewError(undefined); setPreviewProgress(undefined);
		void loadWorkflowViewport({
			load: async () => {
				const result = await api.workflowViewport(scope, artifact, artifact.kind === "result" ? undefined : workflowMeshSelection.current);
				if (current() && result.view.workflowMeshPreview) setWorkflowMeshOptions({ scope: sessionKey, artifactKey: key, preview: result.view.workflowMeshPreview });
				if (result.view.workflowMeshPreview?.unavailable) throw new Error(result.view.workflowMeshPreview.unavailable);
				return result;
			}, current,
			show: ({ view: payload, result }) => {
				workflowNeedsRead.current = false;
				setViewerNavigation(value => value + 1);
				displayedArtifactKey.current = key;
				currentView.current = payload;
				lastStepFrame.current = { scope: sessionKey, payload, artifactKey: key };
				setView(payload);
				setViewTitle(result?.title ?? payload.request.runId);
				if (result) {
					const runId = payload.request.runId;
					dispatchResult({ type: "update", runId, patch: { run: result.status, checks: result.checks, metrics: result.metrics,
						context: { title: result.title, runId, cells: result.cells } } });
					dispatchResult({ type: "select", runId });
					setStudy(undefined);
				}
			},
			restore: () => {
				const saved = lastStepFrame.current;
				if (saved?.scope !== sessionKey) return false;
				restoreFrame(saved.payload); displayedArtifactKey.current = saved.artifactKey;
				return true;
			},
			fallback: fallbackModel && (async () => {
				setPreviewing(fallbackModel.name);
				previewSelection.current = { scope, model: fallbackModel };
				await api.previewWorkflowModel(scope, fallbackModel.id, "fallback");
			}),
			error: message => setPreviewError(`Could not display the verified ${artifact.kind === "result" ? "result" : "mesh"}. ${message}`),
		}).finally(() => { if (current()) { setPreviewing(undefined); setPreviewProgress(undefined); } });
	}, [api, project, taskId, sessionKey, currentWorkflow, followingWorkflow, openingProject, changingTask, requestPreview, viewportRetry]);
	const cancelPreview = async () => {
		++viewIntent.current;
		setPreviewing(undefined); setPreviewError(undefined); setPreviewProgress(undefined);
		await api.cancelModelPreview();
	};
	const retryPreview = async () => {
		if (!pinned.current && currentWorkflow?.artifact) {
			lastAutomaticArtifact.current = undefined;
			setViewportRetry(value => value + 1);
			return;
		}
		if (previewSelection.current) await requestPreview(previewSelection.current, pinned.current);
	};
	const previewMesh = async (runId: string) => {
		historyPreview.clear();
		setViewerNavigation(value => value + 1);
		const intent = ++viewIntent.current;
		const owner = generation.current;
		pinView({ kind: "mesh", runId });
		setPreviewing(undefined); setPreviewError(undefined);
		await api.previewMesh(runId, true);
		if (intent !== viewIntent.current || owner !== generation.current) return;
		notice("Showing the mesh of that run.");
	};
	const openStudy = async (id: string) => {
		historyPreview.clear();
		const next = await api.openStudy(id);
		setStudy(next);
		notice('Showing the study "' + next.title + '".');
	};
	const openHistoricalMesh = (runId: string) => {
		if (!project || !taskId || openingProject || changingTask) return;
		pinView({ kind: "history", runId });
		++viewIntent.current;
		void historyPreview.open({ project, taskId }, runId);
	};
	const openReviewGridCheckpoint = async (scope: WorkflowScope, checkpointId: string, expectedIntent?: number) => {
		if (scope.project !== project || !taskId || currentSessionKey.current !== sessionKey || openingProject || changingTask ||
			(expectedIntent !== undefined && expectedIntent !== manualNavigation.current)) return;
		const owner = generation.current;
		const intent = ++viewIntent.current;
		historyPreview.clear();
		pinView({ kind: "checkpoint", checkpointId });
		setPreviewing(undefined); setPreviewError(undefined); setPreviewProgress(undefined);
		void api.cancelModelPreview().catch(() => {});
		const activeScope = { project, taskId };
		const result = await api.openReviewGridCheckpoint(activeScope, checkpointId);
		if (owner !== generation.current || intent !== viewIntent.current) return;
		if (!checkpointPayloadMatches(result.view, result.checkpoint, activeScope) || result.checkpoint.id !== checkpointId)
			throw new Error("The returned checkpoint does not match the selected project, task, or checkpoint.");
		currentView.current = result.view;
		selectedFrame.current = result.view;
		displayedArtifactKey.current = undefined;
		setView(result.view); setViewTitle(result.checkpoint.title);
		setViewerNavigation(value => value + 1);
		dispatchResult({ type: "select", runId: undefined });
		setStudy(undefined);
	};
	useReviewGridCheckpoints(api, project && taskId ? { project, taskId } : undefined, {
		intent: () => manualNavigation.current,
		open: (checkpoint: ReviewGridCheckpoint, expectedIntent) => openReviewGridCheckpoint(checkpoint, checkpoint.id, expectedIntent),
		changed: projectModelsChanged, failed,
	});
	const deleteProjectItems = async (request: ProjectDeleteRequest) => {
		if (busy || changingTask || review || meshRequest || deleting || previewing) throw new Error("Finish the current operation before deleting project items.");
		setDeleting(true);
		try {
			const result = await api.deleteProjectItems(request);
			const removed = result.deleted;
			const runIds = removed.filter(i => i.kind === "run").map(i => i.id);
			const shown = currentView.current;
			if (selectedTarget.current && removed.some(item => item.id === selectedPath(selectedTarget.current!))) {
				selectedTarget.current = undefined; selectedFrame.current = undefined; historyPreview.clear();
			}
			if (stepFrame.current && removed.some(item => item.id === stepFrame.current!.payload.request.runId)) stepFrame.current = undefined;
			if (shown && removed.some(i => i.id === shown.request.runId && i.kind === (shown.bundle.preview === "geometry" ? "model" : "run"))) {
				++viewIntent.current;
				currentView.current = undefined; previewSelection.current = undefined;
				setView(undefined); setViewTitle(""); setPreviewError(undefined);
			}
			if (removed.some(i => i.kind === "model")) projectModelsChanged();
			dispatchResult({ type: "remove", runIds });
			if (study && (removed.some(i => i.kind === "study" && i.id === study.id) || study.variants.some(v => v.runId && runIds.includes(v.runId)))) setStudy(undefined);
			setTasks(await api.tasks());
			return result;
		} finally { setDeleting(false); }
	};
	const decide = async (decision: ReviewDecision) => {
		if (!review || deciding) return;
		setDeciding(true);
		setDecisionError(undefined);
		try {
			await api.respondReview(review.id, decision);
			setReview(undefined);
		} catch (error) {
			setDecisionError(error instanceof Error ? error.message : String(error));
		} finally { setDeciding(false); }
	};
	const decideMesh = async (decision: MeshDecision) => {
		if (!meshRequest || deciding) return;
		setDeciding(true);
		setDecisionError(undefined);
		try {
			await api.respondMesh(meshRequest.id, decision);
			setMeshRequest(current => current?.id === meshRequest.id ? undefined : current);
		} catch (error) {
			setDecisionError(error instanceof Error ? error.message : String(error));
		} finally { setDeciding(false); }
	};

	const activity: WorkspaceActivity | undefined = checkingStep ?? nativeActivity ??
		(openingProject || changingTask ? { kind: "opening" } : attachmentState.working || importingModel ? { kind: "files" }
			: review || meshRequest ? { kind: "approval" } : busy || sending ? { kind: "agent" }
			: previewing ? { kind: "preview", detail: previewProgress } : undefined);

	return {
		activity, checkingStep, runStepSelection,
		api, status, tasks, taskAction, changingTask, send, sessionKey, items, busy: busy || changingTask || deleting || attachmentState.working, deleting, deleteProjectItems, review, meshRequest, view, viewTitle, run, runContext, checks, metrics, study, seed,
		openProject, createProject, renameProject, reviewProjectDeletion, deleteProject, projectSwitch: { disabled: projectSwitchLocked, pending: openingProject },
		attachments: attachmentState.attachments, attachmentsLoading: attachmentState.loading, attachmentBusy: attachmentState.working, attachmentError: attachmentState.error, attachFiles: attachmentState.attach, removeAttachment: attachmentState.remove,
		lastImportedModel: lastImportedModel && lastImportedModel.project === project && lastImportedModel.taskId === taskId ? lastImportedModel.file : undefined,
		clearImportedModel: () => setLastImportedModel(undefined),
		projectVersion, projectModelsChanged, deciding, decisionError, refresh, failed, importingModel, importModels, importResults, openRun, openStudy, openReviewGridCheckpoint,
		previewModel, previewMesh, previewing, previewError, previewProgress, cancelPreview, retryPreview, decide, decideMesh, setSeed,
		workflowMeshOptions: followingWorkflow && workflowMeshOptions?.scope === sessionKey && workflowMeshOptions.artifactKey === (currentWorkflow?.artifact && workflowArtifactKey(currentWorkflow.artifact)) ? workflowMeshOptions.preview : undefined,
		followingWorkflow, showSelected, selectWorkflowMesh, canShowSelected: !!(selectedTarget.current || currentWorkflow?.model), viewerNavigation, canFollowWorkflow: !!(currentWorkflow?.model || currentWorkflow?.artifact), receiveWorkflowView, receiveCloudReturn, selectWorkflowPreview, resumeWorkflow,
		historicalMesh: !followingWorkflow && historicalMesh?.scope.project === project && historicalMesh?.scope.taskId === taskId && !openingProject && !changingTask ? historicalMesh : undefined,
		openHistoricalMesh, closeHistoricalMesh: () => {
			historyPreview.clear();
			if (selectedTarget.current?.kind === "history") {
				const base = currentView.current;
				selectedTarget.current = base ? base.bundle.preview === "geometry" ? { kind: "step", selection: { path: base.request.runId } } :
					{ kind: base.bundle.preview ? "mesh" : "result", runId: base.request.runId } : undefined;
				selectedFrame.current = base;
			}
		},
		openSolverSetup, reverifySolverResult,
		openLocalSetup: () => { if (project && taskId) setSetupReviewRequest({ project, taskId }); },
		setupReviewRequest: setupReviewRequest?.project === project && setupReviewRequest?.taskId === taskId ? setupReviewRequest : undefined,
	};
}
