/** End-to-end local collaboration, with real AgentHost, attachments, TaskStore and sidecar. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { collaborationSession } from "../src/app/main/collaboration/session.ts";
import { chatGPTConnection } from "../src/app/main/collaboration/connection.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import type { CollaborationSelection } from "../src/app/shared/collaboration.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { CollaborationError, type RequestBinding } from "../src/collaboration/contracts.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import type { Proposal } from "../src/collaboration/validation/contracts.ts";
import type { CommitStep } from "../src/collaboration/sidecar-fs.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import { SolidMaterial } from "../src/spec/schema.ts";
import { Value } from "typebox/value";

const repo = resolve(import.meta.dirname, "..");
const home = homeLayout(collaborationTestHome());
ensureHome(home);
const project = "default", projectDir = join(home.projects, project);
const fixture = JSON.parse(readFileSync(join(repo, "examples/cold-plate.spec.json"), "utf8"));
const cad = join(projectDir, fixture.geometry.file);
mkdirSync(join(projectDir, "cad"), { recursive: true });
writeFileSync(cad, "Synthetic CAD input; no geometry worker required.");
const caseDir = join(projectDir, "cases", "preserved");
mkdirSync(caseDir, { recursive: true });
const caseFile = join(caseDir, "result.txt");
writeFileSync(caseFile, "Preserve this existing result.");
fixture.materials.copper.emissivity = 0.28;
fixture.materials.donor = { ...fixture.materials.copper, name: "Synthetic donor", conductivity: { kind: "isotropic", wPerMK: 390 }, emissivity: 0.36 };
const store = new TaskStore(projectDir);
const first = store.active.id;
const second = store.create("Independent task");
store.rename(first, "Collaborating task");
store.checkpoint({ draft: fixture, caseDir, runId: "preserved@1" }, first);
store.checkpoint({ draft: { ...fixture, title: "Independent original" } }, second);
const transcriptPath = store.manager(first).getSessionFile()!;
const originalTranscript = readFileSync(transcriptPath, "utf8");
const originalLibrary = join(home.data, "materials.json");
const originalLibraryContents = '{"materials":[],"version":1}';
writeFileSync(originalLibrary, originalLibraryContents, { flag: "wx" });

const target = { project, taskId: first }, other = { project, taskId: second };
const makeHost = () => new AgentHost(home, resolveResources(false, "", repo), {
	agentEvent() {}, reviewRequest() {}, meshRequest() {}, view() {},
});
let host = makeHost();
await host.open(project);
let desktop = collaborationCoordinator(host.collaboration);
const selection: CollaborationSelection = {
	target, kind: "setup", instructions: "Review only the selected heat input.",
	settings: [{ kind: "heatSourcePower", id: "gpuPower" }], materialIds: [], references: [],
};
const setup = (powerW: number, assumptions: string[] = []): Proposal => ({
	kind: "setup", markdown: "Candidate setup explanation.", assumptions, evidence: [], unresolvedIssues: [],
	changes: [{ kind: "heatSourcePower", heatSourceId: "gpuPower", powerW }],
});
let sequence = 0;
function submit(binding: RequestBinding, proposal: Proposal, to = target) {
	const { context } = host.collaboration.resolve(to);
	const service = openCollaboration(context);
	const request = service.getHistory(binding.requestId).snapshots.at(-1)!;
	return service.submit({ ...binding, idempotencyKey: `synthetic-test-${++sequence}`, proposal },
		host.collaboration.basis(to, request.shared)).resultId;
}
const publish = (choose: CollaborationSelection = selection) => desktop.publish(desktop.preview(choose).id);
const get = (id = first) => new TaskStore(projectDir).get(id);
const power = (id = first) => (get(id).draft?.heatSources as Array<{ powerW: number }>)[0].powerW;

try {
	// The browser destination still works without a tunnel or any runtime credentials.
	const opened: string[] = [];
	const offlineTransport = () => chatGPTConnection({
		startChild() { throw new Error("No process should start without an OAuth configuration."); },
		authorize() { throw new Error("No OAuth discovery should run."); },
		grant() { throw new Error("No handoff should be granted."); },
	});
	const session = collaborationSession(home.root, async url => { opened.push(url); }, offlineTransport());
	assert.deepEqual(session.state(), { status: "unconfigured" });
	assert.throws(() => session.connect(undefined), /Configure/);
	for (const conversationUrl of [
		"https://chatgpt.com.evil/c/12345678-0000-0000-0000-000000000000",
		"https://chatgpt.com/c/12345678-0000-0000-0000-000000000000?token=test",
		"https://chatgpt.com/c/12345678-0000-0000-0000-000000000000\n",
		"file:///tmp/example",
	]) assert.throws(() => session.configure({ destination: "conversation", conversationUrl }), /conversation URL/);
	const url = "https://chatgpt.com/c/12345678-0000-0000-0000-000000000000";
	assert.equal((await session.configure({ destination: "conversation", conversationUrl: url })).status, "disconnected");
	assert.throws(() => session.connect(undefined), /tunnel and OAuth/);
	await session.openChatGPT();
	assert.deepEqual(opened, [url]);
	assert.equal((await session.disconnect()).status, "disconnected");
	await session.dispose();
	assert.deepEqual(collaborationSession(home.root, async () => {}, offlineTransport()).state(), {
		config: { destination: "conversation", conversationUrl: url }, status: "disconnected",
	});
	assert.equal(host.tasks().activeId, first);
	assert.deepEqual(host.history(), []);
	console.log("ok offline configuration, official URL allowlist, restart stays disconnected and host state preserved");

	const chosen = join(home.tmp, "selected.txt"), secret = join(home.tmp, "unselected.txt");
	writeFileSync(chosen, "PUBLIC portion. Unshared tail.");
	writeFileSync(secret, "PRIVATE_ATTACHMENT_MARKER");
	const imported = await host.importAttachments(first, [chosen, secret]);
	assert.deepEqual(imported.errors, []);
	const attachment = imported.attachments.find(item => item.name === "selected.txt")!;
	const preview = desktop.preview({
		...selection, references: [{ id: attachment.id, startCharacter: 0, maxCharacters: 6 }],
	});
	assert.deepEqual(preview.draft.shared.settings, [{ kind: "heatSourcePower", heatSourceId: "gpuPower", powerW: 150 }]);
	assert.equal(preview.draft.shared.references[0].excerpts[0].text, "PUBLIC");
	assert.doesNotMatch(JSON.stringify(preview), /Unshared tail|PRIVATE_ATTACHMENT_MARKER|unselected\.txt|assembly\.step|Copper/);
	assert.equal(desktop.list(target).requests.length, 0, "preview alone does not publish");
	const binding = desktop.publish(preview.id);
	assert.throws(() => desktop.publish(preview.id), /Preview/);
	assert.match(desktop.instructions(target, binding), new RegExp(binding.requestId));
	const result = submit(binding, setup(170, ["Synthetic operating condition for manual review."]));
	const review = await desktop.validate(target, binding, result);
	assert.equal(review.validation.status, "ready");
	assert.ok(review.validation.issues.some(issue => issue.severity === "warning"));
	assert.match(review.explanationMarkdown, /Synthetic operating condition/);
	assert.throws(() => desktop.adopt(target, binding, result, false), /Review the warnings/);

	const switching = host.taskAction({ kind: "switch", id: second });
	assert.throws(() => desktop.adopt(target, binding, result, true), error => error instanceof CollaborationError && error.code === "HOST_BUSY");
	await switching;
	assert.throws(() => desktop.adopt(other, binding, result, true));
	assert.equal(desktop.details(target, binding.requestId).targetState, "inactive");
	await host.taskAction({ kind: "archive", id: first, archived: true });
	assert.equal(desktop.details(target, binding.requestId).targetState, "archived");
	assert.throws(() => desktop.adopt(target, binding, result, true));
	await host.taskAction({ kind: "archive", id: first, archived: false });
	await host.taskAction({ kind: "delete", id: first });
	assert.equal(desktop.details(target, binding.requestId).targetState, "deleted");
	assert.throws(() => desktop.adopt(target, binding, result, true));
	await host.taskAction({ kind: "restoreDeleted", id: first });
	await host.taskAction({ kind: "switch", id: first });

	writeFileSync(cad, "Changed synthetic CAD content.");
	assert.match(desktop.details(target, binding.requestId).blockedReason!, /changed/);
	assert.throws(() => desktop.adopt(target, binding, result, true));
	const revised = publish({ ...selection, revise: binding });
	assert.equal(revised.requestId, binding.requestId);
	assert.equal(revised.requestRevision, 2);
	assert.throws(() => desktop.adopt(target, binding, result, true));
	assert.equal(desktop.details(target, binding.requestId).revisions.length, 2);
	const rejected = submit(revised, setup(200));
	desktop.reject(target, revised, rejected);
	desktop.reject(target, revised, rejected);
	assert.equal(desktop.result(target, revised.requestId, rejected).decision, "rejected");
	assert.throws(() => desktop.adopt(target, revised, rejected, true), /rejected/);
	const revoked = submit(revised, setup(210));
	desktop.revoke(target, revised);
	assert.equal(desktop.details(target, revised.requestId).request.status, "cancelled");
	await assert.rejects(async () => desktop.validate(target, revised, revoked));
	assert.throws(() => desktop.adopt(target, revised, revoked, true));
	assert.equal(power(), 150);
	assert.equal(power(second), 150);
	console.log("ok explicit excerpt, frozen preview, two tasks, switching guard, archive/delete, CAD conflict, revision, rejection and revocation");

	const replace = publish({ ...selection, settings: [{ kind: "materialSlot", id: "copper" }], materialIds: ["donor"] });
	const replacement = submit(replace, {
		kind: "setup", markdown: "Use the donor's thermal constants.", evidence: [], assumptions: [], unresolvedIssues: [],
		changes: [{ kind: "materialSlot", slotId: "copper", materialId: "donor" }],
	});
	assert.equal((await desktop.validate(target, replace, replacement)).validation.status, "ready");
	assert.match(desktop.result(target, replace.requestId, replacement).adoptionBlockedReason!, /mechanical properties or emissivity/);
	assert.throws(() => desktop.adopt(target, replace, replacement, true), /mechanical properties or emissivity/);

	const material = publish({ ...selection, kind: "material", settings: [], materialIds: ["copper"] });
	const newMaterial = submit(material, {
		kind: "material", markdown: "Unverified synthetic material values for review.",
		assumptions: ["Synthetic evidence"], unresolvedIssues: [],
		evidence: [{ evidenceId: "source", source: "inference", title: "Synthetic example", locator: { kind: "url", url: "https://example.test/source" } }],
		materials: [{ slotId: "copper", gradeOrSample: "Synthetic sample", conductivityWPerMK: 390, densityKgPerM3: 8940,
			specificHeatJPerKgK: 385, conditions: { temperatureC: [0, 100] }, evidenceIds: ["source"] }],
	});
	assert.equal((await desktop.validate(target, material, newMaterial)).validation.status, "ready");
	const transcriptBeforeAdoption = readFileSync(transcriptPath, "utf8");
	assert.ok(transcriptBeforeAdoption.startsWith(originalTranscript));
	assert.equal(desktop.adopt(target, material, newMaterial, true), "applied");
	assert.match(desktop.details(target, material.requestId).blockedReason!, /This revision was adopted/);
	const savedMaterial = (get().draft?.materials as Record<string, unknown>).copper;
	assert.ok(Value.Check(SolidMaterial, savedMaterial));
	assert.equal(savedMaterial.emissivity, 0.28);
	assert.deepEqual(savedMaterial.source, { kind: "collaboration", resultId: newMaterial, retainedSource: fixture.materials.copper.source });
	assert.deepEqual(savedMaterial.conductivity, { kind: "isotropic", wPerMK: 390 });
	assert.deepEqual(get().draft?.runtime, fixture.runtime);
	assert.deepEqual(get().draft?.geometry, fixture.geometry);
	assert.equal(get().runId, "preserved@1");
	assert.equal(get().caseDir, "cases/preserved");
	assert.equal(readFileSync(caseFile, "utf8"), "Preserve this existing result.");
	assert.equal(readFileSync(transcriptPath, "utf8"), transcriptBeforeAdoption);
	assert.equal(readFileSync(originalLibrary, "utf8"), originalLibraryContents);
	const persisted = readFileSync(join(projectDir, ".thermal", "tasks.json"), "utf8");
	assert.equal(desktop.adopt(target, material, newMaterial, true), "applied");
	assert.equal(readFileSync(join(projectDir, ".thermal", "tasks.json"), "utf8"), persisted);
	console.log("ok material provenance, retained emissivity, host precheck, case/library/transcript preservation and idempotent adoption");

	// The hooks interrupt real sidecar writes at selected boundaries; they are not exposed over IPC.
	async function interrupt(powerW: number, at: CommitStep, commitIndex: number, expected: "applied" | "uncertain") {
		const binding = publish(), id = submit(binding, setup(powerW));
		await desktop.validate(target, binding, id);
		let writes = 0;
		let checkedPending = false;
		const interrupted = collaborationCoordinator(host.collaboration, { onCommit: step => {
			if (step === "committed" && !checkedPending) {
				const service = openCollaboration(host.collaboration.resolve(target).context);
				assert.throws(() => service.revoke(binding), error => error instanceof CollaborationError && error.code === "HOST_BUSY");
				checkedPending = true;
			}
			if (step === at && ++writes === commitIndex) throw new Error("simulated local interruption");
		} });
		assert.throws(() => interrupted.adopt(target, binding, id, true));
		assert.equal(checkedPending, true);
		assert.equal(power(), expected === "applied" ? powerW : 150);
		await host.dispose();
		host = makeHost();
		await host.open(project);
		desktop = collaborationCoordinator(host.collaboration);
		assert.equal(desktop.result(target, binding.requestId, id).decision, expected);
		assert.equal(desktop.adopt(target, binding, id, true), expected);
	}
	await interrupt(180, "committed", 1, "uncertain");
	await interrupt(190, "before-rename", 2, "applied");
	assert.equal(power(), 190);
	assert.equal(power(second), 150);
	console.log("ok interrupted intent without checkpoint stays uncertain; saved checkpoint restores receipt without replay");
} finally {
	await host.dispose();
}
