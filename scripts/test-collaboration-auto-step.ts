import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cadRevisionFile, maxAutomaticStepBytes, type CadRevision } from "../src/collaboration/cad.ts";
import { bindingOf, CollaborationError, type CandidateSubmission, type DraftInput, type FingerprintBasis, type RequestBinding } from "../src/collaboration/contracts.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { identifyStepBytes } from "../src/collaboration/step-artifact.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const homeRoot = collaborationTestHome();
const script = fileURLToPath(import.meta.url);
const source = readFileSync(join(process.cwd(), "scripts/fixtures/collaboration/p6-source-plate.step"));
const revision = readFileSync(join(process.cwd(), "scripts/fixtures/collaboration/p6-plate-20mm-planar.step"));
const sourceIdentity = identifyStepBytes(source);
const revisionIdentity = identifyStepBytes(revision);
const basis: FingerprintBasis = {
	draft: {}, relatedMaterials: {}, modelMapping: {}, selectedReferences: [],
	cadFiles: [{ fileId: "plate", contentHash: sourceIdentity.sha256 }],
};
const draft: DraftInput = {
	schemaVersion: 1, kind: "cad", instructions: "Review a separate synthetic STEP.",
	shared: { settings: [], materials: [], references: [] },
};
const context = (name: string) => ({ homeRoot, projectDir: join(homeRoot, "projects", `automatic-step-${name}`), taskId: "cad-test" });
const requestDir = (name: string, binding: RequestBinding) => join(context(name).projectDir, ".thermal/collaboration", context(name).taskId, binding.requestId);
const stepFile = (name: string, binding: RequestBinding, seq: number, file: "source.step" | "received.step") =>
	join(requestDir(name, binding), String(seq).padStart(16, "0"), file);
const matches = (code: CollaborationError["code"]) => (error: unknown) => error instanceof CollaborationError && error.code === code;
const submit = (binding: RequestBinding): CandidateSubmission => ({
	...binding, idempotencyKey: "automatic-step-test",
	proposal: {
		kind: "cad", markdown: "Review the generated STEP.", evidence: [], assumptions: [], unresolvedIssues: [],
		cad: { kind: "downloadedStep", fileName: "revision.step", ...revisionIdentity,
			automatic: { sourceSha256: sourceIdentity.sha256, sourceSizeBytes: sourceIdentity.sizeBytes } },
	},
});

function publish(name: string, freeze = false) {
	const local = context(name);
	mkdirSync(local.projectDir, { recursive: true, mode: 0o700 });
	const service = openCollaboration(local);
	const binding = bindingOf(service.createDraft(draft, basis));
	service.publish(binding, basis);
	if (freeze) service.freezeAutomaticStepSource(binding, basis, source);
	return { binding, service, local };
}

