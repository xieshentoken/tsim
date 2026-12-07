import type { CloudResourcesRequest } from "./cloud-job.ts";

/** A reviewed setup may generate a mesh before it has any native Case or solver attempt. */
export interface CloudMeshRequest extends CloudResourcesRequest {
	kind: "mesh";
	revision: number;
	specHash: string;
	cores: 1;
	meshOption?: { identity: string; optionId: string };
	retainOnTarget?: boolean;
}

export interface CloudMeshEligibility {
	eligible: boolean;
	reason?: string;
}
