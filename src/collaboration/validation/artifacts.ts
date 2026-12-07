import { createHash } from "node:crypto";
import { bindingOf, type CandidateResult, type RequestSnapshot } from "../contracts.ts";
import { canonicalJson } from "../json.ts";
import { isAllowedEvidenceUrl } from "./evidence.ts";
import { automaticStepOf } from "../step-artifact.ts";
import type { Difference, ThermalConstants, ValidationManifest, ValidationReport } from "./contracts.ts";

export const maxExplanationFileBytes = 1024 * 1024;
export const maxManifestFileBytes = 8 * 1024;

export const sha256Text = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

const units = [
	["conductivityWPerMK", "W/(m·K)"],
	["densityKgPerM3", "kg/m³"],
	["specificHeatJPerKgK", "J/(kg·K)"],
] as const;

function constantLines(values: ThermalConstants): string[] {
	return units.map(([field, unit]) => `${field}: ${values[field]} ${unit}`);
}

function explainDifference(change: Difference, automatic?: ReturnType<typeof automaticStepOf>): string[] {
	switch (change.kind) {
		case "heatSourcePower": return [`Heat source ${change.heatSourceId}.powerW: ${change.before} → ${change.after} W`];
		case "boundaryTemperature": return [`Boundary ${change.boundaryId} (${change.condition}).temperatureC: ${change.before} → ${change.after} °C`];
		case "materialSlot": return [`Material slot ${change.slotId}: ${change.before} → ${change.after}`];
		case "cadRevision": return [
			`New STEP: ${change.file}`,
			`Source: ${automatic ? "Automatically received STEP" : change.source === "downloadedStep" ? "Manual import of downloaded STEP" : "Local axis-plane split"}`,
			...(automatic ? [`Shared original SHA-256: ${automatic.source.sourceSha256} (${automatic.source.sourceSizeBytes} bytes)`] : []),
			`File SHA-256: ${change.sha256} (${change.sizeBytes} bytes); declared length unit: ${change.units}`,
			...(change.sourceSha256 ? [`Original SHA-256: ${change.sourceSha256}; solid count ${change.sourceBodyCount} → ${change.bodies.length}; relative volume difference ${change.volumeRelativeDifference}`] : []),
			`Overlap check complete; ${change.testedPairs} candidate pairs tested, no positive overlaps.`,
			...change.bodies.map(body => `${body.cadName}: ${body.volumeMm3} mm³ signed volume; bounds ${body.minMm.join(", ")} to ${body.maxMm.join(", ")} mm; minimum extent ${body.thinnestMm} mm`),
			"Only rectangular solids with resolved geometry at this scope were checked. Remap all assignments and rebuild the mesh.",
		];
		case "materialConstants": return [
			`Material slot ${change.slotId}`,
			...units.map(([field, unit]) => `  ${field}: ${change.before[field]} → ${change.after[field]} ${unit}`),
		];
	}
}

// Indented literal blocks keep submitted HTML, scripts, links, images and Markdown directives inert.
function section(name: string, lines: readonly string[]): string {
	const body = (lines.length ? lines : ["None recorded."]).flatMap(line =>
		line.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/gu,
			character => JSON.stringify(character).slice(1, -1)).split("\n"));
	return `## ${name}\n\n${body.map(line => `    ${line}`).join("\n")}\n`;
}

export function renderExplanation(
	report: ValidationReport, candidate: CandidateResult, request: RequestSnapshot,
): string {
	const proposal = candidate.proposal;
	const citations = proposal.evidence.flatMap(item => {
		const locator = item.locator;
		if (locator.kind === "url") return [
			`${item.evidenceId} [${item.source}]: ${item.title}`,
			isAllowedEvidenceUrl(locator.url) ? `  Declared URL (unchecked online): ${locator.url}`
				: "  Declared URL omitted: invalid format or credentials.",
		];
		const reference = request.shared.references.find(shared => shared.referenceId === locator.referenceId);
		return [
			`${item.evidenceId} [${item.source}]: ${item.title}`,
			`  Shared reference: ${locator.referenceId}${locator.page === undefined ? "" : `, page ${locator.page}`}${locator.location === undefined ? "" : `, location ${locator.location}`}`,
			...(reference ? [`  Shared reference SHA-256: ${reference.contentHash}`] : []),
		];
	});
	const materialLines = proposal.kind === "material" ? proposal.materials.flatMap(material => {
		const { temperatureC, pressurePa, composition } = material.conditions;
		return [
			`Slot ${material.slotId}; grade or sample: ${material.gradeOrSample}`,
			...constantLines(material),
			...(temperatureC ? [`  Declared temperature range: ${temperatureC.join(" to ")} °C`] : []),
			...(pressurePa ? [`  Declared absolute pressure range: ${pressurePa.join(" to ")} Pa`] : []),
			...(composition ? [`  Declared composition: ${composition}`] : []),
			`  Evidence IDs: ${material.evidenceIds.join(", ") || "none"}`,
		];
	}) : [];
	return [
		"# ThermalSim handoff explanation\n",
		"Offline candidate validation. This record conveys no adoption, approval or solve readiness.\n",
		section("Handoff", [
			`Request: ${report.requestId}`, `Revision: ${report.requestRevision}`, `Result: ${report.resultId}`,
			`Baseline SHA-256: ${report.baseFingerprint}`, `Request SHA-256: ${report.requestContentHash}`,
			`Candidate SHA-256: ${report.candidateContentHash}`, `Candidate kind: ${report.kind}`,
			`Validator version: ${report.validatorVersion}`, `Validation status: ${report.status}`,
		]),
		section("Candidate explanation", [proposal.markdown]),
		...(proposal.kind === "material" ? [section("Submitted material constants and conditions", materialLines)] : []),
		section("Review differences", report.changes.flatMap(change => explainDifference(change, automaticStepOf(proposal)))),
		section("Validation issues", report.issues.map(issue => `[${issue.severity}] ${issue.field}: ${issue.message}`)),
		section("Declared evidence", citations),
		section("Declared assumptions", proposal.assumptions),
		section("Unresolved items reported by the submitter", proposal.unresolvedIssues),
	].join("\n");
}

export function manifestFor(
	report: ValidationReport, encodedRecord: string, explanationHash: string,
): ValidationManifest {
	return {
		...bindingOf(report),
		validatorVersion: report.validatorVersion,
		resultId: report.resultId,
		requestContentHash: report.requestContentHash,
		candidateContentHash: report.candidateContentHash,
		files: { "record.json": sha256Text(encodedRecord), "explanation.md": explanationHash },
	};
}

export function encodeManifest(manifest: ValidationManifest): string {
	return canonicalJson(manifest, maxManifestFileBytes, "VALIDATION_FAILED");
}
