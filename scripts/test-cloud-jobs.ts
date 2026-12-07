import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudJobRequest } from "../src/app/shared/cloud-job.ts";
import { TaskCloudJobs } from "../src/app/main/simulation-workflow/cloud-jobs.ts";
import { CloudJobReturnIssue, type CloudJobBackend, type CloudJobRemote } from "../src/app/main/simulation-workflow/cloud-job-backend.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cloud-jobs-")));
const target = { id: "colab-fixture", identity: "target-configuration-1", label: "Standard CPU test target",
	maxCores: 2, maxMemoryGiB: 8, maxWallMinutes: 120, price: { ratePerHour: 0.6, currency: "USD" } };
const fingerprint = "a".repeat(64);
const attemptId = randomUUID();
const exportId = randomUUID();
const request: CloudJobRequest = { attemptId, targetId: target.id, cores: 2, memoryGiB: 4, wallMinutes: 45 };
const inputFingerprint = "b".repeat(64);
const observedUsage = { computeUnitsPerHour: 0.12, activeAssignments: 1, observedAt: "2026-11-26T08:00:00.000Z" };
const resultManifest = '{"test":"full P1 manifest"}';

function fixture(taskId: string, canSafelyResume = false, canPreview = false) {
	const project = join(scratch, taskId);
	mkdirSync(project);
	const counts = { identify: 0, accountUsage: 0, upload: 0, submit: 0, resume: 0, launches: 0, query: 0, cancel: 0, cancelUnconfirmed: 0, download: 0, preview: 0, imported: 0 };
	let actualTarget = target.identity;
	let session = "boot-1";
	let currentMesh = true;
	let remote: CloudJobRemote | undefined;
	let uploaded = false;
	let uploadedJobId: string | undefined;
	const controls = {
		uploadInterrupted: false, replaceMeshDuringUpload: false, mutatePackage: false,
		loseBeforeAcceptance: false, loseSubmissionAck: false, unavailableQuery: false, loseCancelAck: false, usageUnavailable: false,
		interruptDownload: false, badRemoteReturn: false, invalidReturn: false, scopeIsCurrent: true,
		wrongPreviewTask: false, changedPreview: false, changedReturnManifest: false,
		uploadGate: undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
		queryGate: undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
	};
	const assertDestination = (destination: string) => assert.equal(destination, session);
	const backend: CloudJobBackend = {
		target,
		identify: async () => { counts.identify++; return session; },
		accountUsage: async () => {
			counts.accountUsage++;
			if (controls.usageUnavailable) throw new Error("The account observation is unavailable");
			return observedUsage;
		},
		upload: async (job, directory, signal, progress) => {
			counts.upload++;
			assertDestination(job.destinationIdentity);
			assert.equal(job.exportId, exportId);
			assert.equal(job.inputFingerprint, inputFingerprint);
			assert.equal(directory, join(project, "input-fixture"));
			progress({ bytes: 25, totalBytes: 50 });
			if (controls.uploadInterrupted) throw new Error("Upload disconnected");
			await controls.uploadGate?.(signal);
			if (controls.replaceMeshDuringUpload) currentMesh = false;
			uploaded = true;
			uploadedJobId = job.jobId;
			progress({ bytes: 50, totalBytes: 50 });
		},
		submit: async job => {
			counts.submit++;
			assert.ok(uploaded);
			assertDestination(job.destinationIdentity);
			assert.equal(job.jobId, uploadedJobId);
			if (controls.loseBeforeAcceptance) throw new Error("Disconnected before delivery");
			counts.launches++;
			remote = { id: "42", status: "queued" };
			if (controls.loseSubmissionAck) throw new Error("Submission reply disconnected");
			return remote;
		},
		resumeSubmission: !canSafelyResume ? undefined : async job => {
			counts.resume++;
			assertDestination(job.destinationIdentity);
			if (!uploaded || job.jobId !== uploadedJobId) return undefined;
			if (remote) return remote;
			counts.launches++;
			return remote = { id: "42", status: "queued" };
		},
		query: async (job, id, signal) => {
			counts.query++;
			assertDestination(job.destinationIdentity);
			if (controls.unavailableQuery) return undefined;
			if (id) assert.equal(id, "42");
			await controls.queryGate?.(signal);
			return remote;
		},
		cancel: async (job, id) => {
			counts.cancel++;
			assertDestination(job.destinationIdentity);
			assert.equal(id, "42");
			if (controls.loseCancelAck) throw new Error("Cancellation reply disconnected");
			return remote = { id, status: "cancelled" };
		},
		cancelUnconfirmed: !canSafelyResume ? undefined : async job => {
			counts.cancelUnconfirmed++;
			assertDestination(job.destinationIdentity);
			if (!uploaded || job.jobId !== uploadedJobId) return undefined;
			remote = { id: "42", status: "cancelled" };
			if (controls.loseCancelAck) throw new Error("Cancellation was committed but acknowledgment was lost");
			return remote;
		},
		downloadPreview: !canPreview ? undefined : async (job, id) => {
			counts.preview++;
			assertDestination(job.destinationIdentity);
			assert.equal(job.jobId, uploadedJobId);
			assert.equal(id, "42");
			return {
				format: "thermal-cloud-temperature-preview-v1", jobId: job.jobId, remoteJobId: id,
				taskId: controls.wrongPreviewTask ? "another-task" : taskId, attemptId, exportId, inputFingerprint,
				destinationIdentity: job.destinationIdentity,
				resultManifestSha256: createHash("sha256").update(resultManifest).digest("hex"),
				data: { finalTime: "201", cells: 1000, fullResultBytes: 100, temperatureK: { min: 300, max: 320, mean: controls.changedPreview ? 313 : 312 },
					samples: [{ region: "part1", x: 0, y: 0, z: 0, temperatureK: 300 }, { region: "part2", x: 1, y: 2, z: 3, temperatureK: 320 }] },
			};
		},
		download: async (job, id, directory, _signal, progress) => {
			counts.download++;
			assertDestination(job.destinationIdentity);
			assert.equal(id, "42");
			progress({ bytes: 77, totalBytes: 100 });
			if (controls.interruptDownload) throw new Error("Return disconnected");
			if (controls.badRemoteReturn) throw new CloudJobReturnIssue("The Colab return package failed its checksum.");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "result-manifest.json"), controls.changedReturnManifest ? "{}" : resultManifest);
			progress({ bytes: 100, totalBytes: 100 });
		},
	};
	const checkCloudJobSource = async (setup: string, attempt: string, signal: AbortSignal) => {
		signal.throwIfAborted();
		if (!currentMesh || setup !== fingerprint || attempt !== attemptId) throw new Error("The checked mesh changed");
	};
	const evidence = {
		checkCloudJobSource,
		cloudJobPackage: async (_job: string, setup: string, attempt: string, signal: AbortSignal) => {
			await checkCloudJobSource(setup, attempt, signal);
			return { directory: join(project, "input-fixture"), exportId, inputFingerprint, bytes: controls.mutatePackage ? 51 : 50, cells: 1000 };
		},
		importCloudJob: async (_path: string, setup: string, expected: { exportId: string; inputFingerprint: string; cores: number }) => {
			counts.imported++;
			assert.equal(setup, fingerprint);
			assert.deepEqual(expected, { exportId, inputFingerprint, cores: 2, analysisPlan: null });
			if (controls.invalidReturn) throw new Error("Return does not pass native verification");
			return "thermal-fixture@123";
		},
	};
	const factory = (id?: string) => !id || id === target.id ? { ...backend, target: { ...target, identity: actualTarget } } : undefined;
	return { newHost: () => new TaskCloudJobs(project, taskId, evidence, factory),
		foreignTask: () => new TaskCloudJobs(project, taskId + "-other", evidence, factory),
		counts, controls, jobPath: (id: string) => join(project, ".thermal", "simulation-workflow", taskId, "cloud", "jobs", id),
		setState: (status: CloudJobRemote["status"]) => { remote = { id: "42", status }; },
		setTarget: (id: string) => { actualTarget = id; }, setBoot: (id: string) => { session = id; },
		restoreMesh: () => { currentMesh = true; },
		checkScope: () => { if (!controls.scopeIsCurrent) throw new Error("The active task changed"); } };
}

