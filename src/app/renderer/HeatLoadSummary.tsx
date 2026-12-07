import type { Boundary, SimulationSpec } from "../../spec/schema.ts";

function targetText(where: Boundary["where"]): string {
	switch (where.kind) {
		case "bodyFace": return `${where.body} · ${where.side}${where.description ? ` (${where.description})` : ""}`;
		case "bodyExterior": return `${where.body} · exterior`;
		case "domainFace": return `Domain · ${where.face}`;
		case "faceGroup": return `Face group · ${where.id}`;
		case "cadPatch": return `Measured bottom rectangle · ${where.evidenceId}`;
		case "port": return `Port · ${where.id}`;
	}
}

/** Keep total powers and heat-flux densities visibly distinct at the confirmation boundary. */
export function HeatLoadSummary({ spec }: { spec: SimulationSpec }) {
	const surfaceLoads = spec.boundaries.filter(b => b.condition.kind === "heatFlux" || b.condition.kind === "surfacePower");
	return <section aria-label="Heat loads">
		<h3>Heat loads</h3>
		{spec.heatSources.length + surfaceLoads.length === 0 ? <p className="review-list">No body power, surface power or heat-flux boundary is specified.</p> : <ul className="review-list">
			{spec.heatSources.map(source => <li key={`body-${source.id}`}><strong>{source.id}: {source.powerW} W total body heat</strong><br />Target: {source.body}. Generated throughout the body volume.</li>)}
			{surfaceLoads.map(boundary => <li key={`boundary-${boundary.id}`}>
				{boundary.condition.kind === "heatFlux" ? <><strong>{boundary.id}: {boundary.condition.wPerM2} W/m² heat flux</strong><br />Target: {targetText(boundary.where)}. Total power depends on the selected surface area.</> : boundary.condition.kind === "surfacePower" ? <><strong>{boundary.id}: Q = {boundary.condition.powerW} W total surface power</strong><br />Target: {targetText(boundary.where)}.<br /><span className="muted">{spec.geometry.kind === "cad" ? "CAD surface area pending mesh verification. Flux q = Q / A uses the resolved selected surface, never its bounding box." : "Flux q = Q / A uses the selected surface area, verified when the surface is resolved."}</span></> : null}
			</li>)}
		</ul>}
	</section>;
}
