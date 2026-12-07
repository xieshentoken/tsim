import { useState } from "react";
import type { GuidedRepairView } from "../../shared/guided-repair.ts";
import type { WorkflowAction } from "../../shared/simulation-workflow.ts";
export function GuidedRepairReview({ view, disabled, onAction, onPreview }: {
	view: GuidedRepairView; disabled: boolean; onAction(action: WorkflowAction): void; onPreview(pairId: string): void;
}) {
	const [retain, setRetain] = useState<Record<string, number>>({});
	const [reviewed, setReviewed] = useState<Record<string, boolean>>({});
	return <section className="workflow-review" aria-label="Geometry repair decisions">
		<h3>Geometry repair review</h3><p role="status">{view.message}</p>
		{view.diagnosticDetail && <details><summary>Native diagnostic details</summary><pre>{view.diagnosticDetail}</pre></details>}
		{view.status === "decision" && view.pairs.map(pair => <div key={pair.id}>
			<p><strong>{pair.a.cadName}</strong> (body {pair.a.index + 1}) and <strong>{pair.b.cadName}</strong> (body {pair.b.index + 1}) overlap by {pair.volumeMm3.toPrecision(6)} mm³.</p>
			<button disabled={disabled} onClick={() => onPreview(pair.id)}>Preview affected parts</button>
			<ul>{pair.materials.map((row, index) => <li key={index}>{row.name} · {row.material} · {row.role}</li>)}</ul>
			<p>Trimming assigns the overlap volume to the retained body and changes the other body's local boundaries and contacts. Review thermal boundaries {pair.impact.boundaries.join(", ") || "None recorded"}; heat sources {pair.impact.heatSources.join(", ") || "None recorded"}; contacts {pair.impact.interfaces.map(row => row.join(" ↔ ")).join(", ") || "None recorded (the candidate still requires new interface validation)"}.</p>
			<fieldset disabled={disabled}><legend>Which body retains the overlap volume?</legend>
				{[pair.a, pair.b].map(body => <label key={body.index}><input type="radio" name={`retain-${pair.id}`} checked={retain[pair.id] === body.index} onChange={() => { setRetain({ ...retain, [pair.id]: body.index }); setReviewed({ ...reviewed, [pair.id]: false }); }} />Retain {body.cadName}; trim the other body</label>)}
				<label><input type="checkbox" checked={!!reviewed[pair.id]} onChange={event => setReviewed({ ...reviewed, [pair.id]: event.target.checked })} />I have reviewed material ownership, contacts, and heated-surface impacts. Generate a candidate only; adoption requires separate approval.</label>
				<button disabled={retain[pair.id] === undefined || !reviewed[pair.id]} onClick={() => onAction({ kind: "guided-repair-trim", identity: view.identity, pairId: pair.id, retainBodyIndex: retain[pair.id], reviewedImpact: true })}>Confirm impacts and generate candidate</button>
			</fieldset>
		</div>)}
	</section>;
}
