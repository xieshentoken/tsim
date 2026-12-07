import type { CurrentReviewGridView, ReviewMeshProgress } from "./current-review-grid.ts";
import type { CandidateMeshAction, CandidateMeshReview } from "./candidate-mesh.ts";
import type { ModelOperationReview, ModelReviewAction } from "./model-operation-review.ts";
import type { ModelWindowSummary } from "./model-window.ts";
import type { GuidedRepairAction, GuidedRepairView } from "./guided-repair.ts";
import type { EngineerSetupAction, EngineerSetupView } from "./engineer-setup.ts";
import type { GuidedMeshAction, GuidedMeshView } from "./guided-mesh.ts";
import type { AnalysisWorkflowReceipt } from "./analysis-workflow.ts";
import type { Material, SimulationSpec } from "../../spec/schema.ts";
import type { SimulationWorkflowDraft, WorkflowModelOption } from "./workflow-draft.ts";
import type { CadProcessingEntry } from "./cad-processing-history.ts";
import type { CadRepairAction, CadRepairView } from "./cad-workflow.ts";
import type { SimulationExecutionReceipt } from "./simulation-execution.ts";
import type { CasePreparationReceipt } from "./case-preparation.ts";
import type { CadPcurveTrialReceipt } from "./cad-pcurve-trial.ts";
import type { CadPcurveFitResult } from "./cad-pcurve-fit.ts";
import type { StageId, StageState } from "../../workflow/stages.ts";

export interface WorkflowScope {
	project: string;
	taskId: string;
}

export interface WorkflowPreviewModel {
	id: string;
	name: string;
	file?: string;
	sha256?: string;
	/** Source-bound native body indices to isolate in geometry preview. */
	focusBodyIndices?: number[];
	role: "candidate" | "setup" | "source" | "attachment" | "project" | "history";
}

export interface CheckedMeshReference {
	caseId: string;
	cells: number;
	regions: string[];
}

export type WorkflowViewportArtifact = { attemptId: string; fingerprint: string } & (
	| { kind: "mesh" }
	| { kind: "checked-mesh"; caseId: string }
	| { kind: "result"; runId: string }
);

export const workflowArtifactKey = (artifact: WorkflowViewportArtifact) =>
	JSON.stringify([artifact.kind, artifact.attemptId, artifact.fingerprint,
		artifact.kind === "result" ? artifact.runId : artifact.kind === "checked-mesh" ? artifact.caseId : undefined]);

export interface PreviousAnalysisModel {
	id: string;
	model: WorkflowPreviewModel;
	revision: number;
	settingsFile: string;
	runId?: string;
	caseId?: string;
}

export interface ChatSetupReview {
	/** The current native task draft, including accepted inputs in a partial specification. */
	draft: Record<string, unknown>;
	components: Array<{ cadName: string; role?: "solid" | "fluid" | "ignore"; materialId?: string; material?: Material }>;
	inspected: boolean;
}

