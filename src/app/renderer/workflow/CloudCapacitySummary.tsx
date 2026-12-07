import type { CloudCapacityAssessment } from "../../shared/cloud-capacity.ts";

const verdictLabel = {
	"within-estimate": "Within estimate",
	exceeds: "Exceeds checked capacity",
	unknown: "Capacity undetermined",
};

export function CloudCapacitySummary({ assessment }: { assessment: CloudCapacityAssessment }) {
	return <section className="cloud-capacity" aria-label="Compute and viewing capacity">
		<h4>Compute and viewing capacity</h4>
		<dl>{assessment.stages.map(stage => <div key={stage.id} data-verdict={stage.verdict}>
			<dt>{stage.title}</dt>
			<dd><strong>{verdictLabel[stage.verdict]}</strong>{stage.details.map(detail => <p key={detail}>{detail}</p>)}</dd>
		</div>)}</dl>
	</section>;
}
