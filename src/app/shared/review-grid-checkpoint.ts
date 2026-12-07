import type { WorkflowScope } from "./simulation-workflow.ts";

export interface ReviewGridCheckpoint extends WorkflowScope {
	id: string;
	title: string;
	meshSha256: string;
	inputFingerprint?: string;
	cells: number;
	iteration: number;
	createdAt: string;
	converged: boolean;
	validationStatus: string;
	path: string;
}

export interface ReviewGridCheckpointStatus {
	destination: string;
	defaultDestination: string;
	usingProjectDefault: boolean;
	checkpoints: ReviewGridCheckpoint[];
	importing?: boolean;
	importedCheckpoint?: ReviewGridCheckpoint;
	error?: string;
}

export const CHECKPOINT_CHANNELS = {
	status: "review-checkpoint:status",
	destination: "review-checkpoint:destination",
	import: "review-checkpoint:import",
	open: "review-checkpoint:open",
	continuous: "review-checkpoint:continuous",
} as const;
