import { bindingOf, type CandidateResult, type FingerprintBasis, type RequestSnapshot } from "../contracts.ts";
import { statusOf, validatorVersion, type Difference, type ValidationIssue, type ValidationReport } from "./contracts.ts";
import { checkEvidence } from "./evidence.ts";
import { checkMaterials } from "./material.ts";
import { checkSettings } from "./setup.ts";
import type { CadRevision } from "../cad.ts";

/** Evaluate only proposed fields against the frozen sharing scope and the matched local basis. */
export function evaluateCandidate(
	request: RequestSnapshot, candidate: CandidateResult, currentBasis: FingerprintBasis, cad?: CadRevision,
): ValidationReport {
	const issues: ValidationIssue[] = [];
	const changes: Difference[] = [];
	const proposal = candidate.proposal;
	const usableEvidence = checkEvidence(request, proposal.evidence, issues);
	if (proposal.assumptions.length) issues.push({
		severity: "warning", code: "DECLARED_ASSUMPTIONS", field: "proposal.assumptions",
		message: "Review the submitter's declared assumptions in the explanation.",
	});
	if (proposal.unresolvedIssues.length) issues.push({
		severity: "warning", code: "DECLARED_UNRESOLVED", field: "proposal.unresolvedIssues",
		message: "Review the submitter's unresolved items in the explanation before taking any next action.",
	});
	if (proposal.kind !== "note" && proposal.kind !== request.kind) {
		issues.push({
			severity: "error", code: "REQUEST_KIND_MISMATCH", field: "proposal.kind",
			message: "Parameter changes must match the published handoff kind. A note can answer any handoff.",
		});
	} else if (proposal.kind === "material") {
		checkMaterials(request, proposal, currentBasis, usableEvidence, issues, changes);
	} else if (proposal.kind === "setup") {
		checkSettings(request, proposal, currentBasis, issues, changes);
	} else if (proposal.kind === "cad" && cad) {
		changes.push(cad);
		issues.push({ severity: "warning", code: "CAD_LOCAL_REVIEW", field: "proposal.cad",
			message: "Review the new dimensions and units. Set fresh material, boundary, contact and heat source assignments before adoption. A new mesh and simulation review are required." });
	}

	const status = statusOf(issues);
	return {
		...bindingOf(candidate),
		validatorVersion,
		resultId: candidate.resultId,
		requestContentHash: request.contentHash,
		candidateContentHash: candidate.contentHash,
		kind: proposal.kind,
		status,
		changes: status === "ready" ? changes : [],
		issues,
	};
}
