import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { CollaborationError, bindingOf, digest, strictObject } from "../contracts.ts";
import { hashJson } from "../json.ts";
import type { RequestHistory } from "../store.ts";
import { encodeManifest, manifestFor, renderExplanation, sha256Text } from "./artifacts.ts";
import { statusOf, validationReport, type ValidationReport, type ValidationResult } from "./contracts.ts";
import { cadEvidenceMatches } from "../cad.ts";

export const validatedChange = strictObject({
	kind: Type.Literal("validated"),
	validation: validationReport,
	explanationHash: digest,
});

function checkTarget(validation: ValidationReport, history: RequestHistory | undefined) {
	const request = history?.snapshots.at(-1);
	const candidate = history?.candidates.find(item => item.resultId === validation.resultId);
	if (history?.status !== "published" || !request || !candidate ||
		hashJson(bindingOf(validation)) !== hashJson(bindingOf(request)) ||
		hashJson(bindingOf(validation)) !== hashJson(bindingOf(candidate)) ||
		validation.requestContentHash !== request.contentHash || validation.candidateContentHash !== candidate.contentHash ||
		validation.kind !== candidate.proposal.kind || validation.status !== statusOf(validation.issues) ||
		(validation.status !== "ready" && validation.changes.length !== 0)) {
		throw new CollaborationError("STORAGE_CORRUPT");
	}
	const cad = validation.changes.find(change => change.kind === "cadRevision");
	if (candidate.proposal.kind === "cad") {
		if (request.kind !== "cad" || (validation.status === "ready" &&
			(!cad || validation.changes.length !== 1 || !cadEvidenceMatches({ ...candidate, proposal: candidate.proposal }, cad)))) {
			throw new CollaborationError("STORAGE_CORRUPT");
		}
	} else if (cad) throw new CollaborationError("STORAGE_CORRUPT");
	return { request, candidate };
}

export function prepareValidation(validation: ValidationReport, history: RequestHistory) {
	if (!Value.Check(validationReport, validation)) throw new CollaborationError("VALIDATION_FAILED");
	const { request, candidate } = checkTarget(validation, history);
	const explanationMarkdown = renderExplanation(validation, candidate, request);
	const change = { kind: "validated", validation, explanationHash: sha256Text(explanationMarkdown) } as const;
	return { change, explanationMarkdown };
}

export function recoverValidation(
	change: Static<typeof validatedChange>, history: RequestHistory | undefined, encoded: string,
	files: { explanation: string; manifest: string } | undefined,
): ValidationResult {
	const { validation, explanationHash } = change;
	checkTarget(validation, history);
	const manifest = manifestFor(validation, encoded, explanationHash);
	if (!files || sha256Text(files.explanation) !== explanationHash || files.manifest !== encodeManifest(manifest)) {
		throw new CollaborationError("STORAGE_CORRUPT");
	}
	return { validation, manifest, explanationMarkdown: files.explanation };
}
