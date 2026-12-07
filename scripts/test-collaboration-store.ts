import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { bindingOf, CollaborationError, maxCandidates, type ErrorCode, type RequestBinding } from "../src/collaboration/contracts.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { openSidecar } from "../src/collaboration/sidecar-fs.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const repo = join(import.meta.dirname, "..");
const homeRoot = collaborationTestHome();
const projects = join(homeRoot, "projects");
const projectDir = join(projects, "synthetic-store");
const taskId = "source-task";
const context = { homeRoot, projectDir, taskId };
const thermal = join(projectDir, ".thermal");
mkdirSync(join(thermal, "sessions"), { recursive: true });
const taskDirectory = join(thermal, "collaboration", taskId);
const protectedFiles = [
	[join(thermal, "tasks.json"), '{"draft":{"secret":"unshared-draft"}}'],
	[join(thermal, "sessions", "source.jsonl"), '{"content":"unshared-conversation"}\n'],
	[join(projectDir, "unshared-attachment.txt"), "unshared attachment"],
	[join(homeRoot, "data", "materials.json"), '{"data":"unshared-library"}'],
] as const;
for (const [path, text] of protectedFiles) writeFileSync(path, text, { flag: "wx", mode: 0o600 });
const mtimes = protectedFiles.map(([path]) => statSync(path).mtimeMs);

const service = openCollaboration(context);
const references = [
	{ referenceId: "ref-z", title: "Selection Z", contentHash: "a".repeat(64), excerpts: [{ page: 7, text: "Explicitly selected text" }] },
	{ referenceId: "ref-a", title: "Selection A", contentHash: "b".repeat(64), excerpts: [{ location: "B5", text: "Selected row" }] },
];
const basis = {
	draft: { z: "unshared-basis", a: [1, 2] },
	relatedMaterials: { private: { densityKgPerM3: 9 } },
	cadFiles: [{ fileId: "z", contentHash: "c".repeat(64) }, { fileId: "a", contentHash: "d".repeat(64) }],
	modelMapping: { body: "plate" },
	selectedReferences: references.map(({ referenceId, contentHash }) => ({ referenceId, contentHash })),
};
const equivalentBasis = {
	...basis,
	draft: { a: [1, 2], z: "unshared-basis" },
	cadFiles: basis.cadFiles.toReversed(),
	selectedReferences: basis.selectedReferences.toReversed(),
};
const input = { schemaVersion: 1, kind: "note", instructions: "Review this isolated task.", shared: { settings: [], materials: [], references } };
const submission = (version: RequestBinding, key: string, markdown = "Synthetic note") => ({
	...version, idempotencyKey: key, proposal: { kind: "note", markdown, evidence: [], assumptions: [], unresolvedIssues: [] },
});
const fails = (code: ErrorCode, operation: () => unknown) => assert.throws(operation, (error: unknown) => {
	assert.ok(error instanceof CollaborationError, String(error));
	assert.equal(error.code, code);
	assert.ok(!JSON.stringify(error).includes(homeRoot));
	return true;
});
const commitDir = (requestId: string, seq: number) => join(taskDirectory, requestId, String(seq).padStart(16, "0"));
const recordPath = (requestId: string, seq: number) => join(commitDir(requestId, seq), "record.json");

assert.equal(existsSync(taskDirectory), false);
const initial = service.createDraft(input, basis);
const first = bindingOf(initial);
const frozenBytes = readFileSync(recordPath(first.requestId, 1), "utf8");
assert.doesNotMatch(frozenBytes, /unshared-basis|unshared-draft|unshared-library|unshared-conversation|unshared attachment|private/);
fails("NOT_SHARED", () => service.getHandoff(first));
fails("NOT_SHARED", () => service.readReference(first, "ref-z", 0));
fails("NOT_SHARED", () => service.submit(submission(first, "draft-key-01"), basis));
fails("REVISION_CONFLICT", () => service.publish(first, { ...basis, modelMapping: { body: "other" } }));
fails("REVISION_CONFLICT", () => service.publish(first, { ...basis, selectedReferences: [{ ...basis.selectedReferences[0], contentHash: "e".repeat(64) }] }));
assert.equal(service.getHistory(first.requestId).status, "draft");
const published = service.publish(first, equivalentBasis);
assert.deepEqual(published, initial);
assert.deepEqual(service.publish(first, basis), published);
initial.instructions = "mutated in caller";
initial.shared.references[0].excerpts[0].text = "mutated in caller";
const exposed = service.getHandoff(first);
assert.equal(exposed.instructions, input.instructions);
assert.deepEqual(exposed.shared.references[0], { referenceId: "ref-z", title: "Selection Z", contentHash: "a".repeat(64), excerptCount: 1 });
assert.deepEqual(service.readReference(first, "ref-z", 0), { referenceId: "ref-z", excerptIndex: 0, page: 7, text: "Explicitly selected text", excerptCount: 1 });
fails("NOT_SHARED", () => service.readReference(first, "ref-private", 0));
fails("NOT_SHARED", () => service.readReference(first, "ref-z", 1));
fails("VALIDATION_FAILED", () => service.readReference(first, "../../tasks.json", 0));

