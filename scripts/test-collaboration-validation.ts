import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
	bindingOf, CollaborationError, receiptOf, type DraftInput, type ErrorCode, type FingerprintBasis,
	type RequestBinding, type Receipt,
} from "../src/collaboration/contracts.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import type { Proposal, ValidationIssue, ValidationResult } from "../src/collaboration/validation/contracts.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const homeRoot = collaborationTestHome();
const projectDir = join(homeRoot, "projects", "collaboration-validation");
const taskId = "validation-task";
const context = { homeRoot, projectDir, taskId };
const thermal = join(projectDir, ".thermal");
mkdirSync(join(thermal, "sessions"), { recursive: true, mode: 0o700 });
const protectedFiles = [
	[join(thermal, "tasks.json"), "protected-task-checkpoint"],
	[join(thermal, "sessions", "task.jsonl"), "protected-session"],
	[join(homeRoot, "data", "materials.json"), "protected-material-library"],
] as const;
for (const [path, content] of protectedFiles) writeFileSync(path, content, { flag: "wx", mode: 0o600 });
const protectedInfo = protectedFiles.map(([path]) => statSync(path));

const p1 = openCollaboration(context);
const requestDir = (binding: RequestBinding) => join(thermal, "collaboration", taskId, binding.requestId);
const references = [{
	referenceId: "reference", title: "Selected test datasheet", contentHash: "a".repeat(64),
	excerpts: [{ page: 7, text: "selected excerpt one" }, { page: 7, location: "Table 2", text: "selected excerpt two" }],
}];
const solid = (conductivity: number, density: number, specificHeat: number, libraryId: string) => ({
	kind: "solid", conductivity: { kind: "isotropic", wPerMK: conductivity },
	densityKgPerM3: density, specificHeatJPerKgK: specificHeat, source: { kind: "library", libraryId },
});
const basis: FingerprintBasis = {
	draft: {
		heatSources: [{ id: "heater", powerW: 5 }, { id: "unshared", powerW: 30 }],
		boundaries: [
			{ id: "inlet", condition: { kind: "inlet", temperatureC: 25 } },
			{ id: "sink", condition: { kind: "fixedTemperature", temperatureC: 30 } },
			{ id: "outlet", condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		physics: { initialTemperatureC: 25 },
		materials: {
			plate: { ...solid(120, 2700, 900, "aluminum"), mechanical: { note: "unshared-mechanical" }, emissivity: 0.28 },
		},
		runtime: { profile: "unshared-runtime" },
	},
	relatedMaterials: { copper: solid(380, 8900, 380, "copper"), unshared: solid(138, 7180, 230, "unshared-catalog") },
	cadFiles: [{ fileId: "cad", contentHash: "b".repeat(64) }],
	modelMapping: { body: "unshared-mapping" },
	selectedReferences: references.map(({ referenceId, contentHash }) => ({ referenceId, contentHash })),
};
const originalBasis = structuredClone(basis);
const shared: DraftInput["shared"] = {
	settings: [
		{ kind: "heatSourcePower", heatSourceId: "heater", powerW: 5 },
		{ kind: "boundaryTemperature", boundaryId: "inlet", condition: "inlet", temperatureC: 25 },
		{ kind: "boundaryTemperature", boundaryId: "sink", condition: "fixedTemperature", temperatureC: 30 },
		{ kind: "materialSlot", slotId: "plate", materialId: "aluminum" },
	],
	materials: [
		{ slotId: "plate", name: "Selected alloy", conductivityWPerMK: 120, densityKgPerM3: 2700, specificHeatJPerKgK: 900 },
		{ slotId: "copper", name: "Selected copper", conductivityWPerMK: 380, densityKgPerM3: 8900, specificHeatJPerKgK: 380 },
	],
	references,
};

function publish(kind: DraftInput["kind"], current = basis, selected = shared): RequestBinding {
	const snapshot = p1.createDraft({ schemaVersion: 1, kind, instructions: "Review the isolated handoff.", shared: selected }, current);
	const binding = bindingOf(snapshot);
	p1.publish(binding, current);
	return binding;
}
let count = 0;
function submit(binding: RequestBinding, proposal: Proposal, current = basis): Receipt {
	return p1.submit({ ...binding, idempotencyKey: `test-candidate-${++count}`, proposal }, current);
}
function evaluate(binding: RequestBinding, proposal: Proposal, current = basis) {
	const { resultId } = submit(binding, proposal, current);
	return p1.validateResult(binding, resultId, current);
}
function assertIssue(result: ValidationResult, code: ValidationIssue["code"], field?: string) {
	assert.ok(result.validation.issues.some(issue => issue.code === code && (!field || issue.field.endsWith(field))),
		JSON.stringify(result.validation.issues));
}
function rejects(code: ErrorCode, operation: () => unknown) {
	assert.throws(operation, error => error instanceof CollaborationError && error.code === code);
}

const fields = { markdown: "A synthetic candidate.", evidence: [], assumptions: [], unresolvedIssues: [] };
const material: Extract<Proposal, { kind: "material" }> = {
	...fields,
	kind: "material",
	markdown: "# Submitted heading\n\n<script>alert('example')</script>\n![remote](https://example.invalid/image)\n\n```sh\nexit 1\n```",
	evidence: [
		{ evidenceId: "ref", source: "manufacturer", title: "Manufacturer datasheet", locator: { kind: "reference", referenceId: "reference", page: 7 } },
		{ evidenceId: "web", source: "inference", title: "Declared inferred estimate", locator: { kind: "url", url: "https://example.invalid/material" } },
	],
	materials: [{
		slotId: "plate", gradeOrSample: "Sample A17",
		conductivityWPerMK: 150, densityKgPerM3: 2730, specificHeatJPerKgK: 910,
		conditions: { temperatureC: [20, 40], pressurePa: [100_000, 110_000], composition: "Declared sample composition" },
		evidenceIds: ["ref", "web"],
	}],
	assumptions: ["Constant properties near room temperature."],
	unresolvedIssues: ["Final test temperature still to be agreed."],
};
const materialBinding = publish("material");
const received = submit(materialBinding, material);
assert.equal(received.status, "received");
const receivedRecord = join(requestDir(materialBinding), "0000000000000003", "record.json");
const originalRecord = readFileSync(receivedRecord);
assert.equal(p1.getValidation(materialBinding, received.resultId, basis), undefined);
const saved = p1.validateResult(materialBinding, received.resultId, basis);
assert.equal(saved.validation.status, "ready");
assert.equal(saved.validation.validatorVersion, 1);
assert.deepEqual(saved.validation.changes, [{
	kind: "materialConstants", slotId: "plate",
	before: { conductivityWPerMK: 120, densityKgPerM3: 2700, specificHeatJPerKgK: 900 },
	after: { conductivityWPerMK: 150, densityKgPerM3: 2730, specificHeatJPerKgK: 910 },
}]);
for (const warning of ["APPLICABILITY_UNVERIFIED", "ESTIMATED_EVIDENCE", "DECLARED_ASSUMPTIONS", "DECLARED_UNRESOLVED"] as const) {
	assertIssue(saved, warning);
	assert.equal(saved.validation.issues.find(issue => issue.code === warning)?.severity, "warning");
}
const commit = join(requestDir(materialBinding), "0000000000000004");
assert.deepEqual(readdirSync(commit).sort(), ["explanation.md", "manifest.json", "record.json"]);
const fileHash = (name: string) => createHash("sha256").update(readFileSync(join(commit, name))).digest("hex");
assert.deepEqual(JSON.parse(readFileSync(join(commit, "manifest.json"), "utf8")), saved.manifest);
assert.deepEqual(saved.manifest.files, { "explanation.md": fileHash("explanation.md"), "record.json": fileHash("record.json") });
assert.equal(saved.manifest.baseFingerprint, materialBinding.baseFingerprint);
assert.equal(saved.manifest.requestContentHash, p1.getHandoff(materialBinding).contentHash);
assert.equal(saved.manifest.candidateContentHash, received.contentHash);
assert.equal(saved.manifest.resultId, received.resultId);
assert.equal(saved.explanationMarkdown, readFileSync(join(commit, "explanation.md"), "utf8"));
for (const content of [
	"Sample A17", "20 to 40 °C", "100000 to 110000 Pa", "W/(m·K)", "kg/m³", "J/(kg·K)",
	"reference, page 7", "[manufacturer]", "[inference]", "unchecked online",
	"Constant properties near room temperature.", "Final test temperature still to be agreed.",
]) assert.ok(saved.explanationMarkdown.includes(content), content);
assert.match(saved.explanationMarkdown, /    <script>alert/);
const nodeTypes = new Set<string>();
function walkMarkdown(node: { type: string; children?: readonly { type: string }[] }) {
	nodeTypes.add(node.type);
	for (const child of node.children ?? []) walkMarkdown(child);
}
walkMarkdown(fromMarkdown(saved.explanationMarkdown));
for (const active of ["html", "link", "image", "definition"]) assert.ok(!nodeTypes.has(active), active);
assert.doesNotMatch(saved.explanationMarkdown, /unshared-|selected excerpt one/);
const reopened = openCollaboration(context);
assert.deepEqual(reopened.getValidation(materialBinding, received.resultId, basis), saved);
assert.deepEqual(reopened.validateResult(materialBinding, received.resultId, basis), saved);
assert.deepEqual(receiptOf(reopened.getResult(materialBinding, received.resultId)), received);
assert.deepEqual(readFileSync(receivedRecord), originalRecord);
assert.equal(readdirSync(requestDir(materialBinding)).length, 4);

const badMaterial = (override: Partial<typeof material.materials[number]>, evidence = material.evidence) =>
	evaluate(materialBinding, { ...material, evidence, materials: [{ ...material.materials[0], ...override }] });
const noEvidence = badMaterial({ evidenceIds: [] }, []);
assert.equal(noEvidence.validation.status, "needs_changes");
assertIssue(noEvidence, "INSUFFICIENT_EVIDENCE");
assertIssue(badMaterial({ evidenceIds: ["missing"] }), "UNKNOWN_EVIDENCE");
assertIssue(badMaterial({}, [{ ...material.evidence[0], locator: { kind: "reference", referenceId: "private", page: 7 } }]), "INVALID_EVIDENCE_LOCATOR");
assertIssue(badMaterial({}, [{ ...material.evidence[0], locator: { kind: "reference", referenceId: "reference", page: 8 } }]), "INVALID_EVIDENCE_LOCATOR");
assertIssue(badMaterial({}, [material.evidence[0], material.evidence[0], material.evidence[1]]), "DUPLICATE_EVIDENCE");
const invalidUrl = badMaterial({ evidenceIds: ["web"] }, [{
	...material.evidence[1], locator: { kind: "url", url: "https://synthetic-user@example.invalid/material" },
}]);
assert.equal(invalidUrl.validation.status, "needs_changes");
assertIssue(invalidUrl, "INVALID_EVIDENCE_LOCATOR");
assert.doesNotMatch(invalidUrl.explanationMarkdown, /synthetic-user/);
assertIssue(badMaterial({ conditions: {} }), "MISSING_CONDITIONS");
assertIssue(badMaterial({ conditions: { pressurePa: [-1, 10] } }), "INVALID_CONDITIONS");
assertIssue(badMaterial({ conditions: { temperatureC: [41, 20] } }), "INVALID_CONDITIONS");
const outOfRange = badMaterial({ conditions: { temperatureC: [40, 50] } });
assert.equal(outOfRange.validation.status, "needs_changes");
assertIssue(outOfRange, "OUTSIDE_APPLICABILITY");
const wrongScale = badMaterial({ densityKgPerM3: 2.73, specificHeatJPerKgK: 0.91, conductivityWPerMK: 6000 });
assert.equal(wrongScale.validation.status, "needs_changes");
assert.deepEqual(wrongScale.validation.changes, []);
for (const field of ["densityKgPerM3", "specificHeatJPerKgK", "conductivityWPerMK"]) assertIssue(wrongScale, "MATERIAL_VALUE", field);
const unusual = badMaterial({ conductivityWPerMK: 0.01, evidenceIds: ["web"] });
assert.equal(unusual.validation.status, "ready");
assertIssue(unusual, "MATERIAL_VALUE", "conductivityWPerMK");
assertIssue(unusual, "ESTIMATED_EVIDENCE");
assertIssue(badMaterial({ slotId: "outside" }), "NOT_SHARED");
for (const patch of [{ units: { density: "g/cm³" } }, { densityKgPerM3: Infinity }, { source: "user" }]) {
	rejects("VALIDATION_FAILED", () => p1.submit({
		...materialBinding, idempotencyKey: "invalid-material",
		proposal: { ...material, materials: [{ ...material.materials[0], ...patch }] },
	}, basis));
}
console.log("P2 material evidence, applicability, SI checks, inert Markdown and manifest passed");

const setupBinding = publish("setup");
const setup: Extract<Proposal, { kind: "setup" }> = { ...fields, kind: "setup", changes: [
	{ kind: "heatSourcePower", heatSourceId: "heater", powerW: 15 },
	{ kind: "boundaryTemperature", boundaryId: "inlet", condition: "inlet", temperatureC: 32 },
	{ kind: "boundaryTemperature", boundaryId: "sink", condition: "fixedTemperature", temperatureC: 27 },
	{ kind: "materialSlot", slotId: "plate", materialId: "copper" },
] };
const reviewed = evaluate(setupBinding, setup);
assert.equal(reviewed.validation.status, "ready");
assert.deepEqual(reviewed.validation.changes, [
	{ kind: "heatSourcePower", heatSourceId: "heater", unit: "W", before: 5, after: 15 },
	{ kind: "boundaryTemperature", boundaryId: "inlet", condition: "inlet", unit: "°C", before: 25, after: 32 },
	{ kind: "boundaryTemperature", boundaryId: "sink", condition: "fixedTemperature", unit: "°C", before: 30, after: 27 },
	{ kind: "materialSlot", slotId: "plate", before: "aluminum", after: "copper" },
]);
assert.match(reviewed.explanationMarkdown, /Material slot plate: aluminum → copper/);
assert.doesNotMatch(reviewed.explanationMarkdown, /unshared-|kg\/m³/);
const badSetup = (...changes: typeof setup.changes) => evaluate(setupBinding, { ...setup, changes });
for (const [change, code] of [
	[{ kind: "heatSourcePower", heatSourceId: "unshared", powerW: 8 }, "NOT_SHARED"],
	[{ kind: "heatSourcePower", heatSourceId: "heater", powerW: 0 }, "INVALID_POWER"],
	[{ kind: "boundaryTemperature", boundaryId: "inlet", condition: "inlet", temperatureC: -300 }, "INVALID_TEMPERATURE"],
	[{ kind: "boundaryTemperature", boundaryId: "inlet", condition: "fixedTemperature", temperatureC: 30 }, "NOT_SHARED"],
	[{ kind: "boundaryTemperature", boundaryId: "outlet", condition: "inlet", temperatureC: 32 }, "NOT_SHARED"],
	[{ kind: "materialSlot", slotId: "plate", materialId: "unshared" }, "NOT_SHARED"],
	[{ kind: "materialSlot", slotId: "missing", materialId: "copper" }, "NOT_SHARED"],
] as const) {
	const result = badSetup(change);
	assert.equal(result.validation.status, "needs_changes");
	assertIssue(result, code);
	assert.deepEqual(result.validation.changes, []);
}
assertIssue(badSetup(setup.changes[0], setup.changes[0]), "DUPLICATE_TARGET");
const wrongKind = evaluate(materialBinding, setup);
assert.equal(wrongKind.validation.status, "needs_changes");
assertIssue(wrongKind, "REQUEST_KIND_MISMATCH");
assertIssue(evaluate(setupBinding, material), "REQUEST_KIND_MISMATCH");
const unicode = submit(setupBinding, { ...fields, kind: "note", markdown: "Preserve \ud83d\udd27 and quote invalid UTF-16 \ud800." });
const unicodeValidation = p1.validateResult(setupBinding, unicode.resultId, basis);
assert.equal(unicodeValidation.validation.status, "ready");
assert.ok(unicodeValidation.explanationMarkdown.includes("🔧"));
assert.ok(unicodeValidation.explanationMarkdown.includes("\\ud800"));
assert.deepEqual(reopened.getValidation(setupBinding, unicode.resultId, basis), unicodeValidation);
const note = evaluate(materialBinding, { ...fields, kind: "note", markdown: "Explain the thermal assumptions." });
assert.equal(note.validation.status, "ready");
assert.deepEqual(note.validation.changes, []);
assert.match(note.explanationMarkdown, /Explain the thermal assumptions/);
for (const bad of [{ ...setup.changes[0], path: "/runtime/version" }, { ...setup.changes[0], acceptWarnings: true },
	{ kind: "remove", heatSourceId: "heater" }, { kind: "boundaryTemperature", condition: "outlet", boundaryId: "outlet", temperatureC: 20 }]) {
	rejects("VALIDATION_FAILED", () => p1.submit({
		...setupBinding, idempotencyKey: "invalid-setting", proposal: { ...setup, changes: [bad] },
	}, basis));
}
const ambiguous = { ...basis, draft: { ...basis.draft, heatSources: [{ id: "heater", powerW: 5 }, { id: "heater", powerW: 5 }] } };
const ambiguityBinding = publish("setup", ambiguous);
const ambiguity = evaluate(ambiguityBinding, { ...setup, changes: [setup.changes[0]] }, ambiguous);
assert.equal(ambiguity.validation.status, "conflict");
assertIssue(ambiguity, "AMBIGUOUS_TARGET");
const mismatched = { ...basis, draft: { ...basis.draft, heatSources: [{ id: "heater", powerW: 99 }] } };
const mismatch = evaluate(publish("setup", mismatched), { ...setup, changes: [setup.changes[0]] }, mismatched);
assert.equal(mismatch.validation.status, "conflict");
assertIssue(mismatch, "BASELINE_MISMATCH");
const variable = { ...basis, relatedMaterials: { copper: { ...solid(380, 8900, 380, "copper"), conductivity: { kind: "isotropicTable" } } } };
const unsupported = evaluate(publish("setup", variable), { ...setup, changes: [setup.changes[3]] }, variable);
assert.equal(unsupported.validation.status, "needs_changes");
assertIssue(unsupported, "UNSUPPORTED_MATERIAL");
console.log("P2 bounded setup changes, allowed kinds, duplicate targets and unsupported materials passed");

const stale = { ...basis, modelMapping: { body: "changed" } };
rejects("REVISION_CONFLICT", () => p1.getValidation(materialBinding, received.resultId, stale));
rejects("REVISION_CONFLICT", () => p1.validateResult(materialBinding, received.resultId, stale));
const revised = bindingOf(p1.revise(materialBinding, { schemaVersion: 1, kind: "material", instructions: "Updated task", shared }, stale));
rejects("REVISION_CONFLICT", () => p1.validateResult(materialBinding, received.resultId, basis));
rejects("REVISION_CONFLICT", () => p1.validateResult(revised, received.resultId, stale));
const wrongTask = openCollaboration({ ...context, taskId: "other-task" });
rejects("UNAUTHORIZED", () => wrongTask.validateResult(revised, received.resultId, stale));
rejects("NOT_SHARED", () => wrongTask.getValidationHistory(materialBinding.requestId));
p1.revoke(revised);
rejects("REVOKED", () => p1.getValidation(revised, received.resultId, stale));
rejects("REVOKED", () => p1.validateResult(revised, received.resultId, stale));
assert.deepEqual(p1.getValidationHistory(materialBinding.requestId)[0], saved);
for (const [index, [path, content]] of protectedFiles.entries()) {
	assert.equal(readFileSync(path, "utf8"), content);
	assert.equal(statSync(path).ino, protectedInfo[index].ino);
	assert.equal(statSync(path).mtimeMs, protectedInfo[index].mtimeMs);
}
assert.deepEqual(basis, originalBasis);
console.log("P2 latest task binding, historical audit, immutability and source file protection passed");
