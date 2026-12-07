import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskCloudJobs } from "../src/app/main/simulation-workflow/cloud-jobs.ts";
import { acceptedMpiMesh, checkCloudMpiRequest, CloudMpiUnsupported, recommendCloudMpi } from "../src/app/main/simulation-workflow/cloud-mpi.ts";
import type { CloudJobBackend, CloudJobBinding, CloudJobRemote } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";
import type { CloudJobApproval, CloudMpiTrialRequest } from "../src/app/shared/cloud-job.ts";
import { CLOUD_MPI_TRIAL_RECEIPT, type CloudMpiTrialReceipt } from "../src/app/shared/cloud-mpi.ts";

const project = realpathSync(mkdtempSync(join(tmpdir(), "thermal-mpi-")));
const taskId = "test-mpi-task";
const target = { id: "test-colab", identity: "saved-config", label: "Colab CPU", maxCores: 8, maxMemoryGiB: 8, maxWallMinutes: 120 };
const capacity = { destinationIdentity: "d".repeat(64), cores: 8, cpuQuotaCores: 8.5, memoryAvailableGiB: 7, diskFreeBytes: 16000000000 };
const fingerprint = "f".repeat(64), attemptId = randomUUID(), exportId = randomUUID(), inputFingerprint = "a".repeat(64);
const source = { cells: 90090, meshSha256: "a".repeat(64), inputsSha256: "b".repeat(64),
	regions: [{ name: "solid", cells: 90000 }, { name: "tiny", cells: 90 }] };
const request: CloudMpiTrialRequest = { kind: "mpi-trial", targetId: target.id, attemptId, ranks: [1, 2], cores: 2,
	memoryGiB: 1, iterations: 6, wallMinutes: 2 };
const getAdvice = (mesh = source, available = capacity) => recommendCloudMpi(target, attemptId, fingerprint, mesh, available);
assert.equal(getAdvice().recommendedRanks, 1);
assert.equal(getAdvice().maxRanks, 8);
assert.doesNotThrow(() => checkCloudMpiRequest(getAdvice(), 2, 1));
const larger = { ...source, cells: 560000, regions: [{ name: "wide", cells: 510000 }, { name: "narrow", cells: 50000 }] };
const reduced = { ...capacity, cores: 3, cpuQuotaCores: 3.7 };
assert.equal(getAdvice(larger, reduced).recommendedRanks, 3);
assert.equal(getAdvice(larger, { ...reduced, memoryAvailableGiB: 1.5 }).maxRanks, 2);
assert.equal(getAdvice(larger, { ...capacity, memoryAvailableGiB: 0.2 }).recommendedRanks, undefined);
assert.throws(() => checkCloudMpiRequest(getAdvice(larger, reduced), 4, 2), /at most 3/);
assert.throws(() => checkCloudMpiRequest(getAdvice(), 2, 0.25), /Choose at least/);
assert.equal(getAdvice({ ...source, regions: [{ name: "solid", cells: 90089 }, { name: "tiny", cells: 1 }] }).maxRanks, 1);
assert.equal(acceptedMpiMesh(source, [{ name: "solid" }, { name: "tiny" }]).regions, undefined);
assert.throws(() => acceptedMpiMesh(source, [{ name: "tiny", cells: 89 }]), /disagree/);
assert.throws(() => acceptedMpiMesh({ ...source, cells: 5 }, source.regions), /invalid regional cell counts/);
assert.deepEqual(acceptedMpiMesh(source, source.regions).regions, source.regions);
assert.equal(recommendCloudMpi(target, attemptId, fingerprint, { ...source, regions: undefined }, capacity).recommendedRanks, 1);
console.log("ok MPI recommendation applies effective CPU, memory and accepted regional cell counts while permitting a safe override");