const note = submission(first, "same-note-01");
fails("REVISION_CONFLICT", () => service.submit(note, { ...basis, draft: { ...basis.draft, changed: true } }));
fails("REVISION_CONFLICT", () => service.submit(note, { ...basis, cadFiles: [{ fileId: "z", contentHash: "0".repeat(64) }] }));
fails("REVISION_CONFLICT", () => service.submit(note, { ...basis, selectedReferences: [{ ...basis.selectedReferences[0], contentHash: "e".repeat(64) }] }));
const saved = service.submit(note, equivalentBasis);
const reopened = openCollaboration(context);
assert.deepEqual(reopened.scope, service.scope);
assert.deepEqual(reopened.submit(note, basis), saved);
assert.deepEqual(reopened.getResult(first, saved.resultId).proposal, note.proposal);
fails("IDEMPOTENCY_CONFLICT", () => reopened.submit(submission(first, "same-note-01", "Different note"), basis));
assert.equal(reopened.getHistory(first.requestId).candidates.length, 1);

const otherProject = join(projects, "other-store");
mkdirSync(otherProject);
const wrongTask = openCollaboration({ ...context, taskId: "other-task" });
const wrongProject = openCollaboration({ ...context, projectDir: otherProject });
assert.notEqual(wrongTask.scope.taskId, service.scope.taskId);
assert.notEqual(wrongProject.scope.projectId, service.scope.projectId);
assert.notEqual(wrongProject.scope.taskId, service.scope.taskId);
for (const other of [wrongTask, wrongProject]) {
	fails("UNAUTHORIZED", () => other.getHandoff(first));
	fails("UNAUTHORIZED", () => other.submit(note, basis));
	fails("NOT_SHARED", () => other.getHandoff({ ...first, ...other.scope }));
	fails("NOT_SHARED", () => other.getHistory(first.requestId));
}
fails("VALIDATION_FAILED", () => service.getHistory("../../tasks.json"));
const sidecar = openSidecar(context);
fails("VALIDATION_FAILED", () => sidecar.read("../../tasks.json"));
fails("VALIDATION_FAILED", () => sidecar.commit("../../outside-sidecar", 1, "{}"));
assert.equal(existsSync(join(thermal, "outside-sidecar")), false);
fails("TARGET_INACTIVE", () => openCollaboration({ ...context, taskId: "../other-task" }));
assert.equal(existsSync(join(otherProject, ".thermal")), false);
assert.equal(existsSync(join(thermal, "collaboration", "other-task")), false);

const nextBasis = { ...basis, draft: { ...basis.draft, changed: true } };
const second = bindingOf(reopened.revise(first, { ...input, instructions: "Updated scope." }, nextBasis));
assert.equal(second.requestRevision, first.requestRevision + 1);
assert.notEqual(second.baseFingerprint, first.baseFingerprint);
assert.equal(readFileSync(recordPath(first.requestId, 1), "utf8"), frozenBytes);
fails("REVISION_CONFLICT", () => service.getHandoff(first));
fails("REVISION_CONFLICT", () => service.getResult(first, saved.resultId));
fails("REVISION_CONFLICT", () => service.getResult(second, saved.resultId));
fails("REVISION_CONFLICT", () => service.submit(note, basis));
fails("REVISION_CONFLICT", () => service.submit({ ...submission(second, "bad-hash-01"), baseFingerprint: first.baseFingerprint }, nextBasis));
fails("IDEMPOTENCY_CONFLICT", () => service.submit(submission(second, "same-note-01"), nextBasis));
const secondNote = submission(second, "second-note-01");
const secondReceipt = service.submit(secondNote, nextBasis);
assert.equal(service.revoke(second), "cancelled");
assert.equal(service.revoke(second), "cancelled");
for (const operation of [
	() => service.getHandoff(second), () => service.readReference(second, "ref-z", 0),
	() => service.getResult(second, secondReceipt.resultId), () => service.submit(secondNote, nextBasis),
]) fails("REVOKED", operation);
const history = service.getHistory(second.requestId);
assert.deepEqual(history.snapshots.map(snapshot => snapshot.instructions), [input.instructions, "Updated scope."]);
assert.equal(history.candidates.length, 2);
history.snapshots.length = 0;
assert.equal(service.getHistory(second.requestId).snapshots.length, 2);

