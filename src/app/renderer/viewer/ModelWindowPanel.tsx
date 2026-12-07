import type { ModelWindowSummary } from "../../shared/model-window.ts";
import type { useModelWindow } from "./useModelWindow.ts";

const checks = {
	passed: "Strict check passed",
	failed: "Strict check failed",
	incomplete: "Strict check incomplete",
	standard: "Standard check passed",
	"standard-failed": "Standard check failed",
};
const precisions = {
	faces: "Native mesh faces", "cell-bounds": "Bounds of selected cells", "point-bounds": "Bounds of selected points", bounds: "Native diagnostic bounds",
};

export function ModelWindowPanel({ summary, view, onRestore, embedded, onNavigate }: {
	summary: ModelWindowSummary;
	view: ReturnType<typeof useModelWindow>;
	onRestore(): void;
	embedded?: boolean;
	onNavigate?(): void;
}) {
	const { mesh } = summary;
	const data = view.currentMesh?.data;
	const cells = data?.cells ?? mesh.cells;
	return <section id="model-window-evidence" className={"model-window-evidence" + (embedded ? " embedded" : "")} aria-label="Inspection and mesh">
		<div className="model-window-actions">
			<button type="button" disabled={!view.canLocateCad} onClick={() => { onNavigate?.(); view.showCad(); }}>Show STEP</button>
			{mesh.status === "local" && <button type="button" onClick={() => { onNavigate?.(); void view.load(); }} disabled={view.currentMesh?.pending || !!data?.bundle}>
				{view.currentMesh?.pending ? "Reading saved mesh…" : "View actual mesh"}
			</button>}
			{view.currentSelection && <button type="button" onClick={onRestore}>Restore full view</button>}
		</div>
		<div role="status">
			{mesh.caseId && <span>{mesh.caseId} · </span>}
			{cells !== undefined && <span>{cells.toLocaleString("en")} cells · </span>}
			{mesh.check && <span>{checks[mesh.check]} · </span>}
			{mesh.target && <span>{mesh.target} · </span>}
			{mesh.message}
		</div>
		{view.currentMesh?.error && <p role="alert">{view.currentMesh.error}</p>}
		{data?.unavailable && <p role="status">{data.unavailable}</p>}
		{data?.regions?.map(region => <details key={region.name} className="model-window-region">
			<summary>{region.name} · {region.cells.toLocaleString("en")} cells{region.check ? ` · ${checks[region.check]}` : ""}</summary>
			<ul>{region.patches.map(patch => <li key={patch.name}>{patch.name} · {patch.faces.toLocaleString("en")} faces</li>)}</ul>
		</details>)}
		{!!summary.cad.length && <div className="model-window-findings">
			<h3>STEP inspection</h3>
			<ul>{summary.cad.map(problem => <li key={problem.id}>
				{(problem.bodyIndices?.length || problem.boundsMm) && view.canLocateCad
					? <button type="button" aria-pressed={view.currentSelection?.kind === "cad" && view.currentSelection.id === problem.id} onClick={() => { onNavigate?.(); view.showCad(problem); }}>{problem.message}</button>
					: <span>{problem.message}</span>}
				<small>{problem.detail}</small>
			</li>)}</ul>
		</div>}
		{!!view.meshProblems.length && <div className="model-window-findings">
			<h3>Mesh diagnostics</h3>
			<ul>{view.meshProblems.map(problem => <li key={problem.id}>
				{problem.bounds && view.canLocateMesh
					? <button type="button" aria-pressed={view.currentSelection?.kind === "mesh" && view.currentSelection.id === problem.id} onClick={() => { onNavigate?.(); view.locateMesh(problem); }}>{problem.message}</button>
					: <span>{problem.message}</span>}
				<small>{problem.precision ? `${precisions[problem.precision]} · ` : ""}{problem.detail}</small>
			</li>)}</ul>
		</div>}
		{view.currentSelection?.kind === "cad" && view.matchingModel && !view.focus &&
			<p role="status">The identified CAD entity has no rendered geometry in this preview.</p>}
	</section>;
}
