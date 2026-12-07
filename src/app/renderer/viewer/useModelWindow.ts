import { useEffect, useMemo, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { CadProblem, CurrentMeshWindowPayload, HistoricalMeshSelection, MeshWindowProblem, ModelWindowSummary } from "../../shared/model-window.ts";
import type { WorkflowPreviewModel } from "../../shared/simulation-workflow.ts";
import { cadProblemFocus, type SceneFocus } from "./modelWindowFocus.ts";

export function matchesWindowModel(payload: ViewPayload | undefined, summary: ModelWindowSummary | undefined): boolean {
	return !!summary && payload?.bundle.preview === "geometry" && payload.workflowScope?.project === summary.scope.project &&
		payload.workflowScope?.taskId === summary.scope.taskId && payload.request.runId === summary.source.file &&
		payload.workflowModel?.sha256 === summary.source.sha256;
}

export function useModelWindow(basePayload: ViewPayload | undefined, summary: ModelWindowSummary | undefined, navigation: number,
	openModel?: (model: WorkflowPreviewModel) => void) {
	const key = summary?.mesh.identity;
	// Background STEP restoration supplies a view but carries no navigation intent.
	const current = useRef({ key, navigation, epoch: 0 });
	if (current.current.key !== key || current.current.navigation !== navigation)
		current.current = { key, navigation, epoch: current.current.epoch + 1 };
	const epoch = current.current.epoch;
	const intent = useRef(0);
	const focusedRequest = useRef(0);
	const [opened, setOpened] = useState(false);
	const [mesh, setMesh] = useState<{ key: string; epoch: number; pending?: boolean; data?: CurrentMeshWindowPayload; error?: string }>();
	const [selection, setSelection] = useState<{ key: string; epoch: number; kind: "cad" | "mesh"; id: string; request: number }>();
	const currentMesh = mesh && mesh.key === key && mesh.epoch === epoch ? mesh : undefined;
	useEffect(() => { setMesh(previous => previous?.epoch === epoch ? previous : undefined); }, [epoch]);
	const currentSelection = selection?.key === key && selection?.epoch === epoch ? selection : undefined;
	const matchingModel = matchesWindowModel(basePayload, summary);
	const data = currentMesh?.data;
	const meshPayload = useMemo<ViewPayload | undefined>(() => data && (data.bundle || data.topology?.length) ? ({
		request: { runId: summary?.mesh.caseId ?? "", field: "T", display: "surface", markHotspot: false },
		bundle: data.bundle ?? { time: "", twoD: false, patches: [], rangeC: [0, 1], preview: "mesh" },
		nativeWorkflowMesh: data.topology,
		workflowMeshPreview: data.topology ? data : undefined,
		regionKinds: data.sectionRegionKinds ?? Object.fromEntries((data.bundle?.patches ?? []).map(row => [row.region, row.regionKind])),
	}) : undefined, [data, summary?.mesh.caseId]);
	const cad = currentSelection?.kind === "cad" ? summary?.cad.find(row => row.id === currentSelection.id) : undefined;
	const meshProblems = data?.problems ?? summary?.mesh.problems ?? [];
	const meshProblem = currentSelection?.kind === "mesh" ? meshProblems.find(row => row.id === currentSelection.id) : undefined;
	const focus = useMemo<SceneFocus | undefined>(() => {
		if (cad && matchingModel) {
			const selected = cadProblemFocus(basePayload?.bundle, cad);
			return selected && { ...selected, request: currentSelection?.request };
		}
		if (meshProblem?.bounds && (meshPayload || matchingModel))
			return { id: meshProblem.id, bounds: meshProblem.bounds, surface: meshProblem.surface, marker: !meshProblem.surface, request: currentSelection?.request };
	}, [cad, matchingModel, basePayload?.bundle, meshProblem, meshPayload, currentSelection?.request]);
	const closeMesh = () => { ++intent.current; setMesh(undefined); };
	const reset = () => setSelection(undefined);
	const showCad = (problem?: CadProblem) => {
		closeMesh();
		if (!key) return;
		setSelection(problem && { key, epoch, kind: "cad", id: problem.id, request: ++focusedRequest.current });
		if (!matchingModel && summary?.preview) openModel?.(summary.preview);
	};
	const locateMesh = (problem: MeshWindowProblem) => {
		if (!key) return;
		setSelection({ key, epoch, kind: "mesh", id: problem.id, request: ++focusedRequest.current });
		if (!meshPayload && !matchingModel && summary?.preview) openModel?.(summary.preview);
	};
	const load = async (selection?: HistoricalMeshSelection) => {
		if (!summary || summary.mesh.status !== "local" || !key) return;
		const id = ++intent.current;
		setMesh(previous => ({ key, epoch, pending: true, data: previous?.key === key && previous.epoch === epoch ? previous.data : undefined })); reset();
		try {
			const result = await window.thermal.previewWorkflowMesh(summary.scope, key, selection);
			if (id === intent.current && current.current.key === key && current.current.epoch === epoch && result.identity === key) setMesh(previous => ({ key, epoch, data: result.topology || result.bundle ? result : previous?.data ? { ...result, topology: previous.data.topology, bundle: previous.data.bundle } : result, error: result.unavailable }));
		} catch (error) {
			if (id === intent.current && current.current.key === key && current.current.epoch === epoch)
				setMesh(previous => ({ key, epoch, data: previous?.key === key && previous.epoch === epoch ? previous.data : undefined, error: error instanceof Error ? error.message : String(error) }));
		}
	};
	return { opened, setOpened, matchingModel, payload: meshPayload ?? basePayload, meshPayload, currentMesh, meshProblems, currentSelection,
		focus, reset, load, showCad, locateMesh, canLocateMesh: !!meshPayload || matchingModel || !!summary?.preview,
		canLocateCad: matchingModel || !!summary?.preview };
}
