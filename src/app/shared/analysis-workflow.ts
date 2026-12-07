import type { CadProblem } from "./model-window.ts";

export interface AnalysisBasis {
	sourceFile: string;
	sourceSha256: string;
	draftRevision: number;
	specHash: string;
}

export interface AnalysisFinding {
	id: string;
	area: "geometry" | "setup";
	severity: "error" | "warning" | "info";
	message: string;
	evidence?: Record<string, unknown>;
	location?: Pick<CadProblem, "bodyIndices" | "detail">;
	nextAction: string;
	acceptance: string;
}

export type AnalysisWorkflowStage = "checking" | "needs_inputs" | "awaiting_cad" | "awaiting_setup" | "preparing_mesh" |
	"awaiting_mesh_retry" | "mesh_checked" | "awaiting_solver" | "solving" | "verified" | "reporting" | "reported" | "blocked" | "stale" | "cancelled";

export interface AnalysisDiagnostic {
	kind: "resources" | "cad-partition" | "mesher" | "mesh-quality" | "case" | "solver";
	caseId?: string;
	attemptId?: string;
	sourceSha256?: string;
	phase: string;
	message: string;
	evidence: string[];
	nextAction: string;
	retryId?: string;
}

export interface AnalysisWorkflowReceipt {
	id: string;
	basis: AnalysisBasis;
	stage: AnalysisWorkflowStage;
	message: string;
	findings: AnalysisFinding[];
	preparationId?: string;
	attemptId?: string;
	runId?: string;
	checkedCaseId?: string;
	reportId?: string;
	diagnostics?: AnalysisDiagnostic[];
}

export interface AnalysisWorkflowControl {
	start(signal?: AbortSignal): Promise<AnalysisWorkflowReceipt>;
	status(): Promise<AnalysisWorkflowReceipt | undefined>;
	cancel(id: string): Promise<AnalysisWorkflowReceipt>;
}
