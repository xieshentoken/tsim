import type { ResourceAssessment } from "../../engine/types.ts";
import "./styles/resource-scope.css";

const STAGES = { cad: "CAD preparation", meshing: "Mesh generation", solver: "Solver", postprocessing: "Result processing" };

/** Present the engine's evidence without inferring costs for unmeasured stages. */
export function ResourceScope({ assessment, noFit }: { assessment?: ResourceAssessment; noFit: boolean }) {
	return <section className="resource-scope" aria-label="Resource estimate scope">
		<h3>What these estimates cover</h3>
		<p>Solver estimates only. A fitting solver estimate does not establish that the complete workflow will fit in memory or finish within this time.</p>
		{assessment ? <>
			<dl className="resource-stages">
				{assessment.stages.map(stage => <div key={stage.stage} data-state={stage.state}>
					<dt>{STAGES[stage.stage]}</dt>
					<dd>{stage.state === "estimated" ? "Estimated · heuristic" : stage.state === "not-applicable" ? "Not required" : "Memory and time unknown"}</dd>
				</div>)}
			</dl>
			<p className="muted">Budget: {assessment.budget.totalGB} GB physical memory − {assessment.budget.reserve} GB reserve{assessment.budget.localModelMemoryKnown ? ` − ${Number(assessment.budget.llmGB.toFixed(2))} GB observed local models` : "; local-model occupancy is unknown"}. This is an allocation estimate, not a live free-memory reading.</p>
			{assessment.findings.filter(f => f.level === "warning").map(f => <p className="resource-warning" key={f.code}>{f.message}</p>)}
			<details><summary>Estimate basis and limitations</summary>
				<ul>{assessment.stages.flatMap(stage => stage.assumptions.map((text, i) => <li key={`${stage.stage}-${i}`}><strong>{STAGES[stage.stage]}:</strong> {text}</li>))}</ul>
				<p className="muted">Local-model observation: {assessment.budget.localModelSource}.</p>
			</details>
			{noFit && assessment.recommendations.length > 0 && <details className="resource-recommendations" open>
				<summary>Ways to revise the setup</summary>
				<ul>{assessment.recommendations.map(item => <li key={item.id}><strong>{item.title}</strong><p>{item.detail}</p><p className="muted">{item.assumptions.join(" ")}</p></li>)}</ul>
			</details>}
		</> : <p className="muted">CAD preparation, mesh generation and result processing have no separate estimate in this report. Review the geometry, resolution and available memory before proceeding.</p>}
	</section>;
}
