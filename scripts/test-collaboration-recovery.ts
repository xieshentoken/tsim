import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	bindingOf, CollaborationError, receiptOf, type DraftInput, type FingerprintBasis, type Receipt, type RequestBinding,
} from "../src/collaboration/contracts.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import type { CommitStep } from "../src/collaboration/sidecar-fs.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const script = fileURLToPath(import.meta.url);
const homeRoot = collaborationTestHome();
const basis: FingerprintBasis = { draft: {}, relatedMaterials: {}, cadFiles: [], modelMapping: {}, selectedReferences: [] };
const draft: DraftInput = {
	schemaVersion: 1, kind: "note", instructions: "Preserve a synthetic handoff across interruption.",
	shared: { settings: [], materials: [], references: [] },
};
const localContext = (fixture: string) => ({
	homeRoot, projectDir: join(homeRoot, "projects", `collaboration-${fixture}`), taskId: "recovery-task",
});
const submitNote = (binding: RequestBinding, markdown: string) => ({
	...binding, idempotencyKey: "candidate-retry-001",
	proposal: { kind: "note", markdown, evidence: [], assumptions: [], unresolvedIssues: [] },
});

function publish(fixture: string) {
	const context = localContext(fixture);
	mkdirSync(context.projectDir, { recursive: true, mode: 0o700 });
	const service = openCollaboration(context);
	const binding = bindingOf(service.createDraft(draft, basis));
	service.publish(binding, basis);
	writeFileSync(join(context.projectDir, "test-binding.json"), JSON.stringify(binding), { mode: 0o600 });
	const requestDir = join(context.projectDir, ".thermal", "collaboration", context.taskId, binding.requestId);
	return { context, binding, requestDir };
}

function stageNames(requestDir: string): string[] {
	return readdirSync(requestDir).filter(name => name.startsWith(".stage-")).sort();
}

type ChildResult = { receipt: Receipt } | { code: "IDEMPOTENCY_CONFLICT" };

function child(mode: string, fixture: string, markdown: string, peer: string): void {
	assert.match(fixture, /^[a-z-]+$/);
	const context = localContext(fixture);
	const binding: RequestBinding = JSON.parse(readFileSync(join(context.projectDir, "test-binding.json"), "utf8"));
	if (mode === "race") assert.match(peer, /^[ab]$/);
	else assert.ok(mode === "staging-created" || mode === "before-rename" || mode === "after-rename");
	const onCommit = (step: CommitStep) => {
		if (mode !== "race" && mode === step) process.kill(process.pid, "SIGKILL");
		if (mode !== "race" || step !== "before-rename") return;
		writeFileSync(join(context.projectDir, `ready-${peer}`), "ready", { flag: "wx", mode: 0o600 });
		const other = join(context.projectDir, peer === "a" ? "ready-b" : "ready-a");
		const wake = new Int32Array(new SharedArrayBuffer(4));
		const deadline = performance.now() + 5_000;
		while (!existsSync(other)) {
			assert.ok(performance.now() < deadline, "Both writers must reach the pre-rename barrier.");
			Atomics.wait(wake, 0, 0, 10);
		}
	};
	const service = openCollaboration(context, { onCommit });
	try {
		const receipt = service.submit(submitNote(binding, markdown), basis);
		console.log(JSON.stringify({ receipt }));
	} catch (error) {
		if (!(error instanceof CollaborationError) || error.code !== "IDEMPOTENCY_CONFLICT") throw error;
		console.log(JSON.stringify({ code: error.code }));
	}
}

function interrupted(fixture: string, boundary: Exclude<CommitStep, "committed">, markdown: string) {
	const result = spawnSync(process.execPath, [script, "--child", boundary, fixture, markdown], {
		env: process.env, encoding: "utf8", timeout: 8_000,
	});
	assert.ifError(result.error);
	assert.equal(result.signal, "SIGKILL", result.stderr);
	assert.equal(result.stdout, "", "The killed writer must leave the caller without a receipt.");
}

async function race(fixture: string, left: string, right: string) {
	const runChild = promisify(execFile);
	const runPeer = async (markdown: string, peer: "a" | "b"): Promise<ChildResult> => {
		const { stdout } = await runChild(process.execPath, [script, "--child", "race", fixture, markdown, peer], {
			env: process.env, encoding: "utf8", timeout: 8_000,
		});
		return JSON.parse(stdout);
	};
	const children = await Promise.allSettled([runPeer(left, "a"), runPeer(right, "b")]);
	return children.map(result => {
		if (result.status === "rejected") throw result.reason;
		return result.value;
	});
}

