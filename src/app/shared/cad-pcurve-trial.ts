import type { PcurveExceptionGuard, PcurveExceptionRequest, PcurveTrial } from "../../engine/cad/pcurve-exception.ts";
import type { ReconstructionEvidenceHashes } from "../../engine/cad/reconstruction.ts";
import type { PcurveFitPlan } from "../../engine/cad/pcurve-fit.ts";

export interface CadPcurveAuthorization {
	userQuote: string;
	scopeMessageId: string;
	conversationSha256: string;
}

export interface CadPcurveTrialReceipt {
	version: 1;
	taskId: string;
	sourceFile: string;
	workflowRevision: number;
	specHash: string;
	request: PcurveExceptionRequest;
	guard: PcurveExceptionGuard;
	authorization: CadPcurveAuthorization;
	boundarySha256: string;
	probeEvidenceId: string;
	cadValidityEvidenceId: string;
	evidenceHashes: ReconstructionEvidenceHashes;
	historySha256: string;
	historicalProtections: Array<{ planId: string; sha256: string }>;
	fitPlan?: PcurveFitPlan;
	trial: PcurveTrial;
}

export interface CadPcurveReview {
	guard: PcurveExceptionGuard;
	receiptSha256: string;
}

export class CadPcurveTrialBlocked extends Error {
	readonly receipt: CadPcurveTrialReceipt;

	constructor(receipt: CadPcurveTrialReceipt) {
		super(receipt.trial.problem ?? "The scoped trial did not qualify for a CAD approval card.");
		this.receipt = receipt;
	}
}
