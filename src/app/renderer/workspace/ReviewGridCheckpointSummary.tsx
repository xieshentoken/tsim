import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";

export function ReviewGridCheckpointSummary({ checkpoint }: { checkpoint: ReviewGridCheckpoint }) {
	return <div className="verification-alert" role="status">
		<div><strong>Review-grid thermal checkpoint · iteration {checkpoint.iteration.toLocaleString()}</strong>
			<p>{checkpoint.converged ? "Convergence reported; engineering validation is still required." : "Unconverged validation result. Temperatures are provisional."}</p>
			<p>{checkpoint.cells.toLocaleString()} cells · Validation: {checkpoint.validationStatus}</p>
			<p>Saved checkpoint fields are displayed. This checkpoint does not accept the mesh or approve a production result.</p>
		</div>
	</div>;
}
