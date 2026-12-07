import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	bindingOf, CollaborationError, receiptOf, type DraftInput, type ErrorCode, type FingerprintBasis, type Receipt,
	type RequestBinding,
} from "../src/collaboration/contracts.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const script = fileURLToPath(import.meta.url);
const execChild = promisify(execFile);
const homeRoot = collaborationTestHome();
const basis: FingerprintBasis = { draft: {}, relatedMaterials: {}, cadFiles: [], modelMapping: {}, selectedReferences: [] };
const draft: DraftInput = {
	schemaVersion: 1, kind: "note", instructions: "Review the synthetic note.",
	shared: { settings: [], materials: [], references: [] },
};
const projectContext = (fixture: string) => ({
	homeRoot, projectDir: join(homeRoot, "projects", `validation-recovery-${fixture}`), taskId: "validation-task",
});
const files = ["explanation.md", "manifest.json", "record.json"];
const committed = (requestDir: string) => readdirSync(requestDir).filter(name => !name.startsWith(".stage-")).sort();
const childOptions = { env: process.env, encoding: "utf8", timeout: 10_000 } as const;
type Validation = ReturnType<ReturnType<typeof openCollaboration>["validateResult"]>;
type ChildAction = "before-rename" | "after-rename" | "validate-race" | "revoke-race" | "revoke";
type ChildResult = { saved: Validation } | { code: "REVOKED" };

function fixture(name: string) {
	const context = projectContext(name);
	mkdirSync(context.projectDir, { mode: 0o700, recursive: true });
	const service = openCollaboration(context);
	const snapshot = service.createDraft(draft, basis);
	const binding = bindingOf(snapshot);
	service.publish(binding, basis);
	const receipt = service.submit({
		...binding,
		idempotencyKey: "validation-note-001",
		proposal: { kind: "note", markdown: "Synthetic note for recovery.", evidence: [], assumptions: [], unresolvedIssues: [] },
	}, basis);
	writeFileSync(join(context.projectDir, "fixture.json"), JSON.stringify({ binding, receipt }), { mode: 0o600, flag: "wx" });
	const requestDir = join(context.projectDir, ".thermal", "collaboration", context.taskId, binding.requestId);
	const initialCommits = committed(requestDir);
	assert.equal(initialCommits.length, 3);
	const before = initialCommits.map(name => fileSnapshot(join(requestDir, name, "record.json")));
	return { context, binding, receipt, requestContentHash: snapshot.contentHash, requestDir, initialCommits, before };
}

function fileSnapshot(path: string) {
	const stat = statSync(path);
	return { bytes: readFileSync(path), mtime: stat.mtimeMs, inode: stat.ino };
}

function validationCommit(state: ReturnType<typeof fixture>): string {
	const commits = committed(state.requestDir);
	assert.equal(commits.length, state.initialCommits.length + 1);
	assert.deepEqual(commits.slice(0, -1), state.initialCommits);
	const commit = join(state.requestDir, commits.at(-1)!);
	assert.deepEqual(readdirSync(commit).sort(), files);
	return commit;
}

function checkManifest(state: ReturnType<typeof fixture>, commit: string, saved: Validation) {
	const sha256 = (name: string) => createHash("sha256").update(readFileSync(join(commit, name))).digest("hex");
	assert.equal(saved.validation.status, "ready");
	assert.equal(saved.validation.resultId, state.receipt.resultId);
	assert.deepEqual(saved.manifest, {
		...state.binding,
		validatorVersion: 1,
		resultId: state.receipt.resultId,
		candidateContentHash: state.receipt.contentHash,
		requestContentHash: state.requestContentHash,
		files: { "record.json": sha256("record.json"), "explanation.md": sha256("explanation.md") },
	});
	assert.deepEqual(JSON.parse(readFileSync(join(commit, "manifest.json"), "utf8")), saved.manifest);
	assert.match(readFileSync(join(commit, "explanation.md"), "utf8"), /Synthetic note for recovery\./);
}

function checkOriginal(state: ReturnType<typeof fixture>) {
	const service = openCollaboration(state.context);
	const candidates = service.getHistory(state.binding.requestId).candidates;
	assert.equal(candidates.length, 1);
	assert.deepEqual(receiptOf(candidates[0]), state.receipt);
	assert.equal(candidates[0].status, "received");
	assert.deepEqual(state.initialCommits.map(name => fileSnapshot(join(state.requestDir, name, "record.json"))), state.before);
}

