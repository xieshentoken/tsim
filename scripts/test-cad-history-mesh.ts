import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { meshHistory, type MeshHistoryCache } from "../src/app/main/simulation-workflow/cad-history-mesh.ts";
import { sha256 } from "../src/app/main/simulation-workflow/execution-store.ts";
import { DecisionLog } from "../src/workflow/decisions.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "mesh-processing-history-")));
const task = randomUUID();
const folder = `.thermal/simulation-workflow/${task}`;
const source = sha256("synthetic STEP");
const specHash = sha256("synthetic setup");
const fingerprint = sha256("approved revision");
const receiptHash = sha256("verified inputs");
const previous = randomUUID();
const attempt = randomUUID();
const previousCase = `sample-00000001-${previous}`;
const currentCase = `sample-00000001-${attempt}`;
const returnedCase = "refined-sample";
const archiveFile = `${folder}/attempts/${previous}.json`;
const trialFile = `cases/${returnedCase}/.thermal/mesh-trial.json`;
const meshFile = `cases/${currentCase}/.thermal/mesh.json`;
const archived = { version: 1, taskId: task, stage: "failed", specHash, fingerprint, message: "Failed",
	updatedAt: new Date().toISOString(), attemptId: previous, caseName: previousCase,
	meshFailure: { phase: "mesh-check", message: "A low determinant cell in core", sourceSha256: source, caseDirectory: `cases/${previousCase}` } };
const quality = { mode: "strict", passed: true, exitCode: 0, regions: [{ name: "core", status: "passed" }] };
const report = { cells: 57, problems: [], checkMeshPassed: true, quality };
const trial = { operation: "Split one isolated prism", stepSha256: source, caseId: returnedCase, savedAt: new Date().toISOString(),
	hashes: { "mesh.msh": sha256("submitted mesh"), ".thermal/mesh.json": sha256(JSON.stringify(report)) } };
const current = { ...archived, meshFailure: undefined, stage: "mesh_ready", caseName: currentCase, attemptId: attempt, inputsHash: receiptHash,
	meshHash: sha256(JSON.stringify(report)), receivedMesh: { caseId: returnedCase, previousAttemptId: previous, sha256: trial.hashes["mesh.msh"] } };
