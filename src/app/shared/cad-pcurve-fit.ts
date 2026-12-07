import type { PcurveFitPlan, PcurveFitQuery, PcurveFitReport, PcurveFitSelection } from "../../engine/cad/pcurve-fit.ts";
import type { ReconstructionEvidenceHashes } from "../../engine/cad/reconstruction.ts";

export interface CadPcurveFitReceipt {
	version: 1;
	taskId: string;
	sourceFile: string;
	request: PcurveFitSelection;
	query: PcurveFitQuery;
	boundarySha256: string;
	evidenceHashes: ReconstructionEvidenceHashes;
	report: PcurveFitReport;
}

export interface CadPcurveFitResult {
	receiptSha256: string;
	receipt: CadPcurveFitReceipt;
}

export interface CadPcurveFitReview {
	receiptSha256: string;
	settings: PcurveFitPlan;
}
