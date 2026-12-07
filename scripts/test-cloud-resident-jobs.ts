import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudJobBackend, CloudJobBinding } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";
import { TaskCloudJobs } from "../src/app/main/simulation-workflow/cloud-jobs.ts";
import { sha256 } from "../src/app/main/simulation-workflow/execution-store.ts";
import { checkedResidentMeshReceipt } from "../src/engine/cloud-handoff/resident-contract.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-resident-jobs-")));
const taskId = "original";
const fingerprint = sha256("reviewed setup");
const recipeHash = sha256("frozen native recipe");
const meshInput = sha256("mesh package");
const solveInput = sha256("solver configuration");
const solveExport = randomUUID();
const target = { id: "cpu", identity: "cpu-config", label: "CPU", maxCores: 2, maxMemoryGiB: 8, maxWallMinutes: 120 };
const firstRuntime = sha256("first assignment");
let assignment = firstRuntime;
let revision = 4;
let wrongReceipt = false;
let loseAcknowledgement = true;
const counters = { meshStarts: 0, receipt: 0, uploadSolve: 0, solveStarts: 0, download: 0, nativeImport: 0 };
const jobsById = new Map<string, CloudJobBinding>();
const approval = (job: { id: string; approvalDigest?: string }) => ({ jobId: job.id, approvalDigest: job.approvalDigest! });
const directory = (id: string) => join(root, ".thermal", "simulation-workflow", taskId, "cloud", "jobs", id);

function rawReceipt(job: CloudJobBinding, suppliedRecipe = recipeHash) {
	return JSON.stringify({
		format: "thermal-cloud-resident-mesh-v1", openfoam: "OpenCFD-v2512", geometry: "exact-structured-box-grid",
		jobId: job.jobId, handoffId: job.exportId, inputFingerprint: job.inputFingerprint,
		destinationIdentity: job.destinationIdentity, setupFingerprint: fingerprint, recipeHash: suppliedRecipe,
		checkMeshSha256: sha256("strict checkMesh log"), cells: 8, meshBytes: 320,
		regions: [{ name: "solid", kind: "solid", cells: 8, min: [0, 0, 0], max: [1, 1, 1], points: 27, faces: 36 }],
		quality: { mode: "strict", passed: true, exitCode: 0, problems: [], regions: [{ name: "solid", status: "passed", cells: 8, findings: [] }] },
		patches: [{ region: "solid", name: "exterior", type: "wall", faces: 24, areaM2: 6 }], interfaces: [],
		files: ["points", "faces", "owner", "neighbour", "boundary"].map(name => ({ path: "constant/solid/polyMesh/" + name, bytes: 64, sha256: sha256(name) })),
	});
}

const backend: CloudJobBackend = {
	target,
	identify: async () => assignment,
	async upload(job) {
		assert.equal(job.destinationIdentity, assignment);
		if (job.mode === "resident-solve") {
			counters.uploadSolve++;
			const mesh = jobsById.get(job.residentSource!.meshJobId)!;
			assert.equal(job.residentSource?.receiptSha256, sha256(rawReceipt(mesh)));
		} else assert.equal(job.mode, "resident-mesh");
	},
	async submit(job) {
		assert.equal(jobsById.has(job.jobId), false);
		jobsById.set(job.jobId, job);
		if (job.mode === "resident-mesh") counters.meshStarts++;
		else {
			counters.solveStarts++;
			if (loseAcknowledgement) { loseAcknowledgement = false; throw new Error("The launcher response was lost."); }
		}
		return { id: job.jobId, status: "succeeded" };
	},
	async query(job) {
		assert.equal(job.destinationIdentity, assignment);
		return jobsById.has(job.jobId) ? { id: job.jobId, status: "succeeded" } : undefined;
	},
	async cancel(job) { return { id: job.jobId, status: "cancelled" }; },
	async downloadMeshReceipt(job) { counters.receipt++; return rawReceipt(job, wrongReceipt ? sha256("other recipe") : recipeHash); },
	async download(job, remoteId, path) {
		assert.equal(job.mode, "resident-solve");
		assert.equal(job.jobId, remoteId);
		assert.equal(counters.solveStarts, 1);
		counters.download++;
		mkdirSync(path);
	},
};
let online = true;
const open = (task = taskId) => new TaskCloudJobs(root, task, {
	cloudJobPackage: async () => { throw new Error("Ordinary cloud export should not run."); },
	checkCloudJobSource: async () => { throw new Error("The resident mesh is unavailable locally."); },
	importCloudJob: async () => { throw new Error("Only resident import can use the receipt."); },
	cloudMeshJobPackage: async (id, setup, _signal, _create, retainOnTarget) => {
		assert.equal(setup, fingerprint);
		assert.equal(retainOnTarget, true);
		return { directory: directory(id), exportId: id, inputFingerprint: meshInput, bytes: 100, cells: 8 };
	},
	checkCloudMeshJobSource: async (_setup, _signal, _id, approvedRevision) => assert.equal(approvedRevision, revision),
	checkCloudResidentReceipt: async (raw, setup, expected) => {
		if (revision !== expected.revision) throw new Error("The setup revision changed.");
		return checkedResidentMeshReceipt(raw, { jobId: expected.jobId, handoffId: expected.exportId,
			destinationIdentity: expected.destinationIdentity, inputFingerprint: expected.inputFingerprint, setupFingerprint: setup, recipeHash });
	},
	checkCloudResidentSource: async (setup, expected) => {
		if (revision !== expected.revision) throw new Error("The setup revision changed.");
		assert.equal(setup, fingerprint);
		assert.equal(expected.receiptSha256, sha256(readFileSync(join(directory(expected.jobId), "resident-mesh-receipt.json"))));
	},
	cloudResidentJobPackage: async (id, _setup, expected) => {
		assert.equal(expected.destinationIdentity, assignment);
		return { directory: directory(id), exportId: solveExport, inputFingerprint: solveInput, bytes: 96, cells: 8 };
	},
	importCloudResidentJob: async (_source, setup, expected, mesh) => {
		assert.equal(setup, fingerprint);
		assert.equal(expected.exportId, solveExport);
		assert.equal(mesh.revision, revision);
		counters.nativeImport++;
		return "verified-case@112";
	},
}, () => online ? backend : undefined);

