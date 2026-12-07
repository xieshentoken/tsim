import type { CandidateNativeMetrics } from "./candidate-native-metrics.ts";
import type { SourceContactAudit } from "../../engine/cad/candidate-contact-audit.ts";
import type { StrictMeshQuality } from "../../engine/foam/mesh-quality.ts";

/** Geometry-only diagnostics. This receipt never grants thermal or contact adoption. */
export interface CandidateMeshReview {
	id: string;
	identity: string;
	status: "generating" | "ready" | "checking" | "passed" | "failed" | "cancelled";
	message: string;
	caseDir?: string;
	sourceSha256: string;
	settingsSha256: string;
	settingsBound?:boolean;
	regions: string[];
	cells?: number;
	meshSha256?: string;
	/** Size and native metadata identify the files rehashed by the strict run. */
	checkedFiles?: Array<{ file: string; signature: string }>;
	checkedAt?: string;
	quality?: StrictMeshQuality;
	boundaries?: Array<{ region: string; name: string; faces: number; neighbour?: string }>;
	receiptFile: string;
	logFile?: string;
	strictReceiptFile?: string;
	geometryEvidence?: Record<string, unknown>;
	nativeMetrics?:CandidateNativeMetrics;
	sourceContactAudit?: CandidateContactAuditView;
}

export interface CandidateContactAuditView {
	candidateId:string;
	identity:string;
	sourceSha256:string;
	candidateSha256:string;
	status:"running"|"complete"|"failed"|"cancelled";
	message:string;
	origin:"computed"|"loaded";
	receipt?:SourceContactAudit;
}

export type CandidateMeshAction =
	| {kind:"candidate-mesh-stage-review-grid";identity:string;id:string;meshSha256:string}
	| {kind:"candidate-mesh-clear-review-grid";identity:string}
	| {kind:"candidate-mesh-show-evidence";identity:string;id:string;target:"case"|"strict"}
	| { kind: "candidate-mesh-contact-audit"; identity: string; id: string }
	| { kind: "candidate-mesh-load-contact-audit"; identity: string; id: string }
	| { kind: "candidate-mesh-contact-audit-cancel"; id: string }
	| { kind: "candidate-mesh-generate"; identity: string; spacingMm: number; method?: "adaptive" }
	| { kind: "candidate-mesh-select"; identity: string }
	| { kind: "candidate-mesh-check"; identity: string; id: string }
	| { kind: "candidate-mesh-cancel"; id: string };
