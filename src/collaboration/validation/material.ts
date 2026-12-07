import type { FingerprintBasis, RequestSnapshot } from "../contracts.ts";
import type { Difference, Proposal, ValidationIssue } from "./contracts.ts";
import { checkConstants, constantsOf, draftConstants, entry, object, sameConstants, scopedTarget } from "./targets.ts";

type MaterialProposal = Extract<Proposal, { kind: "material" }>;

export function checkMaterials(
	request: RequestSnapshot, proposal: MaterialProposal, basis: FingerprintBasis, usableEvidence: ReadonlySet<string>,
	issues: ValidationIssue[], changes: Difference[],
): void {
	const declaredEvidence = new Set(proposal.evidence.map(item => item.evidenceId));
	const seen = new Set<string>();
	const initialC = object(basis.draft.physics)?.initialTemperatureC;
	for (const [index, material] of proposal.materials.entries()) {
		const field = `proposal.materials[${index}]`;
		if (seen.has(material.slotId)) {
			issues.push({ severity: "error", code: "DUPLICATE_TARGET", field, message: "Submit one set of constants per material slot." });
			continue;
		}
		seen.add(material.slotId);
		const beforeIssues = issues.length;
		const shared = scopedTarget(request.shared.materials.filter(item => item.slotId === material.slotId), `${field}.slotId`, issues, "shared");
		const current = shared && entry(basis.draft.materials, material.slotId);
		const previous = draftConstants(current);
		if (shared && !previous) {
			issues.push({
				severity: "conflict", code: "UNSUPPORTED_MATERIAL", field: `${field}.slotId`,
				message: "The existing draft slot must contain a solid with isotropic constant thermal properties.",
			});
		} else if (shared && previous && !sameConstants(previous, shared)) {
			issues.push({
				severity: "conflict", code: "BASELINE_MISMATCH", field: `${field}.slotId`,
				message: "The draft slot values do not match the frozen shared material constants.",
			});
		}

		const { temperatureC, pressurePa, composition } = material.conditions;
		if (!temperatureC && !pressurePa && composition === undefined) {
			issues.push({
				severity: "error", code: "MISSING_CONDITIONS", field: `${field}.conditions`,
				message: "State the reported applicability conditions: temperature, pressure, or composition.",
			});
		} else if ((temperatureC && (temperatureC[0] < -273.15 || temperatureC[0] > temperatureC[1])) ||
			(pressurePa && (pressurePa[0] < 0 || pressurePa[0] > pressurePa[1]))) {
			issues.push({
				severity: "error", code: "INVALID_CONDITIONS", field: `${field}.conditions`,
				message: "Use ordered ranges in °C (at or above absolute zero) and Pa (nonnegative absolute pressure).",
			});
		} else if (temperatureC && typeof initialC === "number" &&
			(initialC < temperatureC[0] || initialC > temperatureC[1])) {
			issues.push({
				severity: "error", code: "OUTSIDE_APPLICABILITY", field: `${field}.conditions.temperatureC`,
				message: "The draft initial temperature is outside the declared temperature range.",
			});
		} else {
			issues.push({
				severity: "warning", code: "APPLICABILITY_UNVERIFIED", field: `${field}.conditions`,
				message: "The declared conditions are recorded. Review coverage of the actual task operating range locally.",
			});
		}

		if (material.evidenceIds.some(id => !declaredEvidence.has(id))) {
			issues.push({
				severity: "error", code: "UNKNOWN_EVIDENCE", field: `${field}.evidenceIds`,
				message: "Every evidence ID must refer to a declared source in this proposal.",
			});
		}
		if (!material.evidenceIds.some(id => usableEvidence.has(id))) {
			issues.push({
				severity: "error", code: "INSUFFICIENT_EVIDENCE", field: `${field}.evidenceIds`,
				message: "Link the proposed constants to at least one locatable source.",
			});
		}
		const proposed = constantsOf(material);
		checkConstants(proposed, field, issues);
		if (shared && previous && !sameConstants(previous, proposed) &&
			issues.slice(beforeIssues).every(issue => issue.severity === "warning")) {
			changes.push({ kind: "materialConstants", slotId: material.slotId, before: previous, after: proposed });
		}
	}
}