const [childFlag, fixture, boundary, op, encodedBinding] = process.argv.slice(2);
if (childFlag === "--child") {
	assert.match(fixture, /^[a-z-]+$/);
	assert.ok(boundary === "before-rename" || boundary === "after-rename");
	const binding: RequestBinding = JSON.parse(encodedBinding);
	const service = openCollaboration(context(fixture), { onCommit(step) { if (step === boundary) process.kill(process.pid, "SIGKILL"); } });
	if (op === "source") service.freezeAutomaticStepSource(binding, basis, source);
	else if (op === "candidate") service.submitAutomaticStep(submit(binding), basis, revision);
	else throw new Error("Unsupported crash fixture");
} else {
	const { binding, service, local } = publish("main");
	const proposal = submit(binding);
	assert.throws(() => service.getAutomaticStepSource(binding, basis), matches("NOT_SHARED"));
	assert.throws(() => service.submitAutomaticStep(proposal, basis, revision), matches("NOT_SHARED"));
	assert.throws(() => service.submit(proposal, basis), matches("VALIDATION_FAILED"));
	assert.throws(() => service.freezeAutomaticStepSource(binding, basis, Buffer.alloc(maxAutomaticStepBytes + 1)), matches("VALIDATION_FAILED"));
	assert.throws(() => service.freezeAutomaticStepSource(binding, basis, revision), matches("REVISION_CONFLICT"));
	assert.deepEqual(service.freezeAutomaticStepSource(binding, basis, source), sourceIdentity);
	assert.deepEqual(service.freezeAutomaticStepSource(binding, basis, source), sourceIdentity);
	const copied = service.getAutomaticStepSource(binding, basis);
	assert.deepEqual(copied, { ...sourceIdentity, bytes: source });
	copied.bytes[0] ^= 1;
	assert.deepEqual(service.getAutomaticStepSource(binding, basis).bytes, source);
	assert.equal(lstatSync(stepFile("main", binding, 3, "source.step")).mode & 0o777, 0o400);
	assert.equal(service.getAutomaticStepReceipt(proposal, basis), undefined);
	assert.throws(() => service.submitAutomaticStep(proposal, basis, source), matches("VALIDATION_FAILED"));
	assert.throws(() => service.submitAutomaticStep(proposal, basis, Buffer.alloc(maxAutomaticStepBytes + 1)), matches("VALIDATION_FAILED"));
	const receipt = service.submitAutomaticStep(proposal, basis, revision);
	const reopened = openCollaboration(local);
	assert.deepEqual(reopened.getAutomaticStepReceipt(proposal, basis), receipt);
	assert.deepEqual(reopened.submitAutomaticStep(proposal, basis, revision), receipt);
	assert.deepEqual(reopened.getAutomaticStep(binding, receipt.resultId, basis), revision);
	assert.equal(lstatSync(stepFile("main", binding, 4, "received.step")).mode & 0o777, 0o400);
	assert.throws(() => reopened.getAutomaticStepReceipt({ ...proposal, proposal: { ...proposal.proposal, markdown: "Different" } }, basis), matches("IDEMPOTENCY_CONFLICT"));
	assert.throws(() => reopened.getAutomaticStep(binding, receipt.resultId, { ...basis, draft: { changed: true } }), matches("REVISION_CONFLICT"));
	assert.throws(() => reopened.getAutomaticStep({ ...binding, taskId: "a".repeat(64) }, receipt.resultId, basis), matches("UNAUTHORIZED"));
	assert.deepEqual(Object.keys(reopened.getLocalHistory(binding.requestId)).sort(), ["continuations", "decisions", "history", "validations"]);
	const cad: CadRevision = {
		kind: "cadRevision", file: cadRevisionFile({ ...binding, resultId: receipt.resultId }), ...revisionIdentity,
		units: "mm", source: "downloadedStep", testedPairs: 0,
		bodies: [{ cadName: "body1", minMm: [0, 0, 0], maxMm: [100, 100, 20], volumeMm3: 200000, thinnestMm: 20, boxShaped: true }],
	};
	const report = reopened.validateCadResult(binding, receipt.resultId, basis, cad);
	assert.equal(report.validation.status, "ready");
	assert.match(report.explanationMarkdown, /Automatically received STEP/);
	assert.match(report.explanationMarkdown, new RegExp(sourceIdentity.sha256));
	const next = bindingOf(reopened.revise(binding, draft, basis));
	assert.throws(() => reopened.getAutomaticStepSource(binding, basis), matches("REVISION_CONFLICT"));
	assert.throws(() => reopened.getAutomaticStepSource(next, basis), matches("NOT_SHARED"));
	assert.throws(() => reopened.getAutomaticStep(next, receipt.resultId, basis), matches("REVISION_CONFLICT"));
	reopened.freezeAutomaticStepSource(next, basis, source);
	reopened.revoke(next);
	assert.throws(() => reopened.getAutomaticStepSource(next, basis), matches("REVOKED"));
	assert.equal(reopened.getHistory(binding.requestId).candidates.length, 1);
	console.log("ok automatic source scoped to explicit revision, verified immutable receipt and bytes, retry without download, P6 validation and revoke");

	for (const operation of ["source", "candidate"] as const) {
		for (const step of ["before-rename", "after-rename"] as const) {
			const name = `${operation}-${step}`;
			const prepared = publish(name, operation === "candidate");
			const result = spawnSync(process.execPath, [script, "--child", name, step, operation, JSON.stringify(prepared.binding)], {
				env: process.env, encoding: "utf8", timeout: 8_000,
			});
			assert.ifError(result.error);
			assert.equal(result.signal, "SIGKILL", result.stderr);
			const readback = openCollaboration(prepared.local);
			const staged = readdirSync(requestDir(name, prepared.binding)).filter(value => value.startsWith(".stage-"));
			const file = operation === "source" ? "source.step" : "received.step";
			const commitPath = stepFile(name, prepared.binding, operation === "source" ? 3 : 4, file);
			assert.equal(existsSync(commitPath), step === "after-rename");
			if (step === "before-rename") {
				assert.equal(staged.length, 1);
				assert.deepEqual(readFileSync(join(requestDir(name, prepared.binding), staged[0], file)), operation === "source" ? source : revision);
			}
			if (operation === "source") {
				if (step === "before-rename") assert.throws(() => readback.getAutomaticStepSource(prepared.binding, basis), matches("NOT_SHARED"));
				assert.deepEqual(readback.freezeAutomaticStepSource(prepared.binding, basis, source), sourceIdentity);
				assert.deepEqual(readback.getAutomaticStepSource(prepared.binding, basis).bytes, source);
			} else {
				const submission = submit(prepared.binding);
				const prior = readback.getAutomaticStepReceipt(submission, basis);
				assert.equal(!!prior, step === "after-rename");
				const saved = readback.submitAutomaticStep(submission, basis, revision);
				if (prior) assert.deepEqual(saved, prior);
				assert.deepEqual(readback.getAutomaticStep(prepared.binding, saved.resultId, basis), revision);
				assert.equal(readback.getHistory(prepared.binding.requestId).candidates.length, 1);
			}
		}
	}
	console.log("ok real process interruption around rename never separates bytes from their source or receipt");

	for (const corruption of ["missing", "tampered", "link", "hardlink", "unprotected", "extra"] as const) {
		const prepared = publish(corruption, true);
		const saved = prepared.service.submitAutomaticStep(submit(prepared.binding), basis, revision);
		const received = stepFile(corruption, prepared.binding, 4, "received.step");
		switch (corruption) {
			case "missing": unlinkSync(received); break;
			case "tampered": {
				chmodSync(received, 0o600);
				const changed = Buffer.from(revision);
				changed[0] ^= 1;
				writeFileSync(received, changed);
				chmodSync(received, 0o400);
				break;
			}
			case "link": {
				unlinkSync(received);
				symlinkSync(stepFile(corruption, prepared.binding, 3, "source.step"), received);
				break;
			}
			case "hardlink": linkSync(received, join(prepared.local.projectDir, "alias.step")); break;
			case "unprotected": chmodSync(received, 0o600); break;
			case "extra": writeFileSync(`${received}.extra`, "unexpected"); break;
		}
		assert.throws(() => openCollaboration(prepared.local).getAutomaticStep(prepared.binding, saved.resultId, basis), matches("STORAGE_CORRUPT"));
		rmSync(prepared.local.projectDir, { recursive: true, force: true });
	}
	console.log("ok missing, altered, linked, writable and unexpected STEP artifacts fail closed");
}
