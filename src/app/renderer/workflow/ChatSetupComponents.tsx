import type { ChatSetupReview } from "../../shared/simulation-workflow.ts";

export function ChatSetupComponents({ review, disabled, onInspect }: {
	review: ChatSetupReview;
	disabled: boolean;
	onInspect(): void;
}) {
	const assigned = review.components.filter(row => row.role !== "ignore" && row.material?.kind === row.role && row.role !== undefined).length;
	const ignored = review.components.filter(row => row.role === "ignore").length;
	return <section className="engineer-setup" aria-label="Components and materials">
		<h3>Components and materials</h3>
		<p>Simulation setup from the current conversation. Review changes here.</p>
		<button disabled={disabled} onClick={onInspect}>Recheck STEP geometry</button>
		{review.inspected
			? <p role="status">{review.components.length} STEP bodies · {assigned} assigned · {review.components.length - assigned - ignored} unassigned · {ignored} excluded</p>
			: <p>Showing the part mapping in the draft. An actual STEP inspection is required to verify the complete body list.</p>}
		<details open={review.components.length <= 12}>
			<summary>Part material assignments</summary>
			<div className="engineer-component-list">{review.components.map(({ cadName, role, materialId, material }, i) =>
				<div className="engineer-component" key={`${cadName}:${i}`}>
					<strong>{cadName}</strong>
					<span>{role === "ignore" ? "Excluded" : material && material.kind === role ? material.name : materialId ? `${materialId} · Material details missing` : "Unassigned"}</span>
					{role === "solid" && material?.kind === "solid" && <small>
						{material.conductivity.kind === "isotropic" ? `k ${material.conductivity.wPerMK} W/(m·K)` : material.conductivity.kind}
						{ ` · ρ ${material.densityKgPerM3} kg/m³ · cp ${material.specificHeatJPerKgK} J/(kg·K)`}
						{material.emissivity !== undefined && ` · ε ${material.emissivity}`}
					</small>}
				</div>)}</div>
		</details>
	</section>;
}
