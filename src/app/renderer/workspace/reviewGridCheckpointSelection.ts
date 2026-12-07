import type { ThermalApi, ViewPayload } from "../../shared/api.ts";
import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";

export function checkpointMatchesScope(checkpoint: ReviewGridCheckpoint, scope: WorkflowScope): boolean {
	return checkpoint.project === scope.project && checkpoint.taskId === scope.taskId;
}

export function latestReviewGridCheckpoint(checkpoints: ReviewGridCheckpoint[], scope: WorkflowScope): ReviewGridCheckpoint | undefined {
	const groups = new Map<string, { checkpoint: ReviewGridCheckpoint; updatedAt: string }>();
	for (const checkpoint of checkpoints) {
		if (!checkpointMatchesScope(checkpoint, scope)) continue;
		const key = checkpoint.inputFingerprint ? JSON.stringify([checkpoint.meshSha256, checkpoint.inputFingerprint]) : checkpoint.id;
		const previous = groups.get(key);
		groups.set(key, { checkpoint: !previous || checkpointIsNewer(checkpoint, previous.checkpoint) ? checkpoint : previous.checkpoint,
			updatedAt: previous && previous.updatedAt > checkpoint.createdAt ? previous.updatedAt : checkpoint.createdAt });
	}
	let latest: { checkpoint: ReviewGridCheckpoint; updatedAt: string } | undefined;
	for (const group of groups.values()) if (!latest || group.updatedAt > latest.updatedAt) latest = group;
	return latest?.checkpoint;
}

function checkpointIsNewer(candidate: ReviewGridCheckpoint, previous: ReviewGridCheckpoint): boolean {
	const sameInputs = !!candidate.inputFingerprint && candidate.inputFingerprint === previous.inputFingerprint &&
		candidate.meshSha256 === previous.meshSha256 && checkpointMatchesScope(candidate, previous);
	return sameInputs && candidate.iteration !== previous.iteration ? candidate.iteration > previous.iteration : candidate.createdAt > previous.createdAt;
}

/** Selection validation is independent of the solver's accepted-run state. */
export function checkpointPayloadMatches(payload: ViewPayload, checkpoint: ReviewGridCheckpoint, scope: WorkflowScope): boolean {
	return checkpoint.project === scope.project && payload.workflowScope?.project === scope.project &&
		payload.workflowScope?.taskId === scope.taskId && payload.reviewGridCheckpoint?.id === checkpoint.id &&
		checkpointMatchesScope(payload.reviewGridCheckpoint, checkpoint) && !payload.bundle.preview;
}

export interface CheckpointObservation {
	intent(): number;
	open(checkpoint: ReviewGridCheckpoint, expectedIntent: number): Promise<void>;
	changed(): void;
	failed(error: unknown): void;
}

export function observeReviewGridCheckpoints(api: Pick<ThermalApi, "reviewGridCheckpointStatus" | "onAgentEvent">,
	scope: WorkflowScope, callbacks: () => CheckpointObservation): () => void {
	let alive = true;
	let receivedEvent = false;
	let newest: ReviewGridCheckpoint | undefined;
	const seen = new Set<string>();
	const show = (checkpoint: ReviewGridCheckpoint | undefined, expectedIntent: number) => {
		if (!alive || !checkpoint || !checkpointMatchesScope(checkpoint, scope) || seen.has(checkpoint.id) || newest && !checkpointIsNewer(checkpoint, newest)) return;
		seen.add(checkpoint.id);
		newest = checkpoint;
		callbacks().changed();
		void callbacks().open(checkpoint, expectedIntent).catch(error => { if (alive) callbacks().failed(error); });
	};
	const initialIntent = callbacks().intent();
	void api.reviewGridCheckpointStatus(scope).then(status => {
		if (!receivedEvent) show(latestReviewGridCheckpoint(status.checkpoints, scope), initialIntent);
	}).catch(error => { if (alive) callbacks().failed(error); });
	const unsubscribe = api.onAgentEvent(event => {
		if (event.kind === "reviewGridCheckpoint" && event.project === scope.project && event.taskId === scope.taskId && checkpointMatchesScope(event.checkpoint, scope)) {
			receivedEvent = true;
			show(event.checkpoint, callbacks().intent());
		}
	});
	return () => { alive = false; unsubscribe(); };
}