function fail(code: ErrorCode, operation: () => unknown) {
	assert.throws(operation, error => error instanceof CollaborationError && error.code === code);
}

function awaitPeer(projectDir: string, peer: string) {
	assert.match(peer, /^[ab]$/);
	writeFileSync(join(projectDir, `ready-${peer}`), "ready", { flag: "wx", mode: 0o600 });
	const other = join(projectDir, peer === "a" ? "ready-b" : "ready-a");
	const wake = new Int32Array(new SharedArrayBuffer(4));
	const deadline = performance.now() + 5_000;
	while (!existsSync(other)) {
		assert.ok(performance.now() < deadline, "Both validators must reach the rename barrier.");
		Atomics.wait(wake, 0, 0, 10);
	}
}

function child(action: ChildAction, name: string, peer: string) {
	assert.match(name, /^[a-z-]+$/);
	const context = projectContext(name);
	const { binding, receipt }: { binding: RequestBinding; receipt: Receipt } =
		JSON.parse(readFileSync(join(context.projectDir, "fixture.json"), "utf8"));
	const service = openCollaboration(context, {
		onCommit(step) {
			if (step === action) process.kill(process.pid, "SIGKILL");
			if (step !== "before-rename") return;
			if (action === "validate-race") awaitPeer(context.projectDir, peer);
			if (action === "revoke-race") {
				const result = spawnSync(process.execPath, [script, "--child", "revoke", name], childOptions);
				assert.ifError(result.error);
				assert.equal(result.status, 0, result.stderr);
				assert.equal(result.stdout.trim(), "cancelled");
			}
		},
	});
	if (action === "revoke") {
		console.log(service.revoke(binding));
		return;
	}
	try {
		console.log(JSON.stringify({ saved: service.validateResult(binding, receipt.resultId, basis) }));
	} catch (error) {
		if (!(error instanceof CollaborationError) || error.code !== "REVOKED") throw error;
		console.log(JSON.stringify({ code: error.code }));
	}
}

function killAt(boundary: "before-rename" | "after-rename", name: string) {
	const result = spawnSync(process.execPath, [script, "--child", boundary, name], childOptions);
	assert.ifError(result.error);
	assert.equal(result.signal, "SIGKILL", result.stderr);
	assert.equal(result.stdout, "", "The interrupted writer did not acknowledge validation.");
}

async function runChild(action: ChildAction, name: string, peer = ""): Promise<ChildResult> {
	const { stdout } = await execChild(process.execPath, [script, "--child", action, name, peer], childOptions);
	return JSON.parse(stdout);
}