export interface WorkflowView {
	occtPreprocessing?: import("./occt-preprocessing.ts").OcctPreprocessingView;
	cadPreprocessing?: import("./cad-preprocessing.ts").CadPreprocessingView;
	engineeringInterfaceMesh?:{id:string;meshSha256:string};
	partitionGuidance?: import("./partition-guidance.ts").PartitionGuidanceView;
	interfaceRepair?: import("./interface-repair.ts").InterfaceRepairView;
	currentReviewGrid?:CurrentReviewGridView;
	reviewMesh?:ReviewMeshProgress;
	candidateMesh?: CandidateMeshReview;
	modelReview?: ModelOperationReview;
	cadInspectionError?: string;
	viewportArtifact?: WorkflowViewportArtifact;
	modelWindow?: ModelWindowSummary;
	historicalMeshRunIds?: string[];
	engineerSetup?: EngineerSetupView;
	chatSetupReview?: ChatSetupReview;
	engineerModeIntent?: "conduction" | "stationaryAir";
	projectModels?: Array<{ file: string; name: string }>;
	guidedMesh?: GuidedMeshView;
	guidedRepair?: GuidedRepairView;
	draft: SimulationWorkflowDraft;
	models: WorkflowModelOption[];
	setup?: { hash: string; spec: SimulationSpec };
	/** Read-only settings when approval is blocked. Only setup can authorize preparation. */
	reviewSpec?: SimulationSpec;
	previewModels?: WorkflowPreviewModel[];
	currentAnalysisModel?: WorkflowPreviewModel;
	analysisCadExport?: import("./cad-export.ts").AnalysisCadExport;
	previousAnalysisModels?: PreviousAnalysisModel[];
	processingHistory?: CadProcessingEntry[];
	setupProblems: string[];
	execution?: SimulationExecutionReceipt;
	solverDiagnosis?: import("../../engine/foam/failure-diagnosis.ts").OpenFoamDiagnosis;
	checkedMesh?: CheckedMeshReference;
	meshReturn?: { attemptId: string; candidateIds: string[]; requestId?: string; verifying: boolean };
	preparation?: CasePreparationReceipt;
	analysis?: AnalysisWorkflowReceipt;
	cad?: CadRepairView;
	pcurveTrial?: CadPcurveTrialReceipt;
	pcurveFit?: CadPcurveFitResult;
	/** Plan → Geometry → Mapping → Mesh → Solve → Verify → Report, derived read-only. */
	stages?: { stages: StageState[]; current?: StageId };
}

export type WorkflowAction =
	| import("./occt-preprocessing.ts").OcctPreprocessingAction
	| import("./cad-preprocessing.ts").CadPreprocessingAction
	| import("./interface-repair.ts").InterfaceRepairAction
	| CandidateMeshAction
	| ModelReviewAction
	| EngineerSetupAction
	| GuidedMeshAction
	| GuidedRepairAction
	| { kind: "analysis-start" }
	| { kind: "analysis-cancel"; id: string }
	| { kind: "select-model"; revision: number; attachmentId: string; memberPath?: string }
	| { kind: "prepare"; revision: number; specHash: string }
	| { kind: "case-mesh-return"; revision: number; specHash: string; attemptId: string; caseId?: string }
	| { kind: "case-mesh-return-cancel" }
	| { kind: "start"; revision: number; specHash: string; attemptId: string }
	| { kind: "solver-precheck"; revision: number; specHash: string; attemptId: string }
	| { kind: "solver-diagnose"; attemptId: string }
	| { kind: "stop"; attemptId: string }
	| { kind: "reverify-result"; attemptId: string; runId: string }
	| { kind: "case-preparation-cancel"; id: string }
	| { kind: "case-preparation-approve-mesh"; sizingScale?: number; id: string; revision: number; specHash: string }
	| { kind: "case-preparation-open"; id: string }
	| { kind: "cad-preview"; planId: string; candidate: boolean }
	| CadRepairAction;

export const WORKFLOW_CHANNELS = {
	read: "thermal:simulationWorkflow",
	action: "thermal:simulationWorkflowAction",
	preview: "thermal:previewWorkflowModel",
	meshPreview: "thermal:previewWorkflowMesh",
	interfaceSurface: "thermal:interfaceSurface",
	candidateMeshPreview: "thermal:previewCandidateMesh",
	cancelCandidateMeshPreview: "thermal:cancelCandidateMeshPreview",
	domainPreview: "thermal:previewWorkflowDomains",
	cancelDomainPreview: "thermal:cancelWorkflowDomainPreview",
	viewport: "thermal:workflowViewport",
	historicalMeshPreview: "thermal:previewHistoricalWorkflowMesh",
	historicalMeshSection: "thermal:readHistoricalWorkflowSection",
	revealEvidence: "thermal:revealCadHistoryEvidence",
} as const;
