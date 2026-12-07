import type { MeshReport, MetricValue, ResourceEstimate, RunStatus, VerificationCheck } from "../../engine/types.ts";
import type { MeshFailureEvidence } from "../../engine/mesh-failure.ts";
import type { SolverPrecheckResult } from "../../engine/solver-precheck.ts";

export type SimulationExecutionStage = "preparing" | "mesh_ready" | "starting" | "running" | "verified" | "failed" | "uncertain";

export interface SimulationExecutionReceipt {
	attemptId: string;
	fingerprint: string;
	stage: SimulationExecutionStage;
	message: string;
	updatedAt: string;
	mesh?: MeshReport;
	meshFailure?: MeshFailureEvidence;
	precheck?: SolverPrecheckResult;
	estimate?: ResourceEstimate;
	run?: RunStatus;
	verification?: VerificationCheck[];
	metrics?: MetricValue[];
}
