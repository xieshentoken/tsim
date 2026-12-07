import type { CloudMpiRecommendation, CloudMpiTrialReceipt } from "./cloud-mpi.ts";
import type { CloudMeshRequest } from "./cloud-mesh.ts";

export const CLOUD_JOB_MIN_MEMORY_GIB = 0.25;

/** A configured destination as displayed in the desktop, without connection credentials. */
export interface CloudJobTarget {
	id: string;
	label: string;
	maxCores: number;
	maxMemoryGiB: number;
	maxWallMinutes: number;
	price?: { currency: string; ratePerHour: number };
}

export interface CloudResourcesRequest {
	targetId: string;
	cores: number;
	memoryGiB: number;
	wallMinutes: number;
}

export interface CloudSolveRequest extends CloudResourcesRequest {
	kind?: "solve";
	attemptId: string;
}

export interface CloudResidentSolveRequest extends CloudResourcesRequest {
	kind: "resident-solve";
	meshJobId: string;
}

export interface CloudMpiTrialRequest extends CloudResourcesRequest {
	kind: "mpi-trial";
	attemptId: string;
	ranks: number[];
	iterations: number;
}

export type CloudJobRequest = CloudSolveRequest | CloudMeshRequest | CloudResidentSolveRequest | CloudMpiTrialRequest;

export interface CloudResidentMesh {
	jobId: string;
	targetId: string;
	targetLabel: string;
	cells: number;
	receiptSha256: string;
	specHash: string;
	revision: number;
	regions: Array<{ name: string; cells: number }>;
	meshFiles: number;
}

/** Account-wide observation from the official CLI at the time of this preview. */
export interface CloudJobAccountUsage {
	computeUnitsPerHour: number;
	activeAssignments: number;
	observedAt: string;
}

export interface CloudJobOffer {
	target: CloudJobTarget;
	cells: number;
	inputBytes: number;
	estimatedMemoryGiB: number;
	estimatedCost?: { currency: string; amount: number };
	accountUsage?: CloudJobAccountUsage;
	mpi?: CloudMpiRecommendation;
}

export interface CloudJobApproval {
	jobId: string;
	approvalDigest: string;
}

export interface CloudJobTransfer {
	bytes: number;
	totalBytes: number;
}

export const CLOUD_JOB_PREVIEW_MAX_POINTS = 4096;
export const CLOUD_JOB_PREVIEW_MAX_BYTES = 1024 * 1024;

export interface CloudJobTemperaturePoint {
	region: string;
	x: number;
	y: number;
	z: number;
	temperatureK: number;
}

/** Bounds and arithmetic mean over all internal cells, with a sampled cloud of cell centres in metres. */
export interface CloudJobResultPreview {
	finalTime: string;
	cells: number;
	fullResultBytes: number;
	temperatureK: { min: number; max: number; mean: number };
	samples: CloudJobTemperaturePoint[];
}

export type CloudJobRemoteStatus = "queued" | "running" | "succeeded" | "cancelled" | "failed" | "timed-out";
export type CloudJobStatus = CloudJobRemoteStatus | "preparing" | "awaiting-approval" | "uploading"
	| "submission-unknown" | "cancelling" | "downloading" | "imported";

export interface CloudJobView {
	id: string;
	status: CloudJobStatus;
	request: CloudJobRequest;
	offer?: CloudJobOffer;
	approvalDigest?: string;
	remoteJobId?: string;
	progress?: CloudJobTransfer;
	elapsedSeconds?: number;
	runId?: string;
	meshAttemptId?: string;
	residentMesh?: CloudResidentMesh;
	blocksLocalStart?: boolean;
	canResumeSubmission?: boolean;
	disconnected?: boolean;
	resultPreview?: CloudJobResultPreview;
	previewStatus?: "loading" | "ready" | "unavailable";
	previewMessage?: string;
	mpiTrialReceipt?: CloudMpiTrialReceipt;
	updatedAt: string;
	message: string;
}
