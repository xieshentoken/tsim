import type { MeshFailureEvidence } from "../../engine/mesh-failure.ts";

export type ModelReviewStep = 'inspection' | 'domains' | 'ports' | 'interfaces' | 'mesh';
export const modelReviewLabels: Record<ModelReviewStep, string> = {
	inspection: "Geometry inspection",
	domains: "Domains and materials",
	ports: "Inlets and outlets",
	interfaces: "Contact interfaces",
	mesh: "Mesh review",
};
export interface ModelOperationReview {
	identity: string;
	geometryFile: string; solidRegionIds?:string[]; materialRegionIds?:string[];
	sourceSha256: string;
	previewAvailable: boolean;
	previewIdentity: string;
	domainFailure?: MeshFailureEvidence;
	materials?: Record<string, { kind: "solid" | "fluid"; name: string }>;
	steps: Array<{ step: ModelReviewStep; status: 'pending' | 'confirmed' | 'blocked' | 'unavailable'; message: string; canAcknowledge?: boolean; acknowledged?: boolean }>;
}
export function firstUnconfirmedModelReview(review: ModelOperationReview, includeMesh = false) {
	return review.steps.find(row => (includeMesh || row.step !== "mesh") && row.status !== "confirmed");
}
export type ModelReviewEdit =
	| { kind: 'region'; regionId: string; role: 'solid' | 'fluid' | 'ignore'; material: string }
	| { kind: 'swap-ports'; first: string; second: string }
	| { kind: 'port-face'; portId: string; faceId: string };
export type ModelReviewAction =
	| { kind: 'model-review-inspect'; identity: string }
	| { kind: 'model-review-confirm'; identity: string; step: ModelReviewStep }
	| { kind: 'model-review-edit'; identity: string; edit: ModelReviewEdit };
