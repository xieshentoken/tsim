import { Type, type Static } from "typebox";
import { digest, handoffKind, recordId, requestBinding, solidConstants, strictObject, type CandidateResult } from "../contracts.ts";
import { cadRevision } from "../cad.ts";

export const validatorVersion = 1;

const targetId = Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" });
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const thermalConstants = strictObject(solidConstants);
export type ThermalConstants = Static<typeof thermalConstants>;

export const validationIssue = strictObject({
	severity: Type.Enum(["error", "warning", "conflict"]),
	code: Type.Enum([
		"NOT_SHARED", "AMBIGUOUS_TARGET", "DUPLICATE_TARGET", "BASELINE_MISMATCH",
		"INVALID_POWER", "INVALID_TEMPERATURE", "UNSUPPORTED_MATERIAL", "MATERIAL_VALUE",
		"MISSING_CONDITIONS", "INVALID_CONDITIONS", "DUPLICATE_EVIDENCE",
		"INVALID_EVIDENCE_LOCATOR", "UNKNOWN_EVIDENCE", "INSUFFICIENT_EVIDENCE",
		"ESTIMATED_EVIDENCE", "APPLICABILITY_UNVERIFIED", "OUTSIDE_APPLICABILITY",
		"REQUEST_KIND_MISMATCH", "DECLARED_ASSUMPTIONS", "DECLARED_UNRESOLVED",
		"CAD_LOCAL_REVIEW",
	]),
	field: text(240),
	message: text(1000),
});
export type ValidationIssue = Static<typeof validationIssue>;

const difference = Type.Union([
	strictObject({
		kind: Type.Literal("heatSourcePower"), heatSourceId: targetId,
		unit: Type.Literal("W"), before: Type.Number(), after: Type.Number(),
	}),
	strictObject({
		kind: Type.Literal("boundaryTemperature"), boundaryId: targetId,
		condition: Type.Enum(["inlet", "fixedTemperature"]),
		unit: Type.Literal("°C"), before: Type.Number(), after: Type.Number(),
	}),
	strictObject({
		kind: Type.Literal("materialSlot"), slotId: targetId,
		before: targetId, after: targetId,
	}),
	strictObject({
		kind: Type.Literal("materialConstants"), slotId: targetId,
		before: thermalConstants, after: thermalConstants,
	}),
	cadRevision,
]);
export type Difference = Static<typeof difference>;

export const validationReport = strictObject({
	...requestBinding.properties,
	validatorVersion: Type.Literal(validatorVersion),
	resultId: recordId,
	requestContentHash: digest,
	candidateContentHash: digest,
	kind: handoffKind,
	status: Type.Enum(["ready", "needs_changes", "conflict"]),
	changes: Type.Array(difference, { maxItems: 64 }),
	issues: Type.Array(validationIssue, { maxItems: 512 }),
});
export type ValidationReport = Static<typeof validationReport>;

export const validationManifest = strictObject({
	...requestBinding.properties,
	validatorVersion: Type.Literal(validatorVersion),
	resultId: recordId,
	requestContentHash: digest,
	candidateContentHash: digest,
	files: strictObject({ "record.json": digest, "explanation.md": digest }),
});
export type ValidationManifest = Static<typeof validationManifest>;

export interface ValidationResult {
	validation: ValidationReport;
	manifest: ValidationManifest;
	explanationMarkdown: string;
}

export type Proposal = CandidateResult["proposal"];
export type Evidence = Proposal["evidence"][number];

export function statusOf(issues: readonly ValidationIssue[]): ValidationReport["status"] {
	if (issues.some(issue => issue.severity === "conflict")) return "conflict";
	return issues.some(issue => issue.severity === "error") ? "needs_changes" : "ready";
}
