import type { CadRepairTriage } from "./cad-repair-triage.ts";
import type { PairedConicGuideReadback } from "../../engine/cad/reconstruction-conic-types.ts";
import type { GeometryBodyEvidence } from "../../engine/cad/diagnostics.ts";
import type { ConformalMeshPreparation } from "../../engine/cad/mesh-preparation.ts";
import type { OverlapRepairJob } from "../../engine/cad/overlap-repair.ts";
import type { MeasuredOverlapProtection } from "../../engine/cad/local-overlap.ts";
import type { CadRepairCandidate, PcurveRepairJob } from "../../engine/cad/pcurve-repair.ts";
import type { ReconstructionEvidenceHashes, ReconstructionJob, ReconstructionProtection } from "../../engine/cad/reconstruction.ts";
import type { GeneratedCadProtection } from "../../engine/cad/exterior-protection.ts";
import type { CadValidityResult } from "../../engine/cad/cad-validity.ts";
import type { CadRepairMeshRequirements } from "../../engine/cad/repair-mesh.ts";
import type { WorkerRunOptions } from "../../engine/cad/worker-process.ts";
import type { RepairSettingsReview } from "../../engine/cad/repair-assignments.ts";
import type { PcurveExceptionRequest } from "../../engine/cad/pcurve-exception.ts";
import type { PcurveFitSelection } from "../../engine/cad/pcurve-fit.ts";
import type { CadPcurveFitResult, CadPcurveFitReview } from "./cad-pcurve-fit.ts";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { CadPcurveReview, CadPcurveTrialReceipt } from "./cad-pcurve-trial.ts";
import type { ProtectedHealingJob, ProtectedHealingOperation } from "../../engine/cad/protected-healing.ts";

type Proposed<T extends { file: string }> = Omit<T, "file"> & { file?: string; probeEvidenceId: string; description: string };
export type CadRepairProposal =
	| (Proposed<Omit<OverlapRepairJob, "measuredOverlap">> & { strategy?: "overlap-trim"; overlapEvidenceId?: string })
	| (Proposed<PcurveRepairJob> & { strategy: "pcurve-reprojection" })
	| (Proposed<ProtectedHealingJob> & { strategy: "protected-healing"; cadValidityEvidenceId: string })
	| { strategy: "edge-surface-reconstruction"; file?: string; sourceSha256: string; probeEvidenceId: string;
		cadValidityEvidenceId: string; bodyIndices: number[]; protectionAttachmentId?: string;
		deriveProtection?: "preserve-original-geometry" | "preserve-paired-guide"; pairedEdgeIndex?: number;
		pcurveException?: PcurveExceptionRequest; pcurveFitReceiptSha256?: string; description: string };

interface CadRepairPlanBase {
	id: string;
	sourceFile: string;
	sourceSha256: string;
	baseline?: { file: string; sha256: string; revisions: number };
	workflowRevision: number;
	specHash: string;
	probeEvidenceId: string;
	description: string;
	settings: RepairSettingsReview;
}

export type CadRepairPlan = CadRepairPlanBase & (
	| { strategy?: "overlap-trim"; boundsMm: OverlapRepairJob["boundsMm"]; retain: GeometryBodyEvidence; trim: GeometryBodyEvidence;
		backend?: OverlapRepairJob["backend"]; measuredOverlap?: MeasuredOverlapProtection }
	| { strategy: "pcurve-reprojection"; boundsMm: PcurveRepairJob["boundsMm"]; body: GeometryBodyEvidence; cadValidityEvidenceId: string; instancePath: string[] }
	| { strategy: "protected-healing"; boundsMm: ProtectedHealingJob["boundsMm"]; body: GeometryBodyEvidence; instancePath: string[];
		operation: ProtectedHealingOperation; cadValidityEvidenceId: string; nativeEvidenceSha256: string }
	| { strategy: "edge-surface-reconstruction"; bodies: Array<GeometryBodyEvidence & {
		instancePath: string[]; failedFacesObserved: number; coverageComplete: boolean; identity: "geometry" | "label-only";
	}>; cadValidityEvidenceId: string; evidenceHashes: ReconstructionEvidenceHashes; protection?: ReconstructionProtection;
		protectionAttachment?: { id: string; name: string; sha256: string }; generatedProtection?: GeneratedCadProtection;
		pcurveException?: CadPcurveReview; pcurveFit?: CadPcurveFitReview }
);

