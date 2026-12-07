import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProjectState } from "../src/agent/project-state.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { browserStepHost } from "../src/app/main/collaboration/browser-step.ts";
import { receiveBrowserStep } from "../src/app/main/collaboration/browser-step-return.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { CollaborationHost } from "../src/app/main/collaboration/host.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { bindingOf } from "../src/collaboration/contracts.ts";
import { browserStepLifetimeMs } from "../src/collaboration/browser-step.ts";
import { inspectBrowserStepFile } from "../src/engine/cad/browser-candidate-file.ts";
import { parseToolInput } from "../src/integrations/chatgpt/mcp/contracts.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const home = collaborationTestHome();
const project = "browser-step-flow";
const projectDir = join(home, "projects", project);
const file = "cad/source.step";
mkdirSync(join(projectDir, "cad"), { recursive: true });
const source = readFileSync("scripts/fixtures/collaboration/p6-source-plate.step");
const revised = readFileSync("scripts/fixtures/collaboration/p6-plate-20mm-planar.step");
writeFileSync(join(projectDir, file), source);
const identity = (bytes: Buffer) => ({ sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
const state = new ProjectState(projectDir, "v2512");
state.draft.geometry = { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: false, bodies: [] };
const tasks = new TaskStore(projectDir);
tasks.checkpoint({ draft: state.draft });
const target = { project, taskId: tasks.active.id };
const host = new CollaborationHost(home, () => ({ project, state, tasks }), () => false);
const coordinator = collaborationCoordinator(host);
const draft = host.proposeBrowserStep(target, "Make a separate revised STEP.");
assert.deepEqual(host.proposeBrowserStep(target, "Make a separate revised STEP."), draft);
const binding = coordinator.publishSavedDraft(target, bindingOf(coordinator.details(target, draft.requestId).snapshot));
const service = openCollaboration(host.resolve(target).context);
const conversation = { url: "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001", profile: "Default", confirmed: true };
const grant = new AbortController();
const access = { signal: new AbortController().signal, grant: grant.signal, expiresAt: Date.now() + 60_000, async reauthorize() { return true; } };
async function until(test: () => boolean) {
	const timeout = AbortSignal.timeout(3000);
	while (!test()) await delay(10, undefined, { signal: timeout });
}

const fresh = browserStepHost(host, () => true, async (_job, path, _instructions, _signal, beforeUpload, check) => {
	check();
	assert.deepEqual(identity(readFileSync(path)), identity(source));
	beforeUpload();
});
const older = host.proposeBrowserStep(target, "Expired synthetic handoff.");
const olderBinding = coordinator.publishSavedDraft(target, bindingOf(coordinator.details(target, older.requestId).snapshot));
const oldTime = Date.now() - browserStepLifetimeMs - 1000;
service.recordBrowserStep(olderBinding, { kind: "browser_prepared", binding: olderBinding, nonce: "e".repeat(24), at: oldTime,
	expiresAt: oldTime + browserStepLifetimeMs, source: identity(source), target: { url: conversation.url, profile: conversation.profile } },
	host.basis(target, service.getShared(olderBinding).shared), join(projectDir, file));
assert.deepEqual(await fresh.preview(target, binding), { fileName: "source.step", ...identity(source) });
const { nonce } = await fresh.start(target, binding, conversation);
assert.equal(service.getBrowserSteps(olderBinding)[0].status, "expired");
await until(() => fresh.state(target, binding)?.status === "awaitingReturn");
let fetched = 0;
const receive = receiveBrowserStep(fresh, async () => { fetched++; return new Response(new Uint8Array(revised)); });
const submit = (id: string, fileId = "synthetic-file", url = "https://files.oaiusercontent.com/synthetic") => {
	const call = parseToolInput("submit_browser_step", { binding, nonce: id, source: identity(source), candidate: identity(revised),
		file: { file_id: fileId, download_url: url, file_name: "updated.step" } });
	assert.ok(call);
	return call;
};
assert.equal((await receive(target, binding, submit(nonce), access)).status, "receiving");
await until(() => fresh.state(target, binding)?.status === "received");
const result = service.getBrowserStepFiles(binding, nonce).job.result!;
assert.equal(result.proposal.kind, "cad");
assert.equal((await receive(target, binding, submit(nonce), access)).status, "received");
await assert.rejects(receive(target, binding, submit(nonce, "different-file"), access), { code: "IDEMPOTENCY_CONFLICT" });
assert.equal(fetched, 1);
const saved = service.getBrowserStepFiles(binding, nonce).candidate!;
assert.deepEqual(await inspectBrowserStepFile(saved.path, identity(revised)), { ...identity(revised), units: "mm", manifold: 1 });
const bad = Buffer.from(revised.toString().replace("DATA;", "DATA;\n#999=EXTERNAL_SOURCE('external.step');"));
const badPath = join(projectDir, "cad", "bad.step");
writeFileSync(badPath, bad);
await assert.rejects(inspectBrowserStepFile(badPath, identity(bad)), /unsupported external references/);
console.log("ok Pi draft publication, staged source and immediate return acknowledgment, durable receipt, exact file-id idempotence and streamed STEP envelope");

const next = (await fresh.start(target, binding, conversation)).nonce;
await until(() => fresh.state(target, binding)?.status === "awaitingReturn");
let release = () => {};
const blocked = receiveBrowserStep(fresh, async () => {
	await new Promise<void>(resolve => { release = resolve; });
	return new Response(new Uint8Array(revised));
});
await assert.rejects(blocked(target, binding, submit(next, "outside", "https://unapproved.invalid/revised.step"), access), { code: "STEP_FILE_HOST" });
assert.equal((await blocked(target, binding, submit(next), access)).status, "receiving");
await until(() => fresh.downloads.has(next));
fresh.cancel(target, binding, next);
release();
await until(() => !fresh.downloads.has(next));
assert.equal(service.getBrowserStepFiles(binding, next).job.status, "cancelled");
assert.equal(service.getHistory(binding.requestId).candidates.length, 1);
const pending = (await fresh.start(target, binding, conversation)).nonce;
await until(() => fresh.state(target, binding)?.status === "awaitingReturn");
const reopened = browserStepHost(host, () => true, async () => assert.fail("Recovery must never upload."));
reopened.claim(target, binding);
reopened.revoke(binding);
assert.equal(service.getBrowserStepFiles(binding, pending).job.status, "cancelled");
await assert.rejects(blocked(target, binding, submit(pending), access), { code: "REVOKED" });
console.log("ok native-file source allowlist, cancellation prevents late bytes, and grant revocation invalidates recovered jobs without replay");
