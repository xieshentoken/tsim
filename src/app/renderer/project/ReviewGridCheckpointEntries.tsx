import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";

export function ReviewGridCheckpointEntries({ checkpoints, disabled, onOpen }: {
	checkpoints: ReviewGridCheckpoint[]; disabled: boolean; onOpen(checkpoint: ReviewGridCheckpoint): void;
}) {
	return <ul className="file-list" aria-label="Review-grid checkpoints">
		{checkpoints.map(checkpoint => <li key={checkpoint.id}>
			<div className="project-item-summary"><div>
				<strong>{checkpoint.title}</strong>
				<div className="small">Review-grid validation checkpoint · iteration {checkpoint.iteration.toLocaleString()} · {checkpoint.cells.toLocaleString()} cells</div>
				<div className="small">{checkpoint.converged ? "Convergence reported · Engineering validation required" : "Unconverged · Provisional temperatures"} · {checkpoint.validationStatus}</div>
				<div className="muted small">Task {checkpoint.taskId} · {new Date(checkpoint.createdAt).toLocaleString()}</div>
			</div></div>
			<button disabled={disabled} onClick={() => onOpen(checkpoint)}>Open checkpoint</button>
		</li>)}
	</ul>;
}
