import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TaskStore } from "../src/agent/task-store.ts";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { remoteHandoffs } from "../src/app/main/collaboration/remote.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import type { CollaborationSelection } from "../src/app/shared/collaboration.ts";
import { CollaborationError, type ErrorCode } from "../src/collaboration/contracts.ts";
import { parseToolInput, type StandardHandoffCall } from "../src/integrations/chatgpt/mcp/contracts.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const repo = resolve(import.meta.dirname, "..");
const home = homeLayout(collaborationTestHome());
ensureHome(home);
const project = "default", projectDir = join(home.projects, project);
const fixture = JSON.parse(readFileSync(join(repo, "examples/cold-plate.spec.json"), "utf8")) as SimulationSpec;
assert.equal(fixture.geometry.kind, "cad");
const cad = join(projectDir, fixture.geometry.file);
mkdirSync(dirname(cad), { recursive: true });
writeFileSync(cad, "Synthetic CAD identity");
const tasks = new TaskStore(projectDir);
const first = tasks.active.id, second = tasks.create("Independent task");
tasks.checkpoint({ draft: fixture }, first);
tasks.checkpoint({ draft: { ...fixture, title: "PRIVATE_TASK_MARKER" } }, second);
const target = { project, taskId: first }, otherTarget = { project, taskId: second };

const host = new AgentHost(home, resolveResources(false, "", repo), {
	agentEvent() {}, reviewRequest() {}, meshRequest() {}, view() {},
});
const desktop = collaborationCoordinator(host.collaboration);
const remote = remoteHandoffs(host.collaboration);
const code = (expected: ErrorCode, run: () => unknown) =>
	assert.throws(run, error => error instanceof CollaborationError && error.code === expected);
function call(name: StandardHandoffCall["name"], input: unknown = {}) {
	const parsed = parseToolInput(name, input);
	assert.ok(parsed, name);
	return parsed;
}

const fields = { markdown: "Candidate returned for review.", evidence: [], assumptions: [], unresolvedIssues: [] };
const proposal = {
	...fields,
	kind: "setup",
	changes: [{ kind: "heatSourcePower", heatSourceId: "gpuPower", powerW: 170 }],
};

