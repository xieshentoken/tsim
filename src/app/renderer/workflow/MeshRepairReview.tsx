import { useState } from "react";
import type { CasePreparationReceipt } from "../../shared/case-preparation.ts";
import type { WorkflowAction } from "../../shared/simulation-workflow.ts";
import type { ViewBounds } from "../../shared/model-window.ts";

export function MeshRepairReview({ preparation, revision, specHash, disabled, onAction, onLocate }: {
	preparation: CasePreparationReceipt; revision: number; specHash: string; disabled: boolean;
	onAction(action: WorkflowAction): void; onLocate?(id: string, bounds: ViewBounds): void;
}) {
	const [scale, setScale] = useState(1);
	const proposal = preparation.meshRepair;
	const comparison = preparation.meshComparison;
	const appliedScale = comparison?.appliedSizingScale ?? scale;
	const shownScale = preparation.stage === "mesh_repair_review" ? scale : appliedScale;
	return <section className="workflow-review" aria-label="Mesh adjustment and comparison">
		{proposal?.preview && <>
			<h3>Mesh adjustment preview</h3>
			<p>The original mesh and setup are retained. Resource budgets are rechecked before generation; actual cell counts and quality are established by the new mesh checks.</p>
			<ul>{proposal.preview.targets.map((target, index) => <li key={`${target.region}/${target.setName}/${index}`}>
				{target.boundsMm && onLocate ? <button onClick={() => { const b = target.boundsMm!; onLocate(`${proposal.id}/${index}`, [b.min[0], b.max[0], b.min[1], b.max[1], b.min[2], b.max[2]]); }}>Locate {target.region} · {target.setName ?? target.cadName ?? target.kind ?? "Region"}</button> : <strong>{target.region} · {target.setName ?? target.cadName ?? target.kind}</strong>}
				<p>{target.count} diagnosed items{target.boundsMm ? " · Native diagnostic bounds" : " · No bounds available to locate"}</p>
			</li>)}</ul>
			{proposal.sizing && <label>Local target size scale <input aria-label="Local mesh sizing scale" type="number" min="0.5" max="2" step="0.1" disabled={disabled || preparation.stage !== "mesh_repair_review"} value={shownScale} onChange={event => setScale(Number(event.target.value))} /></label>}
			<ul>{proposal.preview.parameters.map(parameter => <li key={parameter.path}>{parameter.path}: {parameter.from ?? "Not set"} → {typeof parameter.to === "number" && proposal.sizing ? Number((parameter.to * shownScale).toPrecision(6)) : parameter.to} {parameter.unit}</li>)}</ul>
		</>}
		{preparation.stage === "mesh_repair_review" && proposal && <button disabled={disabled || !Number.isFinite(scale) || scale < 0.5 || scale > 2} onClick={() => onAction({ kind: "case-preparation-approve-mesh", id: proposal.id, revision, specHash, ...(proposal.sizing ? { sizingScale: scale } : {}) })}>Approve adjustment and remesh once</button>}
		{comparison && <>
			<h3>Remesh quality comparison</h3><p role="status">{comparison.outcome === "pending" ? "New mesh checks are incomplete" : comparison.outcome === "passed" ? "New mesh passed strict checks; mesh acceptance is still required" : "New mesh checks failed"}</p>
			<table><thead><tr><th>Check</th><th>Original mesh</th><th>New mesh</th></tr></thead><tbody>
				<tr><th>Cell count</th><td>{comparison.before?.cells.toLocaleString() ?? "Not measured"}</td><td>{comparison.after?.cells.toLocaleString() ?? "Not measured"}</td></tr>
				<tr><th>Strict checks</th>{[comparison.before, comparison.after].map((mesh, index) => <td key={index}>{!mesh?.quality ? "Incomplete" : mesh.quality.passed ? "Passed" : "Failed"}</td>)}</tr>
				{[...new Set([...(comparison.before?.quality?.regions ?? []), ...(comparison.after?.quality?.regions ?? [])].map(row => row.name))].map(name => <tr key={name}><th>{name}</th>{[comparison.before, comparison.after].map((mesh, index) => { const region = mesh?.quality?.regions.find(row => row.name === name); return <td key={index}>{region?.status ?? "Not checked"}{region?.failedChecks !== undefined && ` · ${region.failedChecks} failed checks`}{region?.metrics && <small>{Object.entries(region.metrics).map(([key, value]) => `${key}: ${value}`).join(" · ")}</small>}</td>; })}</tr>)}
				<tr><th>Conformal interfaces</th>{[comparison.before, comparison.after].map((mesh, index) => <td key={index}>{mesh?.conformalInterfaces?.map(link => `${link.regions.join("↔")}: ${link.faces} faces`).join("; ") ?? "Not measured"}</td>)}</tr>
			</tbody></table>
		</>}
	</section>;
}
