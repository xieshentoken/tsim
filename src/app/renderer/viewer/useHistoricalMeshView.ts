import { useEffect, useMemo, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { HistoricalMeshSelection, HistoricalMeshWindow } from "../../shared/model-window.ts";
import type { HistoricalMeshPreview } from "../workspace/historicalMeshPreview.ts";

const emptyHidden: ReadonlySet<string> = new Set();
const emptyTopology: NonNullable<HistoricalMeshWindow["mesh"]["topology"]> = [];

interface MeshInteraction {
	requestId: number;
	hidden: ReadonlySet<string>;
	selected?: HistoricalMeshSelection;
	isolated: boolean;
}

interface PatchResponse {
	selection: HistoricalMeshSelection;
	requestId: number;
	identity: string;
	topology?: HistoricalMeshWindow["mesh"]["topology"];
	message?: string;
}

export function useHistoricalMeshView(preview?: HistoricalMeshPreview) {
	const data = preview?.phase === "ready" ? preview.data : undefined;
	const [interaction, setInteraction] = useState<MeshInteraction>();
	const [patchResponse, setPatchResponse] = useState<PatchResponse>();
	const active = interaction?.requestId === preview?.requestId ? interaction : undefined;
	const hidden = active?.hidden ?? emptyHidden;
	const selected = active?.selected;
	const requestId = preview?.requestId;
	const patchOnly = !!data && !data.mesh.topology && !!data.mesh.unavailable;
	const currentResponse = selected && patchResponse?.selection === selected && patchResponse.requestId === requestId &&
		patchResponse.identity === data?.mesh.identity ? patchResponse : undefined;
	const topology = data?.mesh.topology ?? currentResponse?.topology ?? emptyTopology;
	useEffect(() => {
		setPatchResponse(undefined);
		if (!patchOnly || !data || !selected || requestId === undefined) return;
		let current = true;
		const identity = data.mesh.identity;
		const response = { selection: selected, requestId, identity };
		window.thermal.previewHistoricalWorkflowMesh(data.scope, data.runId, selected).then(result => {
			if (!current) return;
			if (result.runId !== data.runId || result.scope.project !== data.scope.project || result.scope.taskId !== data.scope.taskId ||
				result.mesh.identity !== identity || result.mesh.selection?.region !== selected.region || result.mesh.selection?.patch !== selected.patch)
				throw new Error("The returned patch does not match the current selection or saved mesh receipt.");
			if (!result.mesh.topology && !result.mesh.unavailable) throw new Error("No displayable patch was returned.");
			setPatchResponse({ ...response, topology: result.mesh.topology, message: result.mesh.unavailable });
		}).catch(error => {
			if (!current) return;
			const message = (error instanceof Error ? error.message : String(error))
				.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:previewHistoricalWorkflowMesh['"]?:\s*(?:Error:\s*)?/, "");
			setPatchResponse({ ...response, message });
		});
		return () => { current = false; };
	}, [patchOnly, data, selected, requestId]);

	const payload = useMemo<ViewPayload | undefined>(() => {
		if (!data || !topology.length) return;
		return {
			request: { runId: data.runId, field: "T", display: "surface", markHotspot: false },
			bundle: { time: "", twoD: false, patches: [], rangeC: [0, 1], preview: "mesh" },
			regionKinds: Object.fromEntries(topology.map(region => [region.region, region.regionKind])),
		};
	}, [data, topology]);
	const isolated = patchOnly || !!active?.isolated;
	const visibleRegions = useMemo(() => topology.filter(region => !hidden.has(region.region) &&
		(!isolated || selected?.region === region.region)).map(region => region.region), [topology, hidden, isolated, selected]);
	const update = (change: (current: MeshInteraction) => MeshInteraction) => {
		if (preview?.phase !== "ready") return;
		const { requestId } = preview;
		setInteraction(current => change(current?.requestId === requestId ? current : { requestId, hidden: emptyHidden, isolated: false }));
	};
	const toggle = (region: string) => {
		update(current => {
			const next = new Set(current.hidden);
			if (!next.delete(region)) next.add(region);
			return { ...current, hidden: next, isolated: false };
		});
	};
	const select = (region: string, patch: string) => {
		if (!data?.mesh.regions?.find(source => source.name === region)?.patches.some(source => source.name === patch && source.faces > 0)) return;
		update(current => {
			if (current.hidden.has(region)) return current;
			const clear = current.selected?.region === region && current.selected.patch === patch;
			return { ...current, selected: clear ? undefined : { region, patch }, isolated: false };
		});
	};
	const toggleIsolation = () => update(current => current.selected && !current.hidden.has(current.selected.region)
		? { ...current, isolated: !current.isolated }
		: current);
	const displayedPatchFaces = selected && !hidden.has(selected.region)
		? topology.find(region => region.region === selected.region)?.patches.find(patch => patch.name === selected.patch)?.faces ?? 0
		: 0;
	return { data, hidden, payload, toggle, selected, select, topology: topology.length ? topology : undefined, visibleRegions,
		isolated, toggleIsolation, patchOnly, displayedPatchFaces,
		patchPending: !!(patchOnly && selected && !currentResponse), patchError: currentResponse?.message };
}
