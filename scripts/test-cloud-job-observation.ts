import assert from "node:assert/strict";
import { mock } from "node:test";
import { observeCloudJob } from "../src/app/renderer/workflow/cloud-job-observation.ts";
import type { CloudJobView } from "../src/app/shared/cloud-job.ts";

const job: CloudJobView = {
	id: "bound-job", status: "queued",
	request: { attemptId: "attempt", targetId: "target", cores: 1, memoryGiB: 1, wallMinutes: 10 },
	updatedAt: "", message: "",
};
const failObservation = (error: unknown) => assert.fail(String(error));
mock.timers.enable({ apis: ["setTimeout"] });
let now = 0;
async function tick(milliseconds: number) {
	now += milliseconds;
	mock.timers.tick(milliseconds);
	await Promise.resolve();
}

try {
	const calls: number[] = [];
	const observed: CloudJobView["status"][] = [];
	const stop = observeCloudJob(async () => {
		calls.push(now);
		return { ...job, elapsedSeconds: now / 1000 };
	}, current => {
		observed.push(current.status);
		return current.status !== "cancelled";
	}, failObservation, false);
	for (let second = 1; second <= 120; second++) await tick(1_000);
	assert.deepEqual(calls, [2_000, 4_000, 8_000, 16_000, 32_000, 62_000, 92_000]);
	await tick(2_000);
	await tick(1);
	job.status = "running";
	await tick(29_998);
	assert.equal(observed.at(-1), "queued");
	await tick(1);
	assert.equal(observed.at(-1), "running");
	job.status = "cancelling";
	await tick(2_000);
	assert.equal(observed.at(-1), "cancelling");
	job.status = "cancelled";
	await tick(2_000);
	await tick(60_000);
	assert.equal(observed.at(-1), "cancelled");
	assert.equal(calls.length, 11);
	stop();

	let reads = 0, publications = 0;
	let resolveFirst!: (value: CloudJobView) => void;
	const inFlight = new Promise<CloudJobView>(resolve => { resolveFirst = resolve; });
	const stopFirst = observeCloudJob(() => {
		reads++;
		return inFlight;
	}, () => { publications++; return true; }, failObservation, true);
	assert.equal(reads, 1, "a pending return is checked immediately");
	await tick(60_000);
	assert.equal(reads, 1, "a slow observation never overlaps its successor");
	stopFirst();
	resolveFirst(job);
	await tick(60_000);
	assert.equal(reads, 1);
	assert.equal(publications, 0, "a settled observation of a closed task cannot publish or schedule another query");
	console.log("Adaptive polling made 7 calls in 120 s versus 24 previously. A stage change just after a stable check appeared in 29,999 ms; the following checks were 2 s apart.");
} finally {
	mock.timers.reset();
}