try {
	const first = fixture("approval-reconnect-cancel");
	let host = first.newHost();
	assert.equal(host.status(), undefined);
	assert.deepEqual(host.target(), Object.fromEntries(Object.entries(target).filter(([key]) => key !== "identity")));
	await assert.rejects(host.prepare({ ...request, attemptId: randomUUID() }, fingerprint), /mesh changed/);
	await assert.rejects(host.prepare({ ...request, targetId: "other-target" }, fingerprint), /current configured/);
	await assert.rejects(host.prepare({ ...request, cores: 3 }, fingerprint), /destination's limits/);
	assert.equal(host.status(), undefined);
	const [review, duplicate] = await Promise.all([host.prepare(request, fingerprint), host.prepare(request, fingerprint)]);
	assert.equal(review.id, duplicate.id);
	assert.equal(review.status, "awaiting-approval");
	assert.equal(review.offer?.inputBytes, 50);
	assert.deepEqual(review.offer?.estimatedCost, { amount: 0.45, currency: "USD" });
	assert.deepEqual(review.offer?.accountUsage, observedUsage);
	assert.equal(first.counts.identify, 1);
	assert.equal(first.counts.accountUsage, 1);
	assert.equal(first.counts.upload, 0);
	assert.equal(first.counts.submit, 0);
	assert.equal(host.blocksLocalStart(attemptId), false);
	const approval = { jobId: review.id, approvalDigest: review.approvalDigest! };
	await assert.rejects(first.foreignTask().approve(approval), /belongs/);
	await assert.rejects(fixture("foreign-project").newHost().approve(approval), /belongs/);
	await assert.rejects(host.approve({ ...approval, approvalDigest: "c".repeat(64) }), /reviewed resources changed/);
	first.controls.scopeIsCurrent = false;
	await assert.rejects(host.approve(approval, first.checkScope), /active task changed/);
	assert.equal(first.counts.upload, 0);
	first.controls.scopeIsCurrent = true;
	first.controls.uploadInterrupted = true;
	const uploading = await host.approve(approval, first.checkScope);
	assert.equal(uploading.status, "uploading");
	assert.equal(uploading.disconnected, true);
	assert.equal(uploading.progress?.bytes, 25);
	assert.equal(host.blocksLocalStart(attemptId), true);
	assert.equal(host.blocksLocalStart(randomUUID()), false);
	assert.equal(first.counts.submit, 0);

	host = first.newHost();
	assert.equal((await host.reconnect(review.id)).status, "uploading");
	assert.equal((await host.approve(approval)).status, "uploading");
	assert.equal(first.counts.query, 0);
	assert.equal(first.counts.upload, 1);
	first.controls.uploadInterrupted = false;
	first.controls.mutatePackage = true;
	assert.equal((await host.resume(review.id)).status, "uploading");
	assert.equal(first.counts.upload, 1);
	first.controls.mutatePackage = false;
	first.controls.replaceMeshDuringUpload = true;
	assert.equal((await host.resume(review.id)).status, "uploading");
	assert.equal(first.counts.submit, 0);
	first.controls.replaceMeshDuringUpload = false;
	first.restoreMesh();
	first.controls.uploadGate = async () => { first.controls.scopeIsCurrent = false; };
	assert.equal((await host.resume(review.id, first.checkScope)).status, "uploading");
	assert.equal(first.counts.submit, 0);
	first.controls.uploadGate = undefined;
	first.controls.scopeIsCurrent = true;
	first.controls.loseSubmissionAck = true;
	assert.equal((await host.resume(review.id)).status, "submission-unknown");
	assert.equal(first.counts.submit, 1);

	host = first.newHost();
	assert.equal((await host.resume(review.id)).status, "submission-unknown");
	assert.equal((await host.approve(approval)).status, "submission-unknown");
	first.controls.unavailableQuery = true;
	assert.equal((await host.reconnect(review.id)).status, "submission-unknown");
	assert.equal(first.counts.submit, 1);
	first.controls.unavailableQuery = false;
	assert.equal((await host.reconnect(review.id)).remoteJobId, "42");
	first.setState("running");
	const queryCount = first.counts.query;
	let releaseQuery!: () => void;
	const blockedQuery = new Promise<void>(resolve => { releaseQuery = resolve; });
	first.controls.queryGate = () => blockedQuery;
	const observation = host.reconnect(review.id);
	const refresh = host.reconnect(review.id);
	assert.equal(refresh, observation, "manual refresh joins the in-flight observation");
	releaseQuery();
	assert.equal((await refresh).status, "running");
	assert.equal(first.counts.query, queryCount + 1);
	first.controls.queryGate = undefined;
	first.setTarget("replacement-configuration");
	assert.equal((await host.reconnect(review.id)).disconnected, true);
	assert.equal(first.counts.submit, 1);
	first.setTarget(target.identity);
	first.setBoot("replacement-runtime");
	assert.equal((await host.reconnect(review.id)).disconnected, true);
	first.setBoot("boot-1");
	first.controls.loseCancelAck = true;
	let queryStarted!: () => void;
	const readyToCancel = new Promise<void>(resolve => { queryStarted = resolve; });
	first.controls.queryGate = signal => new Promise((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		queryStarted();
	});
	const interruptedObservation = host.reconnect(review.id);
	await readyToCancel;
	assert.equal((await host.cancel(review.id)).status, "cancelling");
	assert.equal((await interruptedObservation).disconnected, true, "cancellation preempts the observation");
	first.controls.queryGate = undefined;
	host = first.newHost();
	assert.equal((await host.reconnect(review.id)).status, "cancelling");
	assert.equal(first.counts.cancel, 1);
	first.controls.loseCancelAck = false;
	assert.equal((await host.cancel(review.id)).status, "cancelled");
	assert.equal((await host.cancel(review.id)).status, "cancelled");
	assert.equal(first.counts.cancel, 2);
	assert.equal(host.blocksLocalStart(attemptId), false);
	assert.equal(first.counts.accountUsage, 1);
	assert.deepEqual(host.status()?.offer?.accountUsage, observedUsage);
	const replacement = await host.prepare(request, fingerprint);
	assert.notEqual(replacement.id, review.id);
	assert.equal(first.counts.accountUsage, 2);
	await assert.rejects(host.approve(approval), /belongs/);
	assert.equal(first.counts.submit, 1);
	console.log("ok independent approval, persisted transfer resume, pre-submit mesh and scope validation, lost acknowledgement, original target binding, reconnect and idempotent cancellation");

	const paused = fixture("cancel-active-upload");
	host = paused.newHost();
	const pausedReview = await host.prepare(request, fingerprint);
	let uploadEntered!: () => void;
	const entered = new Promise<void>(resolve => { uploadEntered = resolve; });
	paused.controls.uploadGate = signal => new Promise((_, reject) => {
		uploadEntered();
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	const approving = host.approve({ jobId: pausedReview.id, approvalDigest: pausedReview.approvalDigest! });
	await entered;
	assert.equal((await host.cancel(pausedReview.id)).status, "cancelled");
	await approving;
	assert.equal(paused.counts.submit, 0);
	assert.equal(paused.counts.cancel, 0);
	console.log("ok local cancellation interrupts the active upload and prevents scheduler submission");

	const interrupted = fixture("claim-before-submit");
	host = interrupted.newHost();
	const claimedReview = await host.prepare(request, fingerprint);
	interrupted.controls.uploadInterrupted = true;
	await host.approve({ jobId: claimedReview.id, approvalDigest: claimedReview.approvalDigest! });
	// Model a process loss after the exclusive claim and before the status receipt is published.
	mkdirSync(join(scratch, "claim-before-submit", ".thermal/simulation-workflow/claim-before-submit/cloud/jobs", claimedReview.id, "submit.claim"));
	host = interrupted.newHost();
	assert.equal(host.status()?.status, "submission-unknown");
	assert.equal((await host.resume(claimedReview.id)).status, "submission-unknown");
	assert.equal((await host.cancel(claimedReview.id)).status, "cancelling");
	assert.equal(interrupted.counts.query, 1);
	assert.equal(interrupted.counts.submit + interrupted.counts.cancel, 0);
	assert.equal(host.blocksLocalStart(attemptId), true);
	console.log("ok restart between exclusive claim and submission receipt stays unresolved without replay");

	for (const wasAccepted of [false, true]) {
		const safe = fixture(wasAccepted ? "resume-accepted-without-ack" : "resume-lost-before-delivery", true);
		host = safe.newHost();
		const reviewable = await host.prepare(request, fingerprint);
		safe.controls.loseBeforeAcceptance = !wasAccepted;
		safe.controls.loseSubmissionAck = wasAccepted;
		const unknown = await host.approve({ jobId: reviewable.id, approvalDigest: reviewable.approvalDigest! });
		assert.equal(unknown.status, "submission-unknown");
		assert.equal(unknown.canResumeSubmission, true);
		safe.controls.unavailableQuery = true;
		assert.equal((await host.reconnect(unknown.id)).status, "submission-unknown");
		assert.equal(safe.counts.resume, 0);
		assert.equal(safe.counts.launches, Number(wasAccepted));
		host = safe.newHost();
		safe.setBoot("foreign-boot");
		assert.equal((await host.resume(unknown.id)).status, "submission-unknown");
		assert.equal(safe.counts.launches, Number(wasAccepted));
		safe.setBoot("boot-1");
		const resumed = await host.resume(unknown.id);
		assert.equal(resumed.id, unknown.id);
		assert.equal(resumed.remoteJobId, "42");
		assert.equal(resumed.status, "queued");
		assert.equal((await host.resume(unknown.id)).status, "queued");
		assert.deepEqual([safe.counts.submit, safe.counts.launches], [1, 1]);
	}
	console.log("ok explicit same-ID resume recovers both pre-delivery and post-acceptance interruption on a capable original destination");

	const cancelledBeforeAccept = fixture("cancel-before-acceptance", true);
	host = cancelledBeforeAccept.newHost();
	const toCancel = await host.prepare(request, fingerprint);
	cancelledBeforeAccept.controls.loseBeforeAcceptance = true;
	assert.equal((await host.approve({ jobId: toCancel.id, approvalDigest: toCancel.approvalDigest! })).status, "submission-unknown");
	cancelledBeforeAccept.setBoot("replacement-boot");
	assert.equal((await host.cancel(toCancel.id)).status, "cancelling");
	assert.equal(host.blocksLocalStart(attemptId), true);
	cancelledBeforeAccept.setBoot("boot-1");
	cancelledBeforeAccept.controls.loseCancelAck = true;
	host = cancelledBeforeAccept.newHost();
	assert.equal((await host.cancel(toCancel.id)).status, "cancelling");
	assert.equal((await host.reconnect(toCancel.id)).status, "cancelled");
	assert.equal((await host.resume(toCancel.id)).status, "cancelled");
	assert.equal((await host.cancel(toCancel.id)).status, "cancelled");
	assert.equal(host.blocksLocalStart(attemptId), false);
	assert.equal(cancelledBeforeAccept.counts.launches, 0);
	assert.equal(cancelledBeforeAccept.counts.cancelUnconfirmed, 2);
	assert.equal(cancelledBeforeAccept.counts.cancel, 0);
	assert.equal(cancelledBeforeAccept.counts.resume, 0);
	console.log("ok cancellation of an uploaded job lost before acceptance requires the original runtime and recovers its durable result after a lost reply");

	const resolution = fixture("retrieve-by-same-job");
	host = resolution.newHost();
	const prepared = await host.prepare(request, fingerprint);
	assert.equal((await host.approve({ jobId: prepared.id, approvalDigest: prepared.approvalDigest! })).status, "queued");
	await assert.rejects(host.retrieve(prepared.id), /finish/);
	await assert.rejects(host.retrieve(randomUUID()), /belongs/);
	resolution.setState("succeeded");
	assert.equal((await host.reconnect(prepared.id)).status, "succeeded");
	resolution.controls.badRemoteReturn = true;
	const corrupt = await host.retrieve(prepared.id);
	assert.equal(corrupt.status, "succeeded");
	assert.equal(corrupt.disconnected, false);
	assert.match(corrupt.message, /failed its checksum/);
	assert.equal(resolution.counts.imported, 0);
	resolution.controls.badRemoteReturn = false;
	resolution.controls.interruptDownload = true;
	const firstTransfer = await host.retrieve(prepared.id);
	assert.equal(firstTransfer.status, "downloading");
	assert.equal(firstTransfer.progress?.bytes, 77);
	host = resolution.newHost();
	resolution.controls.interruptDownload = false;
	resolution.controls.invalidReturn = true;
	assert.equal((await host.retrieve(prepared.id)).status, "succeeded");
	assert.equal(resolution.counts.download, 3);
	resolution.controls.invalidReturn = false;
	resolution.setTarget("unconfigured");
	const imported = await resolution.newHost().retrieve(prepared.id);
	assert.equal(imported.runId, "thermal-fixture@123");
	assert.equal(imported.status, "imported");
	assert.deepEqual(await resolution.newHost().retrieve(prepared.id), imported);
	assert.equal(resolution.counts.download, 3);
	assert.equal(resolution.counts.imported, 2);

	const layered = fixture("layered-temperature-return", false, true);
	host = layered.newHost();
	const solve = await host.prepare(request, fingerprint);
	await host.approve({ jobId: solve.id, approvalDigest: solve.approvalDigest! });
	const cache = join(layered.jobPath(solve.id), "temperature-preview.json");
	layered.setState("succeeded");
	layered.controls.wrongPreviewTask = true;
	assert.equal((await host.reconnect(solve.id)).previewStatus, "unavailable", "a different task cannot publish a preview");
	assert.equal(existsSync(cache), false);
	layered.controls.wrongPreviewTask = false;
	const light = await host.reconnect(solve.id);
	assert.equal(light.previewStatus, "ready");
	assert.equal(light.status, "succeeded");
	assert.equal(light.runId, undefined);
	assert.equal(light.resultPreview?.temperatureK.mean, 312);
	assert.deepEqual([layered.counts.preview, layered.counts.download, layered.counts.imported], [2, 0, 0]);
	layered.setTarget("offline");
	assert.deepEqual(layered.newHost().status()?.resultPreview, light.resultPreview, "cache is available offline after reopen");
	assert.deepEqual((await layered.newHost().reconnect(solve.id)).resultPreview, light.resultPreview);
	assert.equal(layered.counts.preview, 2);
	assert.equal(layered.foreignTask().status(), undefined);

	writeFileSync(cache, "{}");
	assert.equal(layered.newHost().status()?.previewStatus, "unavailable", "the saved digest prevents tampered preview display");
	layered.setTarget(target.identity);
	layered.controls.changedPreview = true;
	assert.equal((await layered.newHost().reconnect(solve.id)).previewStatus, "unavailable", "a published preview cannot change");
	layered.controls.changedPreview = false;
	assert.deepEqual((await layered.newHost().reconnect(solve.id)).resultPreview, light.resultPreview);

	layered.controls.changedReturnManifest = true;
	const mismatchedReturn = await layered.newHost().retrieve(solve.id);
	assert.equal(mismatchedReturn.status, "succeeded");
	assert.equal(layered.counts.imported, 0);
	assert.deepEqual(mismatchedReturn.resultPreview, light.resultPreview);
	layered.controls.changedReturnManifest = false;
	const verified = await layered.newHost().retrieve(solve.id);
	assert.equal(verified.status, "imported");
	assert.equal(verified.runId, "thermal-fixture@123");
	assert.deepEqual(verified.resultPreview, light.resultPreview);
	assert.deepEqual([layered.counts.download, layered.counts.imported], [2, 1]);
	console.log("ok layered preview is task-bound, available offline, tamper-checked and independent of full result import");

	const timeout = fixture("timeout-terminal");
	host = timeout.newHost();
	timeout.controls.usageUnavailable = true;
	const limit = await host.prepare(request, fingerprint);
	assert.equal(limit.offer?.accountUsage, undefined);
	assert.equal(timeout.counts.accountUsage, 1);
	await host.approve({ jobId: limit.id, approvalDigest: limit.approvalDigest! });
	timeout.setState("timed-out");
	assert.equal((await host.reconnect(limit.id)).status, "timed-out");
	assert.equal((await timeout.newHost().cancel(limit.id)).status, "timed-out");
	await assert.rejects(host.retrieve(limit.id), /finish/);
	assert.equal(timeout.counts.submit, 1);
	assert.equal(timeout.counts.download, 0);
	console.log("ok same-ID resumed download, verification retry from the durable local result, and terminal timeout");
} finally { rmSync(scratch, { recursive: true, force: true }); }
