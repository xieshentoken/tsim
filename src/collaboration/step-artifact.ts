import { createHash } from "node:crypto";
import { maxAutomaticStepBytes, type AutomaticStepIdentity } from "./cad.ts";
import { CollaborationError, type CandidateResult, type ErrorCode } from "./contracts.ts";

export function automaticStepBytes(value: unknown, error: ErrorCode = "VALIDATION_FAILED"): Buffer {
	if (!Buffer.isBuffer(value) || value.length < 1 || value.length > maxAutomaticStepBytes) {
		throw new CollaborationError(error);
	}
	return Buffer.from(value);
}

export function identifyStepBytes(bytes: Buffer): AutomaticStepIdentity {
	return { sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
}

export function automaticStepOf(proposal: CandidateResult["proposal"]) {
	return proposal.kind === "cad" && proposal.cad.kind === "downloadedStep" && proposal.cad.automatic
		? { step: proposal.cad, source: proposal.cad.automatic } : undefined;
}

export function stepBytesMatch(bytes: Buffer, expected: AutomaticStepIdentity): boolean {
	return bytes.length === expected.sizeBytes && bytes.length <= maxAutomaticStepBytes &&
		identifyStepBytes(bytes).sha256 === expected.sha256;
}