const counts = { capacity: 0, packages: 0, uploads: 0, submits: 0, cancels: 0, receipts: 0, formalReturns: 0 };
let mesh: Omit<typeof source, "regions"> & { regions?: typeof source.regions } = source, meshExists = true;
let mpiUnsupported = false, capacityOffline = false;
let observation = capacity, remote: CloudJobRemote, binding: CloudJobBinding;
let loseSubmit = true, wrongReceipt: "runtime" | "iterations" | undefined;
const failFormalReturn = async (): Promise<never> => { counts.formalReturns++; throw new Error("The trial cannot process a formal result."); };
const backend: CloudJobBackend = {
	target,
	identify: async () => observation.destinationIdentity,
	mpiCapacity: async () => { counts.capacity++; if (capacityOffline) throw new Error("CLI offline"); return observation; },
	upload: async job => { binding = job; counts.uploads++; assert.equal(job.mode, "mpi-trial"); },
	submit: async job => {
		counts.submits++;
		remote = { id: job.jobId, status: "running" };
		if (loseSubmit) throw new Error("Acknowledgment lost");
		return remote;
	},
	resumeSubmission: async () => remote,
	query: async () => remote,
	cancel: async job => { counts.cancels++; return remote = { id: job.jobId, status: "cancelled" }; },
	downloadMpiTrial: async job => {
		counts.receipts++;
		const receipt: CloudMpiTrialReceipt = {
			format: "thermal-cloud-mpi-trial-v1", openfoam: "OpenCFD-v2512", jobId: job.jobId, exportId, inputFingerprint,
			trial: job.trial!, capacity: wrongReceipt === "runtime" ? { ...capacity, destinationIdentity: "e".repeat(64) } : capacity,
			wallSeconds: request.wallMinutes * 60, memoryGiB: request.memoryGiB,
			groups: request.ranks.map(ranks => ({
				ranks, iterations: wrongReceipt === "iterations" ? 3 : request.iterations, elapsedMs: 60 / ranks,
				msPerIteration: (wrongReceipt === "iterations" ? 20 : 10) / ranks, decompositionMs: ranks === 1 ? 0 : 8,
				peakSampledSolverTreeRssBytes: ranks === 1 ? null : 123456, rssSamples: ranks === 1 ? 0 : 10,
				workCaseAllocatedBytes: 4000000 * ranks, solverLogSha256: String(ranks).repeat(64),
			})),
		};
		return JSON.stringify(receipt);
	},
	download: failFormalReturn,
	downloadPreview: failFormalReturn,
};
const checkCloudJobSource = async (setup: string, attempt: string) => {
	if (!meshExists || setup !== fingerprint || attempt !== attemptId) throw new Error("Checked mesh is stale.");
};
const evidence = {
	checkCloudJobSource,
	cloudMpiMesh: async (setup: string, attempt: string) => {
		await checkCloudJobSource(setup, attempt);
		if (mpiUnsupported) throw new CloudMpiUnsupported("MPI recommendations and trials are unavailable for this Case.");
		return mesh;
	},
	cloudJobPackage: async (_id: string, setup: string, attempt: string, _signal: AbortSignal, _create: boolean, purpose?: "mpi-trial") => {
		await checkCloudJobSource(setup, attempt);
		counts.packages++;
		assert.ok(!purpose || purpose === "mpi-trial");
		return { directory: project, exportId, inputFingerprint, bytes: 50, cells: source.cells };
	},
	importCloudJob: failFormalReturn,
};
const create = (slot: "job" | "mpi-trial") => new TaskCloudJobs(project, taskId, evidence, () => backend, slot);
const approvalFor = (view: { id: string; approvalDigest?: string }): CloudJobApproval => ({ jobId: view.id, approvalDigest: view.approvalDigest! });

