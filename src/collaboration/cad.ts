import { Type, type Static } from "typebox";
import type { RequestBinding } from "./contracts.ts";

export const maxCadCandidateBytes = 16 * 1024 * 1024;
export const maxCadCandidateBodies = 8;
export const maxAutomaticStepBytes = 64 * 1024;
export const maxBrowserStepMiB = 512;
export const maxBrowserStepBytes = maxBrowserStepMiB * 1024 * 1024;
const strict = <P extends import("typebox").TProperties>(properties: P) => Type.Object(properties, { additionalProperties: false });
const sha256 = Type.String({ pattern: "^[0-9a-f]{64}$" });
const sizeBytes = Type.Integer({ minimum: 1, maximum: maxCadCandidateBytes });
const automaticSizeBytes = Type.Integer({ minimum: 1, maximum: maxAutomaticStepBytes });
const vector = Type.Tuple([Type.Number(), Type.Number(), Type.Number()]);
export const automaticStepIdentity = strict({ sha256, sizeBytes: automaticSizeBytes });
export const browserStepIdentity = strict({ sha256, sizeBytes: Type.Integer({ minimum: 1, maximum: maxBrowserStepBytes }) });
export type AutomaticStepIdentity = Static<typeof automaticStepIdentity>;

const axisPlaneSplit = strict({
	kind: Type.Literal("axisPlaneSplit"),
	axis: Type.Enum(["x", "y", "z"]),
	positionMm: Type.Number(),
	bodyIndices: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: maxCadCandidateBodies - 1 }),
		{ minItems: 1, maxItems: maxCadCandidateBodies, uniqueItems: true })),
});
const downloadedStepFields = {
	kind: Type.Literal("downloadedStep"),
	fileName: Type.String({ minLength: 6, maxLength: 140, pattern: "^[A-Za-z0-9][A-Za-z0-9 _.-]*\\.[sS][tT]([eE])?[pP]$" }),
	sha256,
};
export const manualCadSubmission = Type.Union([axisPlaneSplit, strict({ ...downloadedStepFields, sizeBytes })]);
export const automaticCadSubmission = strict({
	...downloadedStepFields, sizeBytes: automaticSizeBytes,
	automatic: strict({ sourceSha256: sha256, sourceSizeBytes: automaticSizeBytes }),
});
// Keep the optional field for replaying both P6 and automatic records.
export const cadSubmission = Type.Union([axisPlaneSplit, strict({
	...downloadedStepFields, sizeBytes: browserStepIdentity.properties.sizeBytes,
	automatic: Type.Optional(automaticCadSubmission.properties.automatic),
	browserJob: Type.Optional(Type.String({ pattern: "^[a-f0-9]{24}(?![\\s\\S])" })),
})]);
export type CadSubmission = Static<typeof cadSubmission>;
export type DownloadedStep = Extract<CadSubmission, { kind: "downloadedStep" }>;

export const cadRevision = strict({
	kind: Type.Literal("cadRevision"),
	file: Type.String({ maxLength: 144, pattern: "^\\.thermal/cad-candidates/[0-9a-f-]{36}/[0-9a-f-]{36}/revision\\.step$" }),
	sha256, sizeBytes: browserStepIdentity.properties.sizeBytes,
	units: Type.Enum(["m", "mm", "um"]),
	source: Type.Enum(["downloadedStep", "axisPlaneSplit"]),
	testedPairs: Type.Integer({ minimum: 0, maximum: maxCadCandidateBodies * (maxCadCandidateBodies - 1) / 2 }),
	sourceSha256: Type.Optional(sha256),
	sourceBodyCount: Type.Optional(Type.Integer({ minimum: 1, maximum: maxCadCandidateBodies })),
	volumeRelativeDifference: Type.Optional(Type.Number({ minimum: 0, maximum: 1e-7 })),
	bodies: Type.Array(strict({
		cadName: Type.String({ minLength: 1, maxLength: 240 }),
		minMm: vector, maxMm: vector,
		volumeMm3: Type.Number({ exclusiveMinimum: 0 }),
		thinnestMm: Type.Number({ exclusiveMinimum: 0 }),
		boxShaped: Type.Literal(true),
	}), { minItems: 1, maxItems: maxCadCandidateBodies }),
});
export type CadRevision = Static<typeof cadRevision>;

/** Generated IDs, never the remote filename or a path selected in the picker. */
export function cadRevisionFile({ requestId, resultId }: RequestBinding & { resultId: string }): string {
	return `.thermal/cad-candidates/${requestId}/${resultId}/revision.step`;
}

export function cadEvidenceMatches(
	candidate: RequestBinding & { resultId: string; proposal: { cad: CadSubmission } },
	evidence: CadRevision,
	sourceHash?: string,
): boolean {
	const { cad } = candidate.proposal;
	if (evidence.file !== cadRevisionFile(candidate) || evidence.source !== cad.kind) return false;
	if (cad.kind === "downloadedStep") {
		return cad.sha256 === evidence.sha256 && cad.sizeBytes === evidence.sizeBytes &&
			evidence.sourceSha256 === undefined && evidence.sourceBodyCount === undefined && evidence.volumeRelativeDifference === undefined;
	}
	return evidence.sizeBytes <= maxCadCandidateBytes && !!evidence.sourceSha256 && (!sourceHash || evidence.sourceSha256 === sourceHash) && evidence.sha256 !== evidence.sourceSha256 &&
		evidence.sourceBodyCount !== undefined && evidence.bodies.length > evidence.sourceBodyCount &&
		evidence.volumeRelativeDifference !== undefined;
}
