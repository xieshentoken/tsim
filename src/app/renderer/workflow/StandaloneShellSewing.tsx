import { useState } from "react";
import type { OcctPreprocessingAction, OcctPreprocessingView } from "../../shared/occt-preprocessing.ts";
import type { WorkflowPreviewModel, WorkflowScope } from "../../shared/simulation-workflow.ts";
import { CadExportControls } from "./CadExportControls.tsx";

export function StandaloneShellSewing({ scope, view, disabled, onAction, onPreview }: {
	scope: WorkflowScope; view: OcctPreprocessingView; disabled: boolean; onAction(action: OcctPreprocessingAction): void;
	onPreview(model: WorkflowPreviewModel): void;
}) {
	const shell = view.shell;
	const [approved, setApproved] = useState<string>();
	if (!view.shellSewingAvailable) return null;
	const candidate = view.sewnShell;
	return <details className="simulation-workflow">
		<summary>Sew standalone STEP shell</summary>
		<div className="workflow-content">
			<p>Inspect an unplaced STEP containing one planar shell. Exact sewing creates a separate solid model for material and boundary setup.</p>
			<button type="button" disabled={disabled} onClick={() => onAction({ kind: "cad-occt-inspect-shell", identity: view.identity })}>Inspect standalone shell</button>
			{shell && <>
				<p>{shell.name} · {shell.faceCount} faces · {shell.edgeCount} edges · {shell.pairs.length} coincident free-edge pairs</p>
				<details><summary>Coincident native edge pairs</summary>
					<ul>{shell.pairs.map(([first, second]) => <li key={first}>Edge {first} / edge {second}</li>)}</ul>
				</details>
				{!!shell.pairs.length && <label className="cad-review-check">
					<input type="checkbox" checked={approved === shell.carrierId} disabled={disabled}
						onChange={event => setApproved(event.target.checked ? shell.carrierId : undefined)} />
					<span>I approve sewing the listed coincident edges in this shell.</span>
				</label>}
				<button type="button" disabled={disabled || approved !== shell.carrierId || !shell.pairs.length}
					onClick={() => onAction({ kind: "cad-occt-sew-shell", identity: view.identity, carrierId: shell.carrierId,
						approvedFreeEdgePairs: shell.pairs })}>Create solid STEP candidate</button>
			</>}
			{candidate && <div className="workflow-receipt">
				<p role="status">Exact STEP readback passed · {candidate.faces} faces · {candidate.edges} edges · {candidate.volumeMm3} mm³</p>
				<button type="button" onClick={() => onPreview(candidate.model)}>Preview sewn solid</button>
				<CadExportControls key={candidate.model.id} scope={scope} disabled={disabled}
					description="Save a copy of the verified sewn solid."
					choices={[{ label: "Sewn solid STEP…", request: { kind: "sewn-shell", identity: view.identity, modelId: candidate.model.id, format: "step" } }]} />
			</div>}
		</div>
	</details>;
}
