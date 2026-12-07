/** Explicit evidence and acceptance contracts for independent three-dimensional candidate checks. */
import type { SimulationSpec } from "../../spec/schema.ts";
import type { MeshReport, MetricValue, RunStatus, VerificationCheck } from "../types.ts";
import type { InitializationReceipt } from "../acceleration/contracts.ts";

export interface TopologyAcceptance {
	/** Required reduction in the maximum temperature of the same heated surfaces. */
	minimumImprovementK: number;
	/** Combined discretisation/model-comparison uncertainty supplied by a refinement study. */
	comparisonUncertaintyK: number | null;
	maxPressureDropPa: number;
	maxMassImbalancePercent: number;
	maxEnergyImbalancePercent: number;
	maxResidual: number;
	/** Warnings are retained and stop engineering acceptance unless named explicitly here. */
	allowedWarnings: string[];
}
export interface TopologyValidationRequest {
	topologyRunId: string;
	taskId: string;
	candidateIds?: string[];
	acceptance?: Partial<TopologyAcceptance>;
	/** Reserved caller context. Version 1 requires a saved source Case and never substitutes this for frozen physics. */
	sourceSpec?: SimulationSpec;
}
export interface TopologyValidationCase {
	kind: "baseline" | "candidate";
	id: string;
	stepFile: string;
	stepSha256: string;
	spec: SimulationSpec;
	specSha256: string;
	protection: { passed: true; evidenceFile: string; sha256: string };
}
export interface PreparedTopologyValidation {
	/** Absent only on earlier receipts using the ordinary solver dictionaries. */
	numericalProfile?: import("../steady-cht-profile.ts").SteadyChtNumericalProfile;
	schemaVersion: 1;
	id: string;
	projectRoot: string;
	taskId: string;
	topologyRunId: string;
	sourceBindingSha256: string;
	sourceStepSha256: string;
	createdAt: string;
	acceptance: TopologyAcceptance;
	cases: TopologyValidationCase[];
	digest: string;
	notes: string[];
}
export interface TopologyValidationResult {
	id: string;
	kind: "baseline" | "candidate";
	stepSha256: string;
	specSha256: string;
	state: "queued" | "preparing" | "meshing" | "running" | "verified" | "rejected" | "failed" | "cancelled";
	caseDir?: string;
	runId?: string;
	meshHash?: string;
	inputsHash?: string;
	monitorHash?: string;
	initialization?: InitializationReceipt;
	mesh?: MeshReport;
	run?: RunStatus;
	checks?: VerificationCheck[];
	metrics?: MetricValue[];
	values?: { maxSurfaceC: number; avgSurfaceC?: number; pressureDropPa: number; massImbalancePercent: number; energyImbalancePercent: number };
	verificationPassed?: boolean;
	verdict?: "improved" | "not_improved" | "inconclusive" | "constraints_failed";
	temperatureReductionK?: number;
	problems: string[];
	timingsSeconds: Record<string, number>;
}
export interface TopologyValidationRecord {
	schemaVersion: 1;
	id: string;
	taskId: string;
	topologyRunId: string;
	preparedDigest: string;
	createdAt: string;
	updatedAt: string;
	status: "prepared" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
	progress: string;
	results: TopologyValidationResult[];
	bestCandidateId?: string;
	problems: string[];
}
export interface TopologyCalibrationReference {
	schemaVersion: 1;
	sourceStepSha256: string;
	/** Calibration is specific to the exact saved load, flow, materials and source geometry. */
	sourceBindingSha256: string;
	validationId: string;
	runId: string;
	inputsSha256: string;
	specSha256: string;
	maxSurfaceC: number;
	pressureDropPa: number;
}