try {
	const formal = create("job");
	let trial = create("mpi-trial");
	await assert.rejects(formal.prepare(request, fingerprint), /separate MPI trial approval/);
	for (const invalid of [{ ...request, ranks: [2, 1] }, { ...request, iterations: 101 }, { ...request, wallMinutes: 11 }])
		await assert.rejects(trial.prepare(invalid, fingerprint), /valid cloud resource limits/);
	const advice = await trial.mpiRecommendation(target.id, attemptId, fingerprint);
	assert.equal(advice.recommendedRanks, 1);
	assert.equal(counts.packages + counts.uploads + counts.submits, 0);

	const reviewed = await trial.prepare(request, fingerprint);
	const approval = approvalFor(reviewed);
	assert.equal(reviewed.status, "awaiting-approval");
	assert.equal(counts.uploads + counts.submits, 0);
	await assert.rejects(formal.approve(approval), /current request/);
	await assert.rejects(trial.approve({ ...approval, approvalDigest: "0".repeat(64) }), /current approval/);
	observation = { ...capacity, destinationIdentity: "e".repeat(64) };
	await assert.rejects(trial.approve(approval), /runtime changed/);
	observation = { ...capacity, cpuQuotaCores: 1.9, cores: 1 };
	await assert.rejects(trial.approve(approval), /at most 1/);
	observation = capacity;
	mesh = { ...source, inputsSha256: "c".repeat(64) };
	await assert.rejects(trial.approve(approval), /frozen solver inputs changed/);
	meshExists = false;
	await assert.rejects(trial.approve(approval), /stale/);
	meshExists = true;
	mesh = source;
	assert.equal(counts.uploads + counts.submits, 0);

	const [submitted, duplicate] = await Promise.all([trial.approve(approval), trial.approve(approval)]);
	assert.equal(submitted.status, "submission-unknown");
	assert.deepEqual(submitted, duplicate);
	assert.equal(counts.submits, 1);
	assert.equal(formal.status(), undefined);
	assert.equal(formal.blocksLocalStart(attemptId), false);
	trial = create("mpi-trial");
	assert.equal((await trial.resume(reviewed.id)).status, "running");
	assert.equal(counts.submits, 1);
	assert.deepEqual(binding!.trial, { taskId, attemptId, setupFingerprint: fingerprint, cells: source.cells, ranks: [1, 2],
		iterations: request.iterations, meshSha256: source.meshSha256, inputsSha256: source.inputsSha256 });
	remote = { id: reviewed.id, status: "succeeded" };
	wrongReceipt = "runtime";
	assert.equal((await trial.reconnect(reviewed.id)).mpiTrialReceipt, undefined);
	wrongReceipt = "iterations";
	assert.equal((await trial.reconnect(reviewed.id)).mpiTrialReceipt, undefined);
	wrongReceipt = undefined;
	const result = await trial.reconnect(reviewed.id);
	assert.deepEqual(result.mpiTrialReceipt?.groups.map(group => [group.ranks, group.iterations]), [[1, 6], [2, 6]]);
	assert.equal(result.resultPreview, undefined);
	assert.equal(result.runId, undefined);
	const receiptPath = join(project, ".thermal", "simulation-workflow", taskId, "cloud", "jobs", reviewed.id, CLOUD_MPI_TRIAL_RECEIPT);
	const saved = readFileSync(receiptPath);
	assert.deepEqual(create("mpi-trial").status()?.mpiTrialReceipt, result.mpiTrialReceipt);
	writeFileSync(receiptPath, "{}");
	assert.equal(create("mpi-trial").status()?.mpiTrialReceipt, undefined);
	assert.deepEqual((await create("mpi-trial").retrieve(reviewed.id)).mpiTrialReceipt, result.mpiTrialReceipt);
	assert.deepEqual(readFileSync(receiptPath), saved);
	assert.equal(counts.formalReturns, 0);

	const problemTask = "mpi-preparation-problems";
	const reopened = (slot: "job" | "mpi-trial") => new TaskCloudJobs(project, problemTask, evidence, () => backend, slot);
	const badTrial = reopened("mpi-trial");
	const launches = counts.uploads + counts.submits;
	const probes = counts.capacity;
	mesh = { ...source, cells: 1 };
	const invalid = await badTrial.prepare(request, fingerprint);
	assert.equal(invalid.status, "preparing");
	assert.equal(invalid.disconnected, false);
	assert.match(invalid.message, /local checked mesh lacks valid MPI evidence/);
	assert.equal(counts.capacity, probes, "invalid local evidence is rejected before contacting Colab");
	assert.equal(reopened("mpi-trial").status()?.message, invalid.message);
	await assert.rejects(badTrial.approve({ jobId: invalid.id, approvalDigest: "0".repeat(64) }), /approval/);
	mesh = { ...source, regions: undefined };
	const unmeasured = await reopened("mpi-trial").resume(invalid.id);
	assert.equal(unmeasured.disconnected, false);
	assert.match(unmeasured.message, /needs measured cell counts/);
	mesh = source;
	capacityOffline = true;
	const offline = await reopened("mpi-trial").resume(invalid.id);
	assert.equal(offline.disconnected, true);
	assert.match(offline.message, /Could not read MPI capacity/);
	assert.equal(reopened("mpi-trial").status()?.message, offline.message);
	capacityOffline = false;
	assert.equal((await reopened("mpi-trial").resume(invalid.id)).status, "awaiting-approval");
	assert.equal((await reopened("mpi-trial").cancel(invalid.id)).status, "cancelled");
	mpiUnsupported = true;
	await assert.rejects(reopened("mpi-trial").mpiRecommendation(target.id, attemptId, fingerprint), /unavailable for this Case/);
	const unsupportedTrial = await reopened("mpi-trial").prepare(request, fingerprint);
	assert.match(unsupportedTrial.message, /unavailable for this Case/);
	assert.equal(unsupportedTrial.disconnected, false);
	const ordinary = await reopened("job").prepare({ attemptId, targetId: target.id, cores: 1, memoryGiB: 1, wallMinutes: 30 }, fingerprint);
	assert.equal(ordinary.status, "awaiting-approval");
	assert.equal(ordinary.offer?.mpi, undefined);
	mpiUnsupported = false;
	assert.equal(counts.uploads + counts.submits, launches);
	// Preparation and cancellation of a new trial never overwrite the formal job pointer.
	const formalReview = await formal.prepare({ attemptId, targetId: target.id, cores: 1, memoryGiB: 1, wallMinutes: 30 }, fingerprint);
	assert.equal(formalReview.status, "awaiting-approval");
	assert.equal(trial.status()?.id, reviewed.id);
	loseSubmit = false;
	const next = await trial.prepare(request, fingerprint);
	await assert.rejects(trial.approve(approval), /current request/);
	assert.equal((await trial.approve(approvalFor(next))).status, "running");
	assert.equal((await trial.cancel(next.id)).status, "cancelled");
	assert.equal((await trial.approve(approvalFor(next))).status, "cancelled");
	assert.equal(formal.status()?.id, formalReview.id);
	assert.equal(counts.uploads, 2);
	assert.equal(counts.submits, 2);
	assert.equal(counts.cancels, 1);
	assert.equal(counts.formalReturns, 0);
	console.log("ok separate approval, stale binding refusal, once-only submit, cancel, restart and verified receipt recovery with formal state isolated");
} finally { rmSync(project, { recursive: true, force: true }); }
