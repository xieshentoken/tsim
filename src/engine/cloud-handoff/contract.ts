import type { ResidentSource } from "./resident-contract.ts";
import type { CloudResourceUsage } from "./resource-usage.ts";
import type { ExportDigest } from "../export/snapshot.ts";

/** Identity comes from the current task's accepted mesh receipt, never from remote paths. */
export interface CloudIdentity {
	project: string;
	task: string;
	attempt: string;
	fingerprint: string;
	specHash: string;
	inputsHash: string;
	caseHash: string;
	meshHash: string;
}
export interface CloudStopPolicy {
	kind: "thermal-steady-strict-v1";
	windowIterations: number;
	temperatureChangeK: number;
	maxResidual: number;
	maxIterations: number;
}
export interface CloudInputManifest {
	format: "thermal-cloud-input-v1";
	handoffId: string;
	inputFingerprint: string;
	identity: CloudIdentity;
	openfoam: "OpenCFD-v2512";
	solver: "chtMultiRegionSimpleFoam";
	regions: Array<{ name: string; kind: "solid" | "fluid" }>;
	stopPolicy: CloudStopPolicy;
	residentSource?: ResidentSource;
	files: ExportDigest[];
	createdAt: string;
}
export interface CloudResultManifest {
	format: "thermal-cloud-result-v1";
	handoffId: string;
	inputFingerprint: string;
	identity: CloudIdentity;
	runId: string;
	state: "converged";
	finalTime: string;
	files: ExportDigest[];
	environment: { openfoam: string; foamVersion: string; platform: string; cores: number; python: string };
	resourceUsage?: CloudResourceUsage;
	residentSource?: ResidentSource;
	finishedAt: string;
}

export const CLOUD_INPUT_MANIFEST = "input-manifest.json";
export const CLOUD_RESULT_MANIFEST = "result-manifest.json";