try {
	let jobs = open();
	const mesh = await jobs.prepare({ kind: "mesh", retainOnTarget: true, revision, specHash: fingerprint,
		targetId: target.id, cores: 1, memoryGiB: 2, wallMinutes: 15 }, fingerprint);
	assert.equal(mesh.status, "awaiting-approval");
	assert.equal(counters.meshStarts + counters.solveStarts, 0);
	assert.equal((await jobs.approve(approval(mesh))).status, "succeeded");
	assert.equal(counters.meshStarts, 1);
	wrongReceipt = true;
	assert.equal((await jobs.reconnect(mesh.id)).status, "succeeded");
	assert.equal(existsSync(join(directory(mesh.id), "resident-mesh-receipt.json")), false);
	wrongReceipt = false;
	revision++;
	assert.equal((await jobs.retrieve(mesh.id)).status, "succeeded");
	revision--;
	const ready = await jobs.retrieve(mesh.id);
	assert.equal(ready.status, "imported");
	assert.equal(ready.meshAttemptId, undefined);
	assert.equal(ready.runId, undefined);
	assert.equal(ready.residentMesh?.jobId, mesh.id);
	assert.equal(ready.residentMesh?.meshFiles, 5);
	assert.equal(jobs.pendingResidentOutcome(fingerprint), true);
	assert.equal(jobs.pendingResidentOutcome(sha256("unrelated setup")), false);
	assert.equal(counters.download + counters.solveStarts, 0);
	online = false;
	jobs = open();
	assert.deepEqual(jobs.status()?.residentMesh, ready.residentMesh);
	assert.equal(jobs.blocksLocalStart(mesh.id), false);
	online = true;
	const request = { kind: "resident-solve", meshJobId: mesh.id, targetId: target.id, cores: 2, memoryGiB: 4, wallMinutes: 30 } as const;
	await assert.rejects(open("different-task").prepare(request, fingerprint), /saved cloud job/);
	await assert.rejects(jobs.prepare(request, sha256("different setup")), /original target and setup/);
	assignment = sha256("replacement assignment");
	const held = await jobs.prepare(request, fingerprint);
	assert.equal(held.status, "preparing");
	assert.match(held.message, /original runtime/);
	assert.equal(held.approvalDigest, undefined);
	assert.equal(counters.uploadSolve, 0);
	assignment = firstRuntime;
	const solve = await jobs.resume(held.id);
	assert.equal(solve.status, "awaiting-approval");
	assert.equal(counters.solveStarts, 0);
	await assert.rejects(jobs.approve(approval(mesh)), /no longer belongs/);
	revision++;
	await assert.rejects(jobs.approve(approval(solve)), /revision changed/);
	assert.equal(counters.uploadSolve, 0);
	revision--;
	const planFile = join(root, ".thermal", "simulation-workflow", taskId, "engineering-plan.json");
	writeFileSync(planFile, '{"plans":[null]}');
	await assert.rejects(jobs.approve(approval(solve)), /saved analysis plan could not be verified/);
	assert.equal(jobs.status()?.status, "awaiting-approval");
	assert.equal(counters.uploadSolve + counters.solveStarts, 0);
	rmSync(planFile);
	assert.equal((await jobs.approve(approval(solve))).status, "submission-unknown");
	writeFileSync(planFile, '{"plans":[null]}');
	jobs = open();
	assert.equal((await jobs.reconnect(solve.id)).status, "succeeded");
	assert.equal((await jobs.approve(approval(solve))).status, "succeeded");
	assert.equal(counters.solveStarts, 1);
	revision++;
	await assert.rejects(jobs.retrieve(solve.id), /revision changed/);
	assert.equal(counters.download, 0);
	revision--;
	assert.equal((await jobs.retrieve(solve.id)).runId, "verified-case@112");
	assert.equal(jobs.pendingResidentOutcome(fingerprint), false);
	assert.equal((await jobs.retrieve(solve.id)).runId, "verified-case@112");
	assert.equal((await jobs.prepare(request, fingerprint)).id, solve.id);
	assert.equal(counters.download, 1);
	assert.equal(counters.nativeImport, 1);
	assert.equal(counters.solveStarts, 1);
	console.log("ok bounded resident mesh acceptance, offline restart, separate approvals, stale revision and replacement runtime checks, lost acknowledgement and idempotent verified full return");
} finally {
	rmSync(root, { recursive: true, force: true });
}