const cache: MeshHistoryCache = new Map();
const read = (sha = source) => meshHistory(root, task, sha, undefined, cache);
function save(file: string, value: unknown) {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

try {
	save(archiveFile, archived);
	save(`${folder}/execution.json`, current);
	save(`${folder}/case-preparation.json`, { version: 1, taskId: task, stage: "mesh_ready", sourceSha256: source, sourceFile: "model.step",
		setupFingerprint: fingerprint, id: randomUUID(), case: { attemptId: attempt, directory: `cases/${currentCase}`, inputsSha256: receiptHash }, message: "Checked" });
	save(trialFile, trial);
	save(meshFile, report);
	const decisions = new DecisionLog(root, task);
	const confirm = { by: "user", kind: "user-confirmation", stage: "mesh", specHash,
		summary: "The user approved the proposed mesh retry.", evidence: [`preparation ${randomUUID()}`] } as const;
	decisions.append({ ...confirm, evidence: [...confirm.evidence] });
	decisions.append({ ...confirm, specHash: sha256("other spec"), evidence: [...confirm.evidence] });
	decisions.append({ ...confirm, by: "agent", kind: "finding", evidence: [...confirm.evidence] });
	decisions.append({ ...confirm, summary: "The user approved an unrelated preparation action.", evidence: [...confirm.evidence] });
	decisions.append({ ...confirm, evidence: [...confirm.evidence, `source STEP sha256 ${sha256("another STEP")}`] });
	const rows = read();
	assert.deepEqual(rows.map(e => e.title), ["Mesh retry approved", "Mesh preparation failed", "Returned mesh operation", "Strict mesh checks passed"]);
	assert.equal(rows[2]?.detail, trial.operation);
	assert.ok(rows.every(e => e.stepEffect === "unchanged"));
	assert.deepEqual(read(), rows);
	assert.deepEqual(read(sha256("other model")), []);
	assert.deepEqual(meshHistory(root, randomUUID(), source), []);
	assert.deepEqual(meshHistory(root, "../outside", source), []);

	// Invalidate the cached receipts independently. A broken operation must not erase an authentic result.
	save(trialFile, { ...trial, hashes: { "mesh.msh": sha256("changed") } });
	assert.ok(read().every(e => !e.id.startsWith("mesh-operation:")));
	save(trialFile, trial);
	save(meshFile, { ...report, cells: 51 });
	assert.ok(read().every(e => !e.id.startsWith("mesh-check:")));
	save(meshFile, report);
	save(archiveFile, { ...archived, taskId: randomUUID() });
	assert.ok(read().every(e => !e.id.startsWith("mesh-failure:")));
	save(archiveFile, archived);
	rmSync(join(root, trialFile));
	const external = join(root, "out-of-case-trial.json");
	writeFileSync(external, JSON.stringify(trial));
	symlinkSync(external, join(root, trialFile));
	assert.ok(read().every(e => !e.id.startsWith("mesh-operation:")));
	assert.ok(read().some(e => e.id.startsWith("mesh-check:")));
	rmSync(join(root, trialFile));
	save(trialFile, trial);

	// Before reception, a task-checked mesh may be shown alongside the genuine failed attempt.
	save(`${folder}/execution.json`, archived);
	const checked = { caseId: returnedCase, cells: 57, regions: ["core"] };
	save(`cases/${returnedCase}/.thermal/mesh.json`, report);
	const pending = meshHistory(root, task, source, checked, cache);
	assert.ok(pending.some(e => e.id === `mesh-failure:${previous}`));
	assert.ok(pending.some(e => e.id === `mesh-operation:${returnedCase}`));
	assert.ok(pending.some(e => e.id === `mesh-check:${returnedCase}`));
	assert.ok(meshHistory(root, task, source, { ...checked, caseId: "../../escape" }, cache).every(e => !e.id.startsWith("mesh-check:")));
	assert.ok(meshHistory(root, task, source).every(e => !e.id.startsWith("mesh-operation:")));

	// A changed spec can retain approvals via the original task/attempt evidence or a native source hash.
	const oldAttempt = randomUUID();
	const oldSpec = sha256("original settings before the mesher changed");
	const oldCase = `demo-12345678-${oldAttempt}`;
	save(`${folder}/attempts/${oldAttempt}.json`, { ...archived, specHash: oldSpec, attemptId: oldAttempt, caseName: oldCase,
		meshFailure: { ...archived.meshFailure, caseDirectory: `cases/${oldCase}` } });
	const legacy = decisions.append({ ...confirm, specHash: oldSpec, evidence: [...confirm.evidence] });
	const returnedApproval = decisions.append({ ...confirm, specHash: oldSpec, summary: "The user approved checking a mesh returned to this task.",
		evidence: [`attempt ${oldAttempt}`] });
	const nativeSource = decisions.append({ ...confirm, specHash: sha256("changed settings"), evidence: [...confirm.evidence, `source STEP sha256 ${source}`] });
	const recent = read();
	for (const approved of [legacy, returnedApproval, nativeSource]) assert.ok(recent.some(e => e.id === `mesh-decision:${approved.id}`));
	save(`${folder}/attempts/${oldAttempt}.json`, { ...archived, taskId: randomUUID() });
	const replaced = read();
	assert.ok(replaced.every(e => e.id !== `mesh-decision:${legacy.id}` && e.id !== `mesh-decision:${returnedApproval.id}`));
	assert.ok(replaced.some(e => e.id === `mesh-decision:${nativeSource.id}`));
	console.log("Task-bound mesh approvals, failed attempts, returned operations and strict acceptance passed.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
