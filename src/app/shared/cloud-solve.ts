/** A manually transported package bound to the active task's accepted mesh. */
export interface CloudSolveExport {
	path: string;
	exportId: string;
	caseId: string;
}

export interface ReviewGridColabExport {
	inputFingerprint: string;
	specSha256: string;
	folder: string;
	archive: string;
	notebook: string;
	sha256: string;
	bytes: number;
	cells: number;
}

export const CLOUD_SOLVE_CHANNELS = {
	notebook: "thermal:saveCloudColabNotebook",
	reviewGrid: "thermal:exportReviewGridColab",
	export: "thermal:exportCloudSolve",
	import: "thermal:importCloudSolve",
} as const;

export const CLOUD_JOB_CHANNELS = {
	saveSetup: "thermal:saveCloudColabSetup",
	status: "thermal:cloudJobStatus",
	connect: "thermal:connectCloudJobTarget",
	listColab: "thermal:listColabRuntimes",
	connectListed: "thermal:connectListedColabRuntime",
	createColab: "thermal:createColabRuntime",
	reconcileColab: "thermal:reconcileColabRuntime",
	checkColab: "thermal:checkColabRuntime",
	installColabOpenFoam: "thermal:installColabOpenFoam",
	mpiRecommendation: "thermal:cloudMpiRecommendation",
	prepare: "thermal:prepareCloudJob",
	approve: "thermal:approveCloudJob",
	reconnect: "thermal:reconnectCloudJob",
	resume: "thermal:resumeCloudJob",
	cancel: "thermal:cancelCloudJob",
	retrieve: "thermal:retrieveCloudJob",
} as const;
