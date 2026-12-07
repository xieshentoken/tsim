import type { RequestSnapshot } from "../contracts.ts";
import type { Evidence, ValidationIssue } from "./contracts.ts";

export function isAllowedEvidenceUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return ["https:", "http:"].includes(url.protocol) && !!url.hostname && !url.username && !url.password;
	} catch {
		return false;
	}
}

export function checkEvidence(
	request: RequestSnapshot, evidence: Evidence[], issues: ValidationIssue[],
): ReadonlySet<string> {
	const usable = new Set<string>();
	const seen = new Set<string>();
	for (const [index, item] of evidence.entries()) {
		const field = `proposal.evidence[${index}]`;
		if (seen.has(item.evidenceId)) {
			usable.delete(item.evidenceId);
			issues.push({ severity: "error", code: "DUPLICATE_EVIDENCE", field, message: "Use each evidence ID only once." });
			continue;
		}
		seen.add(item.evidenceId);
		const locator = item.locator;
		let located = false;
		if (locator.kind === "url") {
			located = isAllowedEvidenceUrl(locator.url);
		} else {
			const shared = request.shared.references.find(reference => reference.referenceId === locator.referenceId);
			if (shared) {
				const matches = shared.excerpts.filter(excerpt =>
					(locator.page === undefined || excerpt.page === locator.page) &&
					(locator.location === undefined || excerpt.location === locator.location));
				located = locator.page !== undefined || locator.location !== undefined ? matches.length > 0
					: matches.length === 1 && matches[0].page === undefined && matches[0].location === undefined;
			}
		}
		if (!located) {
			issues.push({
				severity: "error", code: "INVALID_EVIDENCE_LOCATOR", field: `${field}.locator`,
				message: locator.kind === "url" ? "Provide an HTTP(S) source URL without credentials."
					: "Cite a shared excerpt with its matching page or location when available.",
			});
		} else {
			usable.add(item.evidenceId);
			if (item.source === "typical" || item.source === "inference") {
				issues.push({
					severity: "warning", code: "ESTIMATED_EVIDENCE", field: `${field}.source`,
					message: "This citation supports a declared typical value or inference. Review the basis locally before adopting it.",
				});
			}
		}
	}
	return usable;
}
