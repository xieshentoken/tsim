import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { browserStepLifetimeMs } from "../src/collaboration/browser-step.ts";
import { bindingOf, CollaborationError, type CandidateResult, type ErrorCode } from "../src/collaboration/contracts.ts";
import { hashJson } from "../src/collaboration/json.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const homeRoot = collaborationTestHome();
const projectDir = join(homeRoot, "projects", "browser-step-store");
mkdirSync(projectDir, { mode: 0o700, recursive: true });
const local = { homeRoot, projectDir, taskId: "step-test" };
const service = openCollaboration(local);
const input = { schemaVersion: 1, kind: "cad", instructions: "Review the STEP.", shared: { settings: [], materials: [], references: [] } };
const sourceFile = join(projectDir, "source.step");
const returnFile = join(projectDir, "return.step");
const chunk = Buffer.alloc(1024 * 1024);
function writeFixture(path: string, marker: number, chunks: number) {
	chunk.fill(marker);
	const hash = createHash("sha256");
	for (let index = 0; index < chunks; index++) {
		writeFileSync(path, chunk, { flag: index === 0 ? "wx" : "a", mode: 0o600 });
		hash.update(chunk);
	}
	return { sizeBytes: chunk.length * chunks, sha256: hash.digest("hex") };
}
const source = writeFixture(sourceFile, 33, 101);
const returned = writeFixture(returnFile, 35, 17);
const basis = { draft: {}, relatedMaterials: {}, modelMapping: {}, selectedReferences: [], cadFiles: [{ fileId: "step", contentHash: source.sha256 }] };
const binding = bindingOf(service.createDraft(input, basis));
const at = Date.now();
const target = { url: "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001", profile: "Default" };
const nonce = "a".repeat(24);
const code = (expected: ErrorCode) => ({ code: expected });
const initial = { kind: "browser_prepared", binding, source, target, nonce, at, expiresAt: at + browserStepLifetimeMs } as const;
assert.throws(() => service.recordBrowserStep(binding, initial, basis, sourceFile), code("NOT_SHARED"));
service.publish(binding, basis);
assert.throws(() => service.recordBrowserStep(binding, initial, basis, returnFile), code("STEP_MISMATCH"));
assert.equal(service.getBrowserSteps(binding).length, 0);
service.recordBrowserStep(binding, initial, basis, sourceFile);
const reopened = openCollaboration(local);
assert.equal(reopened.getBrowserSteps(binding)[0].status, "prepared");
const frozen = reopened.getBrowserStepFiles(binding, nonce).source.path;
assert.equal(statSync(frozen).size, source.sizeBytes);
assert.equal(statSync(frozen).mode & 0o777, 0o400);
assert.throws(() => reopened.recordBrowserStep(binding, { ...initial, nonce: "b".repeat(24) }, basis, sourceFile), code("REVISION_CONFLICT"));
assert.throws(() => reopened.recordBrowserStep(binding, { kind: "browser_uploading", nonce, at }, { ...basis, draft: { changed: true } }), code("REVISION_CONFLICT"));
reopened.recordBrowserStep(binding, { kind: "browser_uploading", nonce, at }, basis);
assert.equal(openCollaboration(local).getBrowserSteps(binding)[0].status, "uploading");
assert.throws(() => reopened.recordBrowserStep(binding, { kind: "browser_uploading", nonce, at }, basis), code("REVISION_CONFLICT"));
reopened.recordBrowserStep(binding, { kind: "browser_uncertain", nonce, at }, basis);
reopened.recordBrowserStep(binding, { kind: "browser_receiving", nonce, at, fileIdHash: "f".repeat(64), candidate: returned }, basis);
const proposal: CandidateResult["proposal"] = {
	kind: "cad", markdown: "The updated STEP is ready for local geometry validation.", evidence: [], assumptions: [], unresolvedIssues: [],
	cad: { kind: "downloadedStep", fileName: "revision.step", browserJob: nonce, ...returned },
};
const candidate: CandidateResult = { ...binding, proposal, idempotencyKey: nonce, status: "received", contentHash: hashJson(proposal),
	resultId: randomUUID(), receivedAt: new Date(at).toISOString() };
assert.throws(() => service.submit({ ...binding, idempotencyKey: nonce, proposal }, basis), code("VALIDATION_FAILED"));
assert.throws(() => service.recordBrowserStep(binding, { kind: "browser_received", nonce, at, candidate }, basis, sourceFile), code("STEP_MISMATCH"));
assert.throws(() => service.recordBrowserStep(binding, { kind: "browser_received", nonce, at, candidate }, basis, returnFile, () => {
	throw new CollaborationError("REVOKED");
}), code("REVOKED"));
assert.equal(service.getHistory(binding.requestId).candidates.length, 0);
service.recordBrowserStep(binding, { kind: "browser_received", nonce, at, candidate }, basis, returnFile);
assert.deepEqual(openCollaboration(local).getResult(binding, candidate.resultId), candidate);
assert.deepEqual(readFileSync(openCollaboration(local).getBrowserStepFiles(binding, nonce).candidate!.path), readFileSync(returnFile));
assert.throws(() => reopened.recordBrowserStep(binding, { kind: "browser_receiving", nonce, at, fileIdHash: "f".repeat(64), candidate: returned }, basis), code("REVISION_CONFLICT"));
assert.throws(() => reopened.getBrowserSteps({ ...binding, taskId: "0".repeat(64) }), code("UNAUTHORIZED"));
const next = bindingOf(service.revise(binding, input, basis));
assert.equal(service.getBrowserSteps(binding)[0].status, "received");
assert.equal(service.getBrowserSteps(next).length, 0);
const cancelled = "c".repeat(24);
service.recordBrowserStep(next, { ...initial, binding: next, nonce: cancelled }, basis, sourceFile);
service.recordBrowserStep(next, { kind: "browser_cancelled", nonce: cancelled, at });
assert.equal(openCollaboration(local).getBrowserSteps(next)[0].status, "cancelled");
assert.throws(() => reopened.recordBrowserStep(next, { kind: "browser_uploading", nonce: cancelled, at }, basis), code("REVISION_CONFLICT"));
const expired = "d".repeat(24);
service.recordBrowserStep(next, { ...initial, binding: next, nonce: expired }, basis, sourceFile);
assert.throws(() => reopened.recordBrowserStep(next, { kind: "browser_uploading", nonce: expired, at: initial.expiresAt }, basis), code("REVISION_CONFLICT"));
service.recordBrowserStep(next, { kind: "browser_expired", nonce: expired, at: initial.expiresAt });
assert.equal(openCollaboration(local).getBrowserSteps(next).at(-1)?.status, "expired");
console.log("ok large streamed atomic STEP artifacts, durable restart state, exact task/revision binding, cancel, expiry, and legacy submission limits");
