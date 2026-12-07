import type { CadProblem } from "./model-window.ts";

export const occtPreprocessingMethods = {
	inspect: "Inspect only",
	heal: "OCCT Shape Healing",
	reconstruct: "OCCT Local Reconstruction",
} as const;
export type OcctPreprocessingMethod = keyof typeof occtPreprocessingMethods;
export const MAX_PLANAR_GAP_MM = 5;

export function occtReviewTarget(target?: string) {
	const match = target?.match(/^occt-(inspect|heal|reconstruct)(?::(\d{1,3}))?$/);
	if (!match) return;
	return { method: match[1] as OcctPreprocessingMethod, bodyIndex: match[2] === undefined ? undefined : Number(match[2]) };
}

export interface OcctPreprocessingView {
	identity: string;
	available: boolean;
	canMeasureGaps: boolean;
	canUseProtectedHealing?: boolean;
	inventory?: { count: number; complete: boolean; overlapComplete: boolean; bodies: Array<{ index: number; name: string }>; problems: CadProblem[] };
	inspection?: { evidenceId: string; complete: boolean; kernelVersion: string; bodyIndex: number; smallFeatureMm: number; standard: boolean; exact: boolean;
		message: string; canHeal: boolean; nativeIdentity?: "geometry" | "label-only"; faceCount?: number; edgeCount?: number; problems: CadProblem[] };
	gaps?: { maxGapMm: number; count: number; problems: CadProblem[] };
	shellSewingAvailable?: boolean;
	shell?: { carrierId: string; name: string; faceCount: number; edgeCount: number; pairs: Array<[number, number]> };
	sewnShell?: { model: import("./simulation-workflow.ts").WorkflowPreviewModel; faces: number; edges: number; volumeMm3: number };
}

export type OcctPreprocessingAction =
	| { kind: "cad-occt-inventory"; identity: string }
	| { kind: "cad-occt-inspect"; identity: string; bodyIndex: number; smallFeatureMm: number }
	| { kind: "cad-occt-gaps"; identity: string; maxGapMm: number }
	| { kind: "cad-occt-inspect-shell"; identity: string }
	| { kind: "cad-occt-sew-shell"; identity: string; carrierId: string; approvedFreeEdgePairs: Array<[number, number]> }
	| { kind: "cad-occt-cancel"; identity: string }
	| { kind: "cad-occt-stage-healing"; identity: string; bodyIndex: number; evidenceId: string }
	| { kind: "cad-occt-stage-protected"; identity: string; bodyIndex: number; evidenceId: string;
		method: "sew" | "unify-same-domain"; faceIndices: number[]; edgePairs?: Array<[number, number]>; toleranceMm: number }
	| { kind: "cad-occt-restore"; planId: string };
