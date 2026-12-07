import type { MeshOptionsReport, MeshOption } from "../../engine/types.ts";
export interface GuidedMeshView {
	identity: string;
	specHash?: string;
	report?: MeshOptionsReport;
	selected?: MeshOption;
	chatSelected?: boolean;
	problem?: string;
}
export type GuidedMeshAction =
	| { kind: "guided-mesh-estimate"; revision: number; specHash: string }
	| { kind: "guided-mesh-select"; revision: number; specHash: string; identity: string; optionId: string };