async function runTests() {
	const before = publish("before-rename");
	const preCommitNote = "Candidate staged before interruption.";
	interrupted("before-rename", "staging-created", preCommitNote);
	const emptyStages = stageNames(before.requestDir);
	assert.equal(emptyStages.length, 1);
	const partialRecordPath = join(before.requestDir, emptyStages[0], "record.json");
	assert.equal(existsSync(partialRecordPath), false);
	writeFileSync(partialRecordPath, '{"change":', { flag: "wx", mode: 0o600 });
	interrupted("before-rename", "before-rename", preCommitNote);
	const abandoned = stageNames(before.requestDir);
	assert.equal(abandoned.length, 2);
	const completeStage = abandoned.find(name => name !== emptyStages[0]);
	assert.ok(completeStage);
	const stagedRecord = JSON.parse(readFileSync(join(before.requestDir, completeStage, "record.json"), "utf8"));
	assert.equal(stagedRecord.change.candidate.proposal.markdown, preCommitNote);
	assert.deepEqual(openCollaboration(before.context).getHistory(before.binding.requestId).candidates, []);

	const diskFault = new Error(`Synthetic write fault at ${before.requestDir}`);
	const failing = openCollaboration(before.context, {
		onCommit(step) { if (step === "before-rename") throw diskFault; },
	});
	const submission = submitNote(before.binding, preCommitNote);
	assert.throws(() => failing.submit(submission, basis), error => {
		assert.ok(error instanceof CollaborationError);
		assert.equal(error.code, "STORAGE_FAILED");
		assert.equal(error.cause, diskFault);
		assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: error.code, detail: error.detail });
		assert.doesNotMatch(JSON.stringify(error), /collaboration-before-rename/);
		return true;
	});
	assert.deepEqual(stageNames(before.requestDir), abandoned);
	const beforeReopened = openCollaboration(before.context);
	assert.deepEqual(beforeReopened.getHistory(before.binding.requestId).candidates, []);
	const replacement = beforeReopened.submit(submission, basis);
	assert.notEqual(replacement.resultId, stagedRecord.change.candidate.resultId, "An abandoned candidate must never be replayed.");
	assert.deepEqual(stageNames(before.requestDir), abandoned);
	assert.equal(beforeReopened.getHistory(before.binding.requestId).candidates.length, 1);
	console.log("ok pre-rename crashes, incomplete and complete abandoned stages, safe failure, and clean retry");

	const after = publish("after-rename");
	const postCommitNote = "Committed candidate without an acknowledged receipt.";
	interrupted("after-rename", "after-rename", postCommitNote);
	const afterReopened = openCollaboration(after.context);
	const committed = afterReopened.getHistory(after.binding.requestId).candidates;
	assert.equal(committed.length, 1);
	assert.equal(committed[0].proposal.markdown, postCommitNote);
	const retry = afterReopened.submit(submitNote(after.binding, postCommitNote), basis);
	assert.deepEqual(retry, receiptOf(committed[0]));
	assert.deepEqual(afterReopened.getResult(after.binding, retry.resultId), committed[0]);
	assert.equal(afterReopened.getHistory(after.binding.requestId).candidates.length, 1);
	assert.deepEqual(stageNames(after.requestDir), []);
	console.log("ok post-rename crash before acknowledgement reopens to the original receipt");

	const same = publish("same-payload");
	const sameText = "Equivalent concurrent submissions.";
	const identical = await race("same-payload", sameText, sameText);
	assert.ok("receipt" in identical[0] && "receipt" in identical[1]);
	assert.deepEqual(identical[0].receipt, identical[1].receipt);
	const sameReopened = openCollaboration(same.context);
	assert.deepEqual(sameReopened.submit(submitNote(same.binding, sameText), basis), identical[0].receipt);
	assert.equal(sameReopened.getHistory(same.binding.requestId).candidates.length, 1);
	assert.deepEqual(stageNames(same.requestDir), []);

	const different = publish("different-payload");
	const texts = ["Competing note A.", "Competing note B."] as const;
	const competing = await race("different-payload", ...texts);
	const winnerIndex = competing.findIndex(result => "receipt" in result);
	assert.notEqual(winnerIndex, -1);
	const winner = competing[winnerIndex];
	assert.ok("receipt" in winner);
	assert.deepEqual(competing[1 - winnerIndex], { code: "IDEMPOTENCY_CONFLICT" });
	const differentReopened = openCollaboration(different.context);
	assert.deepEqual(differentReopened.submit(submitNote(different.binding, texts[winnerIndex]), basis), winner.receipt);
	assert.equal(differentReopened.getResult(different.binding, winner.receipt.resultId).proposal.markdown, texts[winnerIndex]);
	assert.equal(differentReopened.getHistory(different.binding.requestId).candidates.length, 1);
	assert.deepEqual(stageNames(different.requestDir), []);
	console.log("ok concurrent children commit once for identical or conflicting payloads");
}

const [flag, mode, fixture, markdown, peer] = process.argv.slice(2);
if (flag === "--child") child(mode, fixture, markdown, peer);
else {
	assert.equal(flag, undefined);
	await runTests();
}