async function runTests() {
	for (const boundary of ["before-rename", "after-rename"] as const) {
		const state = fixture(boundary);
		killAt(boundary, boundary);
		const snapshotBundle = (path: string) => files.map(name => fileSnapshot(join(path, name)));
		const visibleAfterCrash = boundary === "after-rename" ? snapshotBundle(validationCommit(state)) : undefined;
		checkOriginal(state);
		const service = openCollaboration(state.context);
		const observed = service.getValidation(state.binding, state.receipt.resultId, basis);
		let abandoned: { directory: string; snapshot: ReturnType<typeof snapshotBundle> } | undefined;
		if (boundary === "before-rename") {
			assert.equal(observed, undefined);
			assert.deepEqual(committed(state.requestDir), state.initialCommits);
			const stages = readdirSync(state.requestDir).filter(name => name.startsWith(".stage-"));
			assert.equal(stages.length, 1);
			const directory = join(state.requestDir, stages[0]);
			assert.deepEqual(readdirSync(directory).sort(), files);
			abandoned = { directory, snapshot: snapshotBundle(directory) };
		} else {
			assert.ok(observed, "The atomically committed bundle must be readable after a crash.");
		}
		const saved = service.validateResult(state.binding, state.receipt.resultId, basis);
		if (observed) assert.deepEqual(saved, observed);
		const commit = validationCommit(state);
		checkManifest(state, commit, saved);
		const firstSnapshot = snapshotBundle(commit);
		if (visibleAfterCrash) assert.deepEqual(firstSnapshot, visibleAfterCrash);
		if (abandoned) {
			assert.deepEqual(snapshotBundle(abandoned.directory), abandoned.snapshot);
			assert.notEqual(firstSnapshot[0].inode, abandoned.snapshot[0].inode, "Retry must not promote an abandoned stage.");
		}
		const reopened = openCollaboration(state.context);
		assert.deepEqual(reopened.getValidation(state.binding, state.receipt.resultId, basis), saved);
		assert.deepEqual(reopened.validateResult(state.binding, state.receipt.resultId, basis), saved);
		assert.deepEqual(snapshotBundle(commit), firstSnapshot);
		assert.equal(validationCommit(state), commit);
		checkOriginal(state);
	}
	console.log("ok P2 process crashes before and after rename preserve P1 bytes and validation retry identity");

	const race = fixture("validate-race");
	const peers = await Promise.allSettled([runChild("validate-race", "validate-race", "a"), runChild("validate-race", "validate-race", "b")]);
	for (const peer of peers) if (peer.status === "rejected") throw peer.reason;
	const service = openCollaboration(race.context);
	const saved = service.getValidation(race.binding, race.receipt.resultId, basis);
	assert.ok(saved);
	assert.deepEqual(peers.map(peer => peer.status === "fulfilled" && peer.value), [{ saved }, { saved }]);
	const commit = validationCommit(race);
	assert.deepEqual(readdirSync(race.requestDir).sort(), committed(race.requestDir));
	checkManifest(race, commit, saved);
	checkOriginal(race);

	const revoked = fixture("revoke-race");
	assert.deepEqual(await runChild("revoke-race", "revoke-race"), { code: "REVOKED" });
	assert.deepEqual(readdirSync(revoked.requestDir).sort(), committed(revoked.requestDir));
	const revocationCommits = committed(revoked.requestDir);
	assert.equal(revocationCommits.length, revoked.initialCommits.length + 1);
	assert.deepEqual(readdirSync(join(revoked.requestDir, revocationCommits.at(-1)!)), ["record.json"]);
	const afterRevoke = openCollaboration(revoked.context);
	assert.equal(afterRevoke.getHistory(revoked.binding.requestId).status, "cancelled");
	fail("REVOKED", () => afterRevoke.getValidation(revoked.binding, revoked.receipt.resultId, basis));
	checkOriginal(revoked);
	console.log("ok P2 competing validator children agree on one bundle and revocation wins before rename");

	const explanation = join(commit, "explanation.md");
	const outside = join(race.context.projectDir, "outside-sidecar.md");
	renameSync(explanation, outside);
	const outsideBefore = fileSnapshot(outside);
	for (const link of [symlinkSync, linkSync]) {
		link(outside, explanation);
		fail("STORAGE_CORRUPT", () => service.getValidation(race.binding, race.receipt.resultId, basis));
		fail("STORAGE_CORRUPT", () => service.validateResult(race.binding, race.receipt.resultId, basis));
		assert.deepEqual(fileSnapshot(outside), outsideBefore);
		unlinkSync(explanation);
	}
	renameSync(outside, explanation);
	assert.deepEqual(service.getValidation(race.binding, race.receipt.resultId, basis), saved);
	const tampered = Buffer.from(outsideBefore.bytes);
	const noteStart = tampered.indexOf("Synthetic note for recovery.");
	assert.ok(noteStart >= 0);
	tampered[noteStart] = 115; // S to s, preserving valid UTF-8 and the length.
	writeFileSync(explanation, tampered);
	fail("STORAGE_CORRUPT", () => service.getValidation(race.binding, race.receipt.resultId, basis));
	assert.deepEqual(readFileSync(explanation), tampered);
	const manifest = join(commit, "manifest.json");
	const manifestBytes = readFileSync(manifest, "utf8");
	const digest = saved.manifest.files["explanation.md"];
	assert.ok(manifestBytes.includes(digest));
	const changedManifest = manifestBytes.replace(digest, createHash("sha256").update(tampered).digest("hex"));
	// A matching altered manifest cannot replace the explanation anchored in the commit.
	writeFileSync(manifest, changedManifest);
	fail("STORAGE_CORRUPT", () => service.validateResult(race.binding, race.receipt.resultId, basis));
	assert.equal(readFileSync(manifest, "utf8"), changedManifest);
	console.log("ok P2 rejects linked artifacts and byte corruption without rewriting the bundle");
}

const [flag, action, name, peer] = process.argv.slice(2);
if (flag === "--child") {
	assert.ok(action === "before-rename" || action === "after-rename" || action === "validate-race" || action === "revoke-race" || action === "revoke");
	child(action, name, peer);
} else {
	assert.equal(flag, undefined);
	await runTests();
}
