import { useEffect, useState } from "react";
import type { HistoricalMeshPayload, HistoricalMeshSelection } from "../../shared/model-window.ts";
import { Icon } from "../ui/Icon.tsx";

/** Selection reads the same sealed mesh; it never regenerates or accepts a mesh. */
export function WorkflowMeshControls({ preview, pending, onSelect }: {
	preview: Omit<HistoricalMeshPayload, "topology">;
	pending?: boolean;
	onSelect(selection?: HistoricalMeshSelection): void;
}) {
	const selection = preview.selection;
	const [region, setRegion] = useState(selection?.region ?? "");
	const [patch, setPatch] = useState(selection?.patch ?? "");
	useEffect(() => { setRegion(selection?.region ?? ""); setPatch(selection?.patch ?? ""); }, [preview.identity, selection?.region, selection?.patch]);
	const regionRow = preview.regions?.find(row => row.name === region);
	const faces = preview.regions?.reduce((sum, row) => sum + (row.coverage?.faces ?? row.patches.reduce((total, patch) => total + patch.faces, 0)), 0) ?? 0;
	const displayed = preview.regions?.reduce((sum, row) => sum + (row.coverage?.displayedFaces ?? row.patches.reduce((total, patch) => total + (patch.displayedFaces ?? patch.faces), 0)), 0) ?? 0;
	const label = selection?.patch ? `Native patch · ${selection.region} / ${selection.patch}` : selection ? `Native region boundaries · ${selection.region}` : "Exterior overview";
	return <div className="workflow-mesh-controls" role="group" aria-label="Actual mesh selection">
		<label>Region <select aria-label="Mesh region" title={region || "Mesh region"} value={region} disabled={pending} onChange={event => { setRegion(event.target.value); setPatch(""); }}>
			<option value="">Choose region</option>{preview.regions?.map(row => <option key={row.name} value={row.name}>{row.name}</option>)}
		</select></label>
		<label>Patch <select aria-label="Mesh patch" title={patch || "Mesh patch"} value={patch} disabled={pending || !regionRow} onChange={event => setPatch(event.target.value)}>
			<option value="">All region boundaries</option>{regionRow?.patches.map(row => <option key={row.name} value={row.name}>{row.name} · {row.faces.toLocaleString("en")} faces</option>)}
		</select></label>
		<div className="viewer-control-group">
			<button type="button" aria-label="View mesh selection" title="View mesh selection" disabled={pending || !region} onClick={() => onSelect({ region, ...(patch ? { patch } : {}) })}><Icon name="eye" size={16} /></button>
			<button type="button" aria-label="View exterior overview" title="View exterior overview" disabled={pending} onClick={() => onSelect()}><Icon name="cube" size={16} /></button>
		</div>
		<span className="model-window-mode" role="status">{label}{faces > 0 ? ` · ${displayed.toLocaleString("en")} / ${faces.toLocaleString("en")} all native boundary faces` : ""}</span>
		{preview.unavailable && <span className="mesh-preview-status" role="status">{preview.unavailable}</span>}
	</div>;
}