try {
	await host.open(project);
	const selected = join(home.tmp, "selected.txt"), unselected = join(home.tmp, "unselected.txt");
	writeFileSync(selected, "Share this. PRIVATE_EXCERPT_TAIL");
	writeFileSync(unselected, "PRIVATE_ATTACHMENT_MARKER");
	const imports = await host.importAttachments(first, [selected, unselected]);
	assert.deepEqual(imports.errors, []);
	const reference = imports.attachments.find(item => item.name === "selected.txt")!;
	const otherReference = imports.attachments.find(item => item.name === "unselected.txt")!;
	const selection: CollaborationSelection = {
		target, kind: "setup", instructions: "Review the selected heat input.",
		settings: [{ kind: "heatSourcePower", id: "gpuPower" }], materialIds: [],
		references: [{ id: reference.id, startCharacter: 0, maxCharacters: 11 }],
	};
	const publish = (input = selection) => desktop.publish(desktop.preview(input).id);
	const binding = publish(), unrelated = publish({ ...selection, instructions: "UNSHARED_HANDOFF_MARKER" });
	const grant = remote.grant(target, binding);
	assert.equal(parseToolInput("list_handoffs", { project }), undefined);
	assert.equal(parseToolInput("get_handoff", { ...binding, path: cad }), undefined);
	assert.equal(parseToolInput("submit_material_proposal", { ...binding, idempotencyKey: "wrong-tool", proposal }), undefined);
	assert.equal(parseToolInput("get_handoff", { ...binding, schemaVersion: "1" }), undefined);
	assert.deepEqual(grant.dispatch(call("list_handoffs")), {
		handoffs: [{ binding, kind: "setup", createdAt: desktop.details(target, binding.requestId).snapshot.createdAt }],
	});
	const handoff = grant.dispatch(call("get_handoff", binding));
	assert.ok(handoff && "shared" in handoff);
	assert.deepEqual(handoff.shared.settings, [{ kind: "heatSourcePower", heatSourceId: "gpuPower", powerW: 150 }]);
	assert.equal(handoff.shared.references[0].excerptCount, 1);
	assert.doesNotMatch(JSON.stringify(handoff), /PRIVATE_|UNSHARED_HANDOFF_MARKER|Share this|unselected\.txt|assembly\.step|\/private\//);
	const excerpt = grant.dispatch(call("read_handoff_reference", { ...binding, referenceId: reference.id, excerptIndex: 0 }));
	assert.ok(excerpt && "text" in excerpt);
	assert.equal(excerpt.text, "Share this.");
	code("NOT_SHARED", () => grant.dispatch(call("read_handoff_reference", { ...binding, referenceId: otherReference.id, excerptIndex: 0 })));
	code("NOT_SHARED", () => grant.dispatch(call("get_handoff", unrelated)));
	code("REVISION_CONFLICT", () => grant.dispatch(call("get_handoff", { ...binding, baseFingerprint: "0".repeat(64) })));
	code("NOT_SHARED", () => grant.dispatch(call("get_handoff_result", { ...binding, resultId: randomUUID() })));

	// An in-flight request that never gets a response can retry its durable submission after reconnecting.
	await host.taskAction({ kind: "switch", id: second });
	const noShares = { settings: [], materials: [], references: [] };
	const independentDraft = host.collaboration.basis(otherTarget, noShares).draft;
	const submit = { ...binding, idempotencyKey: "setup-from-chatgpt", proposal };
	const cancelled = new AbortController();
	cancelled.abort();
	code("REVOKED", () => grant.dispatch(call("submit_setup_proposal", submit), { signal: cancelled.signal }));
	assert.equal(desktop.details(target, binding.requestId).candidates.length, 0);
	const lost = grant.dispatch(call("submit_setup_proposal", submit));
	assert.ok(lost && "receipt" in lost);
	assert.equal(lost.validationStatus, "ready");
	grant.revoke();
	code("REVOKED", () => grant.dispatch(call("submit_setup_proposal", submit)));
	const reconnected = remote.grant(target, binding);
	assert.deepEqual(reconnected.dispatch(call("submit_setup_proposal", submit)), lost);
	code("IDEMPOTENCY_CONFLICT", () => reconnected.dispatch(call("submit_setup_proposal", {
		...submit, proposal: { ...proposal, markdown: "Different explanation." },
	})));
	assert.equal(desktop.details(target, binding.requestId).candidates.length, 1);
	assert.equal(host.tasks().activeId, second);
	assert.deepEqual(host.collaboration.basis(otherTarget, noShares).draft, independentDraft);
	assert.deepEqual(host.history(), []);

	const note = reconnected.dispatch(call("submit_handoff_note", {
		...binding, idempotencyKey: "note-from-chatgpt", proposal: { ...fields, kind: "note" },
	}));
	assert.ok(note && "receipt" in note);
	assert.equal(note.validationStatus, "ready");
	const result = call("get_handoff_result", { ...binding, resultId: lost.receipt.resultId });
	assert.match(JSON.stringify(reconnected.dispatch(result)), /"adoptionStatus":"not_adopted","continuationStatus":"not_requested"/);
	await host.taskAction({ kind: "archive", id: first, archived: true });
	code("TARGET_INACTIVE", () => reconnected.dispatch(result));
	assert.deepEqual(reconnected.dispatch(call("list_handoffs")), { handoffs: [] });
	await host.taskAction({ kind: "archive", id: first, archived: false });
	await host.taskAction({ kind: "delete", id: first });
	code("TARGET_INACTIVE", () => reconnected.dispatch(call("submit_setup_proposal", submit)));
	await host.taskAction({ kind: "restoreDeleted", id: first });
	await host.taskAction({ kind: "switch", id: first });
	assert.equal(desktop.adopt(target, binding, lost.receipt.resultId, false), "applied");
	assert.match(JSON.stringify(reconnected.dispatch(result)), /"adoptionStatus":"applied","continuationStatus":"not_requested"/);
	code("REVISION_CONFLICT", () => reconnected.dispatch(call("get_handoff", binding)));
	code("REVISION_CONFLICT", () => reconnected.dispatch(call("get_handoff_result", { ...binding, resultId: note.receipt.resultId })));
	const revision = publish({ ...selection, revise: binding });
	code("REVISION_CONFLICT", () => reconnected.dispatch(result));
	const revisedGrant = remote.grant(target, revision);
	desktop.revoke(target, revision);
	code("REVOKED", () => revisedGrant.dispatch(call("get_handoff", revision)));

	const materialBinding = publish({ ...selection, kind: "material", settings: [], materialIds: ["copper"] });
	const materialGrant = remote.grant(target, materialBinding);
	const material = materialGrant.dispatch(call("submit_material_proposal", {
		...materialBinding, idempotencyKey: "material-chatgpt", proposal: {
			...fields, kind: "material",
			materials: [{
				slotId: "unshared-slot", gradeOrSample: "Example copper", conductivityWPerMK: 390,
				densityKgPerM3: 8930, specificHeatJPerKgK: 390, conditions: {}, evidenceIds: [],
			}],
		},
	}));
	assert.ok(material && "receipt" in material);
	assert.equal(material.validationStatus, "needs_changes");
	assert.ok(material.issues.some(issue => issue.code === "NOT_SHARED"));
	writeFileSync(cad, "Changed CAD identity");
	code("REVISION_CONFLICT", () => materialGrant.dispatch(call("get_handoff", materialBinding)));
	assert.throws(() => remote.grant(target, materialBinding), error => error instanceof CollaborationError && error.code === "REVISION_CONFLICT");
	console.log("ok scoped remote handoffs, durable retry, inactive delivery, local-only adoption, revoke and stale basis");
} finally {
	await host.dispose();
}
