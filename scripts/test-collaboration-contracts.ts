import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Value } from "typebox/value";
import {
	CollaborationError, bindingOf, candidateResult, candidateSubmission, collaborationError,
	draftInput, maxExplanationBytes, maxJsonBytes, receipt, requestSnapshot, type ErrorCode,
} from "../src/collaboration/contracts.ts";
import { canonicalJson } from "../src/collaboration/json.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const homeRoot = collaborationTestHome();
const projectDir = join(homeRoot, "projects", "contracts");
mkdirSync(projectDir, { recursive: true });
const service = openCollaboration({ homeRoot, projectDir, taskId: "contract-task" });
const basis = { draft: {}, relatedMaterials: {}, cadFiles: [], modelMapping: {}, selectedReferences: [] };
const input = { schemaVersion: 1, kind: "material", instructions: "Synthetic material requirements", shared: { settings: [], materials: [], references: [] } };
const fails = (operation: () => unknown, code: ErrorCode = "VALIDATION_FAILED") => {
	assert.throws(operation, (error: unknown) => {
		assert.ok(error instanceof CollaborationError);
		assert.equal(error.code, code);
		assert.ok(Value.Check(collaborationError, error.toJSON()));
		return true;
	});
};

assert.ok(Value.Check(draftInput, input));
fails(() => service.createDraft({ ...input, schemaVersion: 2 }, basis));
fails(() => service.createDraft({ ...input, requestId: "assigned-by-service" }, basis));
fails(() => service.createDraft({ ...input, shared: { ...input.shared, absolutePath: "/path" } }, basis));
fails(() => service.createDraft({ ...input, shared: { ...input.shared, references: [{
	referenceId: "sheet", title: "Synthetic", contentHash: "a".repeat(64), excerpts: [{ text: "x".repeat(20_001) }],
}] } }, { ...basis, selectedReferences: [{ referenceId: "sheet", contentHash: "a".repeat(64) }] }));
fails(() => service.createDraft(input, { ...basis, selectedReferences: [{ referenceId: "unselected", contentHash: "f".repeat(64) }] }));

const circular: Record<string, unknown> = {};
circular.self = circular;
let nested: unknown = {};
for (let depth = 0; depth < 30; depth++) nested = { nested };
const withGetter = { get forbidden(): string { throw new Error("must not evaluate getter"); } };
const proxy = new Proxy({}, { ownKeys: () => { throw new Error("must not evaluate proxy trap"); } });
for (const invalid of [undefined, NaN, Infinity, new Date(), 1n, Symbol(), () => 1, circular, nested, Array(2), withGetter, proxy, JSON.parse('{"__proto__":1}')]) {
	fails(() => service.createDraft(input, { ...basis, draft: { invalid } }));
}
fails(() => service.createDraft(input, { ...basis, draft: { huge: "界".repeat(maxJsonBytes) } }));
assert.equal(canonicalJson({ z: [1, true, null], a: "A" }, maxJsonBytes, "VALIDATION_FAILED"), '{"a":"A","z":[1,true,null]}');
assert.equal(Buffer.byteLength(canonicalJson("x".repeat(maxJsonBytes - 2), maxJsonBytes, "VALIDATION_FAILED")), maxJsonBytes);
fails(() => canonicalJson("x".repeat(maxJsonBytes - 1), maxJsonBytes, "VALIDATION_FAILED"));

const draft = service.createDraft(input, basis);
assert.ok(Value.Check(requestSnapshot, draft));
const binding = bindingOf(draft);
service.publish(binding, basis);
const common = { markdown: "Synthetic candidate", evidence: [], assumptions: [], unresolvedIssues: [] };
const material = {
	slotId: "plate", gradeOrSample: "synthetic",
	conductivityWPerMK: -1, densityKgPerM3: 200, specificHeatJPerKgK: 300,
	conditions: { temperatureC: [20, 50] }, evidenceIds: [],
};
const submission = { ...binding, idempotencyKey: "material-001", proposal: { ...common, kind: "material", materials: [material] } };
assert.ok(Value.Check(candidateSubmission, submission));
fails(() => service.submit({ ...submission, resultId: "supplied-by-caller" }, basis));
fails(() => service.submit({ ...submission, proposal: { ...submission.proposal, confirmed: true } }, basis));
fails(() => service.submit({ ...submission, proposal: { ...submission.proposal, materials: [{ ...material, densityKgPerM3: "200" }] } }, basis));
fails(() => service.submit({ ...submission, proposal: { ...submission.proposal, materials: [{ ...material, curves: [] }] } }, basis));
fails(() => service.submit({ ...submission, proposal: { ...submission.proposal, markdown: "界".repeat(maxExplanationBytes / 2) } }, basis));
fails(() => service.submit({ ...submission, proposal: { ...common, kind: "setup", changes: [{ kind: "patch", path: "/confirmed", value: true }] } }, basis));
fails(() => service.submit({ ...submission, proposal: { ...common, kind: "note", evidence: [{
	evidenceId: "e1", source: "model", title: "Synthetic", locator: { kind: "url", url: "https://example.test" },
}] } }, basis));
const saved = service.submit(submission, basis);
assert.ok(Value.Check(receipt, saved));
assert.equal(saved.status, "received");
const candidate = service.getResult(binding, saved.resultId);
assert.ok(Value.Check(candidateResult, candidate));
assert.deepEqual(candidate.proposal, submission.proposal);
assert.ok(Value.Check(candidateSubmission, { ...submission, proposal: {
	...common,
	kind: "setup",
	changes: [
		{ kind: "heatSourcePower", heatSourceId: "heater", powerW: 9 },
		{ kind: "boundaryTemperature", boundaryId: "input", condition: "inlet", temperatureC: 20 },
		{ kind: "materialSlot", slotId: "plate", materialId: "aluminum" },
	],
} }));
console.log("ok strict snapshots, candidates, receipts and errors; bounded JSON; structure-only material and settings");
