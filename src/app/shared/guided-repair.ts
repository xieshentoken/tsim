import type { GeometryBodyEvidence } from "../../engine/cad/diagnostics.ts";
import type { RepairSettingsReview } from "../../engine/cad/repair-assignments.ts";
import type { CadProblem } from "./model-window.ts";
export interface GuidedRepairPair {
	id: string; a: GeometryBodyEvidence; b: GeometryBodyEvidence; volumeMm3: number;
	materials: Array<{ name: string; material: string; role: string }>;
	impact: RepairSettingsReview;
}
export interface GuidedRepairView {
	identity: string; sourceFile: string; sourceSha256?: string; pairs: GuidedRepairPair[]; message: string;
	diagnosticDetail?: string;
	inspectionProblems?: CadProblem[];
	status: "clear" | "decision" | "candidate" | "blocked";
}
export type GuidedRepairAction = { kind: "guided-repair-trim"; identity: string; pairId: string; retainBodyIndex: number; reviewedImpact: boolean };
