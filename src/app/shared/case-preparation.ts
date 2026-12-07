import type { MeshFailureEvidence, RectilinearRegion } from "../../engine/mesh-failure.ts";
import type { GmshLocalRefinement } from "../../engine/cad/gmsh-failure.ts";
import type { MeshReport } from "../../engine/types.ts";
import type { SimulationSpec } from "../../spec/schema.ts";

export type CasePreparationStage = "checking_geometry" | "cad_review" | "creating_candidate" | "candidate_review" |
	"adopting_candidate" | "domain_review" | "separation_review" | "checking_repaired_mesh" | "setup_review" | "preparing_case" |
	"mesh_repair_review" | "applying_mesh_repair" | "mesh_ready" | "blocked" | "cancelled";

export interface PreparedCase {
	attemptId: string;
	directory: string;
	inputsSha256: string;
}

export interface MeshRepairPreview {
	targets: Array<{ region: string; cadName?: string; setName?: string; kind?: string; count: number;
		boundsMm?: { min: [number, number, number]; max: [number, number, number] } }>;
	parameters: Array<{ path: string; from?: number | string; to: number | string; min?: number; max?: number; unit?: string }>;
	resourceCheck: "required-before-generation";
	originalRetained: true;
}

export interface MeshRepairComparison {
	failedAttemptId: string;
	retryAttemptId: string;
	originalCaseDirectory?: string;
	retryCaseDirectory?: string;
	before?: Pick<MeshReport, "cells" | "regions" | "quality" | "conformalInterfaces" | "checkMeshPassed" | "problems">;
	after?: Pick<MeshReport, "cells" | "regions" | "quality" | "conformalInterfaces" | "checkMeshPassed" | "problems">;
	outcome: "pending" | "passed" | "failed";
	appliedSizingScale?: number;
	/** The original setup is retained as rollback evidence; no automatic rollback or solve. */
	rollback: { specHash: string; mesh: SimulationSpec["mesh"] };
}

export type MeshRepairProposal = {
	id: string;
	failedAttemptId: string;
	preview?: MeshRepairPreview;
} & (
	| { change: { path: "/mesh/mesher"; from: "rectilinear"; to: "gmsh" }; targets: RectilinearRegion[]; localRefinement?: never; sizing?: never }
	| { localRefinement: GmshLocalRefinement; change?: never; targets?: never; sizing?: never }
	| { sizing: { zones: NonNullable<SimulationSpec["mesh"]["refinementZones"]> }; change?: never; targets?: never; localRefinement?: never }
);

export interface CasePreparationReceipt {
	id: string;
	stage: CasePreparationStage;
	sourceFile: string;
	sourceSha256: string;
	setupFingerprint: string;
	message: string;
	cadPlanId?: string;
	meshFailure?: MeshFailureEvidence;
	meshRepair?: MeshRepairProposal;
	meshComparison?: MeshRepairComparison;
	case?: PreparedCase;
}

/** Chat can request preparation and cancellation. Approval is a separate native action. */
export interface CasePreparationControl {
	start(signal?: AbortSignal): Promise<CasePreparationReceipt>;
	status(): CasePreparationReceipt | undefined;
	cancel(id: string): CasePreparationReceipt;
}

