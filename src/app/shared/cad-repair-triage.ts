/** Attributable observations from already saved local CAD evidence. */
export interface CadTriageEvidence {
	id: string;
	sha256: string;
	binding: "review-hash" | "saved-operation";
}

export interface CadTriageFinding {
	kind: "face" | "edge" | "vertex";
	bodyIndex: number;
	faceIndices?: number[];
	edgeIndex?: number;
	receiverEdgeIndex?: number;
	vertexIndex?: number;
	witnessMm?: number[];
	analyticSupport?: import("../../engine/cad/cad-validity.ts").CadAnalyticSupportEvidence;
	boundsMm?: number[];
	anchorPointsMm?: number[][];
	observedDeviationMm?: number;
	originalToleranceMm?: number;
	stagedToleranceMm?: number;
	receiverToleranceMm?: number;
	approvedTrim?: boolean;
	statuses?: string[];
}

export interface CadTriageOccurrence {
	bodyIndex: number;
	cadName?: string;
	instancePath?: string[];
	standard?: boolean;
	exact?: boolean;
	failedFacesObserved?: number;
	failedFaceIndices?: number[];
	failedEdgesObserved?: number;
	approvedTrimReadback?: { approved: number; checked: number; passed: number };
	relationsScanned?: number;
	coverageComplete?: boolean;
	coverageReasons?: string[];
	maxMeasuredDeviationMm?: number;
	reportedFindings: number;
	omittedFindings: number;
	findings: CadTriageFinding[];
}

import type { CadDefaultStepComparison } from "../../engine/cad/cad-validity.ts";

export interface CadTriageStage {
	status: "observed" | "unknown";
	reason?: string;
	evidence?: CadTriageEvidence;
	occurrences?: CadTriageOccurrence[];
	uncheckedOccurrences?: number;
}

export interface CadRepairTriage {
	sourceSha256: string;
	workflowRevision: number;
	reviewId: string;
	original: CadTriageStage;
	exchange: CadTriageStage & { noEditBaseline?: CadDefaultStepComparison };
	partition: CadTriageStage & { partition?: import("../../engine/cad/mesh-partition-evidence.ts").MeshPartitionEvidence };
	publication?: boolean;
}
