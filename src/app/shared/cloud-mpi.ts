export const CLOUD_MPI_TRIAL_MAX_ITERATIONS = 100;
export const CLOUD_MPI_TRIAL_MAX_MINUTES = 10;
export const CLOUD_MPI_TRIAL_RECEIPT = "mpi-trial-receipt.json";
export const CLOUD_MPI_TRIAL_MAX_BYTES = 64 * 1024;

export interface CloudMpiCapacity {
	destinationIdentity: string;
	cores: number;
	cpuQuotaCores: number;
	memoryAvailableGiB: number;
	diskFreeBytes: number;
}

export interface CloudMpiMesh {
	meshSha256: string;
	inputsSha256: string;
	cells: number;
	regions?: Array<{ name: string; cells: number }>;
}

export interface CloudMpiRecommendation {
	targetId: string;
	attemptId: string;
	setupFingerprint: string;
	mesh: CloudMpiMesh;
	capacity: CloudMpiCapacity;
	/** Highest ranks meeting the available memory, CPU and non-empty region limits. */
	maxRanks: number;
	recommendedRanks?: number;
	memoryEstimateGiB?: number;
	reasons: string[];
}

export interface CloudMpiTrialPlan {
	taskId: string;
	attemptId: string;
	setupFingerprint: string;
	meshSha256: string;
	inputsSha256: string;
	cells: number;
	ranks: number[];
	iterations: number;
}

export interface CloudMpiTrialGroup {
	ranks: number;
	iterations: number;
	elapsedMs: number;
	decompositionMs: number;
	msPerIteration: number;
	peakSampledSolverTreeRssBytes: number | null;
	rssSamples: number;
	workCaseAllocatedBytes: number | null;
	solverLogSha256: string;
}

export interface CloudMpiTrialReceipt {
	format: "thermal-cloud-mpi-trial-v1";
	openfoam: "OpenCFD-v2512";
	jobId: string;
	exportId: string;
	inputFingerprint: string;
	trial: CloudMpiTrialPlan;
	capacity: CloudMpiCapacity;
	wallSeconds: number;
	memoryGiB: number;
	groups: CloudMpiTrialGroup[];
}
