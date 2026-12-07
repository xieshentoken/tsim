import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCloudReturnLocation } from "../src/app/main/cloud-return-location.ts";
import { ReviewCheckpointWatch, type CheckpointBinding } from "../src/app/main/review-checkpoint-watch.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-checkpoint-watch-")));
const watchers: ReviewCheckpointWatch[] = [];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, timeout = 4000) {
	const end = Date.now() + timeout;
	while (!test()) { if (Date.now() > end) throw new Error("Timed out waiting for checkpoint reconciliation."); await pause(25); }
}
const folder = (name: string) => { const path = join(scratch, name); mkdirSync(path, {recursive:true}); return path; };
const fingerprint = "a".repeat(64);
const binding = (exports: string, taskId = "task-one", fp = fingerprint): CheckpointBinding => ({
	project:"fixture-project", taskId, meshSha256:"b".repeat(64), sourceSha256:"c".repeat(64), specSha256:"d".repeat(64),
	cells:12, title:"Fixture grid", inputFingerprint:fp, gridArchive:join(exports, "thermal-review-grid.zip"), gridArchiveSha256:"e".repeat(64),
});
let serial = 0;
function zip(directory: string, iteration: number, fp = fingerprint, target?: string): string {
	const stage = folder(`zip-stage-${++serial}`);
	writeFileSync(join(stage, "checkpoint-manifest.json"), JSON.stringify({format:"thermal-review-checkpoint-v1", inputFingerprint:fp, latestTime:String(iteration), nonce:serial}));
	const output = target ?? join(directory, `thermal-checkpoint-${fp.slice(0,12)}-t${iteration}-${serial.toString(16).padStart(12,"0")}.zip`);
	rmSync(output, {force:true});
	execFileSync("/usr/bin/zip", ["-q", "-X", output, "checkpoint-manifest.json"], {cwd:stage});
	return output;
}
const create = (callback: ConstructorParameters<typeof ReviewCheckpointWatch>[0], downloads: string) => {
	const value = new ReviewCheckpointWatch(callback, downloads); watchers.push(value); return value;
};