const race = bindingOf(service.createDraft(input, basis));
service.publish(race, basis);
const interruptedByRevoke = openCollaboration(context, {
	onCommit(step) { if (step === "before-rename") service.revoke(race); },
});
fails("REVOKED", () => interruptedByRevoke.submit(submission(race, "concurrent-revoke"), basis));
assert.equal(reopened.getHistory(race.requestId).status, "cancelled");
assert.deepEqual(reopened.getHistory(race.requestId).candidates, []);

const limited = bindingOf(service.createDraft(input, basis));
service.publish(limited, basis);
for (let index = 0; index < maxCandidates; index++) service.submit(submission(limited, `limit-key-${index}`), basis);
assert.equal(service.submit(submission(limited, "limit-key-0"), basis).status, "received");
fails("LIMIT_EXCEEDED", () => service.submit(submission(limited, "over-limit-01"), basis));
assert.equal(service.close(limited), "closed");
fails("REVOKED", () => service.getHandoff(limited));
assert.equal(service.getHistory(limited.requestId).candidates.length, maxCandidates);
console.log("ok frozen explicit share, stable task/project bindings, version conflicts, revocation and local history");

const damaged = bindingOf(service.createDraft(input, basis));
service.publish(damaged, basis);
service.submit(submission(damaged, "damaged-key-01"), basis);
const damagePath = recordPath(damaged.requestId, 2);
const intact = readFileSync(damagePath);
for (const bad of [
	Buffer.from("{"), Buffer.from("{\"sequence\":2," + intact.toString("utf8").slice(1)), Buffer.from([0xff, 0xfe]),
	Buffer.alloc(300_000, 0x20), Buffer.from(intact.toString("utf8").replace(/"recordHash":"[a-f0-9]{64}"/, `"recordHash":"${"0".repeat(64)}"`)),
]) {
	writeFileSync(damagePath, bad);
	fails("STORAGE_CORRUPT", () => service.getHistory(damaged.requestId));
	fails("STORAGE_CORRUPT", () => service.submit(submission(damaged, "recovery-key-01"), basis));
	assert.deepEqual(readFileSync(damagePath), bad);
}
writeFileSync(damagePath, intact);
const extra = join(commitDir(damaged.requestId, 2), "extra.json");
writeFileSync(extra, "{}");
fails("STORAGE_CORRUPT", () => service.getHistory(damaged.requestId));
rmSync(extra);
const moved = join(homeRoot, "removed-commit");
renameSync(commitDir(damaged.requestId, 2), moved);
fails("STORAGE_CORRUPT", () => service.getHistory(damaged.requestId));
renameSync(moved, commitDir(damaged.requestId, 2));
rmSync(damagePath);
symlinkSync(protectedFiles[0][0], damagePath);
fails("STORAGE_CORRUPT", () => service.getHistory(damaged.requestId));
rmSync(damagePath);
linkSync(protectedFiles[0][0], damagePath);
fails("STORAGE_CORRUPT", () => service.getHistory(damaged.requestId));
rmSync(damagePath);
writeFileSync(damagePath, intact, { mode: 0o600 });
assert.equal(service.getHistory(damaged.requestId).candidates.length, 1);

const linkProject = join(projects, "project-link");
symlinkSync(projectDir, linkProject);
fails("TARGET_INACTIVE", () => openCollaboration({ ...context, projectDir: linkProject }));
rmSync(linkProject);
fails("TARGET_INACTIVE", () => openCollaboration({ ...context, homeRoot: join(repo, ".thermal-home") }));
const requestLink = join(taskDirectory, randomUUID());
symlinkSync(join(taskDirectory, damaged.requestId), requestLink);
fails("STORAGE_CORRUPT", () => service.getHistory(requestLink.split("/").at(-1)));
rmSync(requestLink);
const linkedTask = join(thermal, "collaboration", "linked-task");
symlinkSync(taskDirectory, linkedTask);
fails("STORAGE_CORRUPT", () => openCollaboration({ ...context, taskId: "linked-task" }).createDraft(input, basis));
rmSync(linkedTask);
for (const [index, [path, text]] of protectedFiles.entries()) {
	assert.equal(readFileSync(path, "utf8"), text);
	assert.equal(statSync(path).mtimeMs, mtimes[index]);
}
console.log("ok missing/corrupt commits, unexpected entries, symlinks and hard links rejected; task, transcript and materials untouched");