export function reconstructionJobFor(plan: Extract<CadRepairPlan, { strategy: "edge-surface-reconstruction" }>): ReconstructionJob {
	return {
		file: plan.sourceFile, sourceSha256: plan.sourceSha256, bodyIndices: plan.bodies.map(body => body.index),
		cadValidityEvidenceId: plan.cadValidityEvidenceId, geometryProbeEvidenceId: plan.probeEvidenceId,
		evidenceHashes: plan.evidenceHashes, ...(plan.protection && { protection: plan.protection }),
		...(plan.pcurveException && { pcurveException: plan.pcurveException.guard }),
		...(plan.pcurveFit && { pcurveFit: plan.pcurveFit.settings }),
	};
}

export interface CadSetupVersion {
	specHash: string;
	workflowRevision: number;
}

export interface CadReconstructionBodyCheck {
	bodyIndex: number;
	nativeExact?: boolean;
	nativeFailedFaces?: number;
	approvedConicGuides?: PairedConicGuideReadback[];
	approvedExteriorTrims?: Array<{
		edgeIndex: number; targetFaceIndex: number; sourceToleranceMm: number; nativeResidualMm: number;
		readback?: { residualMm: number; passed: boolean };
	}>;
	readback?: {
		exact?: boolean;
		failedFaces?: number;
		unmatchedFaces?: number;
		failedEdges?: number;
		toleranceIncreases?: number;
	};
}

export interface CadRepairView {
	plan: CadRepairPlan;
	stage: "review" | "repairing" | "candidate" | "blocked" | "cancelled" | "interrupted" | "adopted" | "meshing" | "mesh_verified" | "mesh_failed";
	stale?: string;
	problem?: string;
	diagnostics?: CadRepairTriage;
	failure?: { phase: string; runtimeStatus?: "timeout" | "stopped" | "dependency"; evidenceId?: string; evidenceFile?: string; evidenceSha256?: string; validity?: CadValidityResult;
		diagnostics?: CadRepairTriage;
		reconstruction?: { stage?: string; candidatePublished?: boolean; details: Record<string, unknown>; bodyChecks?: CadReconstructionBodyCheck[] }; diagnosticNote?: string };
	candidate?: CadRepairCandidate;
	settings?: RepairSettingsReview;
	adoptionProblem?: string;
	adoptionReviewId?: string;
	canRestoreHealing?: boolean;
	faceRebinding?: Array<{ id: string; sourceFaces: number; candidateFaces: number; areaMm2: number }>;
	currentSetup?: CadSetupVersion;
	separableRegions?: string[];
	meshSetupProblems?: string[];
	meshSpecHash?: string;
	meshRevision?: number;
	mesh?: ConformalMeshPreparation;
}

export type CadRepairAction =
	| { kind: "cad-create-candidate"; planId: string }
	| { kind: "cad-cancel"; planId: string }
	| ({ kind: "cad-review-candidate"; planId: string } & CadSetupVersion)
	| { kind: "cad-prepare-mesh"; planId: string; specHash: string; meshRevision: number; separated?: boolean }
	| { kind: "cad-adopt"; planId: string; reviewedSettings: boolean; reviewId: string };

/** Agent operations can propose or read readiness. Local review actions stay in the desktop host. */
export interface CadPreparationControl {
	bindConversation?(conversation: Pick<SessionManager, "getBranch">): void;
	sourceFile(file?: string): string;
	propose(input: CadRepairProposal, signal?: AbortSignal, onProgress?: WorkerRunOptions["onProgress"]): Promise<CadRepairPlan>;
	verifyAppliedCandidate(signal?: AbortSignal): Promise<CadRepairMeshRequirements>;
	view(): CadRepairView | undefined;
	readRepairStatus?(signal?: AbortSignal): Promise<CadRepairView | undefined>;
	pcurveTrial?(receiptSha256?: string): CadPcurveTrialReceipt | undefined;
	diagnosePcurveFit?(file: string | undefined, selection: PcurveFitSelection, options: WorkerRunOptions): Promise<CadPcurveFitResult>;
	pcurveFit?(): CadPcurveFitResult | undefined;
}