try {
	const project = folder("project"), exports = folder("exports"), downloads = folder("downloads"), custom = folder("custom");
	await setCloudReturnLocation(project, custom);
	const received: {project:string; task:string; zip:string; iteration:number}[] = [];
	const accept = async (project: string, bound: CheckpointBinding, path: string) => {
		const meta = JSON.parse(execFileSync("/usr/bin/unzip", ["-p", path, "checkpoint-manifest.json"], {encoding:"utf8"}));
		received.push({project, task:bound.taskId, zip:path, iteration:Number(meta.latestTime)});
		if (Number(meta.latestTime) === 100) throw new Error("Synthetic host rejection is surfaced by host, never blindly replayed.");
	};
	const watch = create(accept, downloads);
	await watch.add(project, binding(exports));
	const first = zip(exports, 100);
	zip(exports, 200);
	watch.activate(project);
	await until(() => received.length === 2);
	assert.deepEqual(received.map(row => row.iteration), [100,200]);
	assert.ok(received.every(row => row.project === project && row.task === "task-one"));
	const chosen = zip(custom, 300);
	watch.refresh();
	await until(() => received.length === 3);
	assert.equal(received[2].zip, chosen);
	const duplicate = join(downloads, first.split("/").at(-1)!.replace(/\.zip$/, " (1).zip"));
	cpSync(first, duplicate);
	watch.refresh();
	await pause(800);
	assert.equal(received.length, 3);
	watch.close();
	const restored = create(accept, downloads);
	restored.activate(project);
	await pause(900);
	assert.equal(received.length, 3, "Restart must not replay unchanged old or rejected arrivals.");
	zip(exports, 100, fingerprint, first);
	restored.refresh();
	await until(() => received.length === 4);
	assert.equal(received[3].iteration, 100, "Changed archive bytes may be retried.");
	const partial = join(downloads, `thermal-checkpoint-${fingerprint.slice(0,12)}-t400-ffffffffffff.zip`);
	writeFileSync(partial, "download is incomplete");
	restored.refresh();
	await pause(700);
	assert.equal(received.length, 4);
	zip(downloads, 400, fingerprint, partial);
	restored.refresh();
	await until(() => received.length === 5);
	assert.equal(received[4].iteration, 400);
	const attempts = JSON.parse(readFileSync(join(project, ".thermal/cloud-returns/watch-attempts.json"), "utf8"));
	assert.equal(Object.keys(attempts.attempts).length, 5);
	restored.close();
	console.log("ok startup and custom/export/download arrival, ascending iterations, persistent byte dedup, rejected-attempt suppression and changed/partial ZIP repair");

	const ambiguousProject = folder("ambiguous-project"), ambiguousExports = folder("ambiguous-exports"), ambiguousDownloads = folder("ambiguous-downloads");
	const ambiguousReceived: string[] = [];
	const ambiguous = create(async (_project, bound) => { ambiguousReceived.push(bound.taskId); }, ambiguousDownloads);
	await ambiguous.add(ambiguousProject, binding(ambiguousExports, "task-left"));
	await ambiguous.add(ambiguousProject, binding(ambiguousExports, "task-right"));
	zip(ambiguousDownloads, 500);
	ambiguous.activate(ambiguousProject);
	await pause(800);
	assert.deepEqual(ambiguousReceived, [], "Identical cross-task fingerprints require manual scope selection.");
	const collision = fingerprint.slice(0,12) + "f".repeat(52);
	await ambiguous.add(ambiguousProject, binding(ambiguousExports, "task-collision", collision));
	zip(ambiguousDownloads, 600, collision);
	ambiguous.refresh();
	await until(() => ambiguousReceived.length === 1);
	assert.deepEqual(ambiguousReceived, ["task-collision"], "Full manifest identity must resolve filename-prefix collisions.");
	ambiguous.close();
	console.log("ok ambiguous cross-task binding refusal and full-fingerprint routing across filename-prefix collision");

	const interruptedProject = folder("interrupted-project"), interruptedExports = folder("interrupted-exports"), interruptedDownloads = folder("interrupted-downloads");
	let rejectPending: ((error: Error) => void) | undefined;
	let importing = false;
	const interrupted = create(async () => {
		importing = true;
		await new Promise<void>((_resolve, reject) => { rejectPending = reject; });
	}, interruptedDownloads);
	await interrupted.add(interruptedProject, binding(interruptedExports));
	const interruptedZip = zip(interruptedDownloads, 650);
	interrupted.activate(interruptedProject);
	await until(() => importing);
	const interruptedAttempts = join(interruptedProject, ".thermal/cloud-returns/watch-attempts.json");
	assert.equal(existsSync(interruptedAttempts), false, "An in-flight callback cannot be recorded as a settled attempt.");
	interrupted.close();
	rejectPending!(new Error("Host stopped its pending import during shutdown."));
	await pause(100);
	assert.equal(existsSync(interruptedAttempts), false, "Aborted work must remain retryable after restart.");
	let resumed = 0;
	const resume = create(async (_project, _binding, archive, sha256) => {
		assert.equal(archive, interruptedZip);
		assert.equal(sha256, createHash("sha256").update(readFileSync(archive)).digest("hex"));
		resumed++;
	}, interruptedDownloads);
	resume.activate(interruptedProject);
	await until(() => resumed === 1 && existsSync(interruptedAttempts));
	assert.equal(Object.values(JSON.parse(readFileSync(interruptedAttempts, "utf8")).attempts as Record<string, {status:string}>)[0].status, "succeeded");
	resume.close();
	console.log("ok shutdown during import leaves no durable attempt, restart retries it and callback receives the archive digest");

	const recoveryProject = folder("recovery-project"), recoveryExports = folder("recovery-exports"), recoveryDownloads = folder("recovery-downloads"), landing = folder("manual-landing");
	const unavailable = folder("unavailable-target"), recoveredTarget = folder("recovered-target"), thirdTarget = folder("third-target");
	await setCloudReturnLocation(recoveryProject, unavailable);
	let recoveries = 0, outputAvailable = false;
	const recover = create(async () => {
		recoveries++;
		if (!outputAvailable) throw new Error("The selected drive is unavailable.");
	}, recoveryDownloads);
	await recover.add(recoveryProject, {...binding(recoveryExports), landingDirectory:landing});
	zip(landing, 675);
	recover.activate(recoveryProject);
	await until(() => recoveries === 1);
	const recoveryAttempts = join(recoveryProject, ".thermal/cloud-returns/watch-attempts.json");
	await until(() => existsSync(recoveryAttempts));
	recover.refresh();
	await pause(650);
	assert.equal(recoveries, 1, "A settled failure must not spin on an unchanged destination.");
	recover.close();
	const restartRecovery = create(async () => { recoveries++; if (!outputAvailable) throw new Error("Drive still unavailable."); }, recoveryDownloads);
	restartRecovery.activate(recoveryProject);
	await pause(700);
	assert.equal(recoveries, 1, "The same failed destination remains deduplicated after restart.");
	outputAvailable = true;
	await setCloudReturnLocation(recoveryProject, recoveredTarget);
	restartRecovery.refresh();
	await until(() => recoveries === 2);
	await pause(100);
	assert.deepEqual(Object.values(JSON.parse(readFileSync(recoveryAttempts, "utf8")).attempts as Record<string, {status:string}>).map(row => row.status).sort(), ["failed", "succeeded"]);
	await setCloudReturnLocation(recoveryProject, thirdTarget);
	restartRecovery.refresh();
	await pause(650);
	assert.equal(recoveries, 2, "Success remains deduplicated independently of later destination changes.");
	restartRecovery.close();
	console.log("ok manual landing folder discovery, destination-specific failed-attempt recovery and destination-independent success dedup");

	const lateProject = folder("late-project"), lateExports = folder("late-exports"), lateDownloads = join(scratch, "late-downloads");
	let polled = 0;
	const periodic = create(async () => { polled++; }, lateDownloads);
	await periodic.add(lateProject, binding(lateExports));
	periodic.activate(lateProject);
	await pause(600);
	mkdirSync(lateDownloads);
	zip(lateDownloads, 700);
	await until(() => polled === 1, 6500);
	periodic.close();
	zip(lateDownloads, 800);
	periodic.refresh();
	await pause(600);
	assert.equal(polled, 1);
	console.log("ok periodic reconciliation discovers an initially missing downloads directory, and close stops all future arrivals");
} finally {
	for (const watch of watchers) watch.close();
	rmSync(scratch, {recursive:true, force:true});
}
