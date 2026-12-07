/** Isolated session + real Viewer. All native operations use controlled synthetic responses. */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { useWorkspaceSession } from "../src/app/renderer/workspace/useWorkspaceSession.ts";
import { Viewer } from "../src/app/renderer/Viewer.tsx";
import type { AgentEvent, ModelPreviewMode, ThermalApi, ViewPayload } from "../src/app/shared/api.ts";
import type { CurrentMeshWindowPayload, HistoricalMeshSelection } from "../src/app/shared/model-window.ts";
import type { WorkflowScope, WorkflowView, WorkflowViewportArtifact } from "../src/app/shared/simulation-workflow.ts";
import "../src/app/renderer/styles/tokens.css";
import "../src/app/renderer/styles/viewer.css";
const project = "/synthetic/viewport";
let taskId = "task-a";
const model = { id: "bound", file: "bound.step", name: "bound.step", sha256: "a".repeat(64), role: "setup" as const };
const listeners = new Set<(event: AgentEvent) => void>();
const views = new Set<(payload: ViewPayload) => void>();
const requests: Array<{ scope: WorkflowScope; artifact: WorkflowViewportArtifact; selection?: HistoricalMeshSelection; resolve(value: { view: ViewPayload }): void; reject(cause: Error): void }> = [];
const selectedRequests: Array<{ selection?: HistoricalMeshSelection; resolve(value: CurrentMeshWindowPayload): void; reject(cause: Error): void }> = [];
const sourceCalls: string[] = [];
const sourceModes: ModelPreviewMode[] = [];
let deferSource = false;
let finishSource: (() => void) | undefined;
function source(scope: WorkflowScope, selectedViewport = false): ViewPayload {
	return { regionKinds: { plate: "solid" }, workflowScope: scope, workflowModel: model, selectedViewport, backgroundModel: !selectedViewport,
		request: { runId: model.file, field: "T", display: "surface" }, bundle: { time: "", twoD: false, preview: "geometry", rangeC: [0, 1], patches: [{ region: "plate", patch: "STEP", role: "boundary", regionKind: "solid", positionsMm: Float32Array.from([0,0,0,1,0,0,0,1,0]), triangles: Uint32Array.from([0,1,2]), temperatureC: new Float32Array(0) }] } };
}
function mesh(selection?: HistoricalMeshSelection, unavailable?: string): CurrentMeshWindowPayload {
	return { identity: "native-mesh", cells: 20, problems: [], selection, unavailable,
		regions: [{ name: "plate", cells: 20, coverage: { faces: 10, displayedFaces: selection ? 2 : 1 }, patches: [{ name: "wall", faces: 8, displayedFaces: selection ? 2 : 1 }, { name: "heater", faces: 2, displayedFaces: 0 }] }],
		sectionRegionKinds: { plate: "solid" }, topology: unavailable ? undefined : [{ region: "plate", regionKind: "solid", positionsMm: Float32Array.from([0,0,0,1,0,0,0,1,0]), faceOffsets: Uint32Array.from([0,3]), faceVertices: Uint32Array.from([0,1,2]), triangles: Uint32Array.from([0,1,2]), patches: [{ name: selection?.patch ?? "wall", startFace: 0, faces: 1, triangleStart: 0, triangleEnd: 3 }] }] };
}
const api = {
	status: async () => ({ project, taskId }), tasks: async () => ({ activeId: taskId, tasks: [{ id: taskId, title: taskId }] }), history: async () => [],
	chatAttachments: async () => ({ taskId, attachments: [] }), workspaceActivity: async () => ({ project, taskId }),
	reviewGridCheckpointStatus: async () => ({ checkpoints: [] }),
	onAgentEvent: (callback: (event: AgentEvent) => void) => { listeners.add(callback); return () => listeners.delete(callback); },
	onView: (callback: (payload: ViewPayload) => void) => { views.add(callback); return () => views.delete(callback); },
	onReviewRequest: () => () => {}, onMeshRequest: () => () => {}, cancelModelPreview: async () => {},
	workflowViewport: (scope: WorkflowScope, artifact: WorkflowViewportArtifact, selection?: HistoricalMeshSelection) => new Promise<{ view: ViewPayload }>((resolve, reject) => { requests.push({ scope, artifact, selection, resolve, reject }); }),
	previewWorkflowModel: async (scope: WorkflowScope, id: string, mode: ModelPreviewMode) => {
		sourceCalls.push(id);
		sourceModes.push(mode);
		if (deferSource) await new Promise<void>(resolve => { finishSource = resolve; });
		for (const callback of views) callback(source(scope, mode === "selected"));
	},
	previewModel: async (_path: string, mode: boolean | "selected") => { for (const callback of views) callback(source({ project, taskId }, mode === "selected")); },
	previewWorkflowMesh: (_scope: WorkflowScope, _identity: string, selection?: HistoricalMeshSelection) => new Promise<CurrentMeshWindowPayload>((resolve, reject) => { selectedRequests.push({ selection, resolve, reject }); }),
	taskAction: async () => { taskId = taskId === "task-a" ? "task-b" : "task-a"; return { activeId: taskId, tasks: [{ id: taskId, title: taskId }] }; },
} as unknown as ThermalApi;
Object.assign(window, { thermal: api });
const noop = () => {};
function Harness() {
	const workspace = useWorkspaceSession(noop);
	const [selectedWindow, setSelectedWindow] = useState(false);
	Object.assign(window, { __viewport: {
		requests, selectedRequests, sourceCalls, sourceModes,
		deferSource: () => { deferSource = true; }, resolveSource: () => { deferSource = false; finishSource?.(); },
		unrelatedSource: () => { const payload = source({ project, taskId }); payload.workflowModel = { ...model, id: "unrelated-candidate" }; for (const callback of views) callback(payload); },
		snapshot: (attempt = "attempt-a", fallback = true, failed = false) => workspace.receiveWorkflowView({ project, taskId }, {
			draft: { model: { file: model.file }, fields: [], taskId, revision: 1 }, models: [], setupProblems: [],
			previewModels: [{ ...model, id: "unrelated-candidate", role: "candidate" }], currentAnalysisModel: fallback ? model : undefined,
			viewportArtifact: failed ? undefined : { kind: "mesh", attemptId: attempt, fingerprint: "fingerprint" },
			execution: { stage: failed ? "failed" : "mesh_ready" },
		} as unknown as WorkflowView),
		resolve: (index: number, unavailable?: string) => { const request = requests[index]; const data = mesh(request.selection, unavailable); request.resolve({ view: { request: { runId: request.artifact.attemptId, field: "T", display: "surface" }, workflowScope: request.scope, nativeWorkflowMesh: data.topology, workflowMeshPreview: data, workflowMeshArtifact: request.artifact.kind === "result" ? undefined : request.artifact, regionKinds: data.sectionRegionKinds ?? {}, bundle: { time: "", twoD: false, patches: [], rangeC: [0,1], preview: "mesh" } } }); },
		reject: (index: number) => requests[index].reject(new Error("Synthetic bounded preview failure")),
		resolveSelected: (index: number, unavailable?: string) => selectedRequests[index].resolve(mesh(selectedRequests[index].selection, unavailable)),
		select: () => workspace.previewModel(model.file),
		switchTask: () => workspace.taskAction({ kind: "activate", taskId: taskId === "task-a" ? "task-b" : "task-a" } as never),
		selectedWindow: () => setSelectedWindow(true),
		state: () => ({ task: workspace.status?.taskId, view: workspace.view?.request.runId, error: workspace.previewError, following: workspace.followingWorkflow, ready: !workspace.attachmentsLoading }),
	} });
	const summary = selectedWindow ? { scope: { project, taskId }, source: { file: model.file, sha256: model.sha256, revision: 1 }, preview: model, cad: [], mesh: { identity: "native-mesh", status: "local" as const, caseId: "selected-case", message: "Synthetic strict mesh" } } : undefined;
	return <div style={{ width: "1200px", height: "800px", display: "flex" }}><Viewer key={workspace.sessionKey} payload={workspace.view} following={workspace.followingWorkflow} canFollow={workspace.canFollowWorkflow} canSelect={workspace.canShowSelected} onSelectView={workspace.showSelected} onFollowStep={workspace.resumeWorkflow}
		modelWindow={summary} modelNavigation={workspace.viewerNavigation} workflowMeshOptions={workspace.workflowMeshOptions} onSelectWorkflowMesh={workspace.selectWorkflowMesh}
		previewing={workspace.previewing} previewError={workspace.previewError} onRetryPreview={workspace.retryPreview} onCancelPreview={workspace.cancelPreview} /></div>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
