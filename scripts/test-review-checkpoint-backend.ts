/** Actual watcher → service → ZIP verification → persistent typed surface acceptance, synthetic inputs only. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ReviewCheckpointService } from "../src/app/main/review-checkpoint-service.ts";
import { openCheckpoint, type CheckpointBasis } from "../src/app/main/review-checkpoint-results.ts";
import type { CheckpointBinding } from "../src/app/main/review-checkpoint-watch.ts";
import type { ReviewGridCheckpoint } from "../src/app/shared/review-grid-checkpoint.ts";
import { checkpointFixture } from "./lib/checkpoint-fixture.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const root = await realpath(await mkdtemp(join(tmpdir(), "thermal-checkpoint-backend-")));
const dir = join(root, "project"), downloads = join(root, "downloads"), exports = join(root, "exports"), custom = join(root, "chosen-storage");
const arrived: ReviewGridCheckpoint[] = [];
let service = new ReviewCheckpointService(checkpoint => arrived.push(checkpoint), downloads);
const scope = { project: "synthetic-checkpoint-project", taskId: "task_a" };
const basis: CheckpointBasis = { ...scope, meshSha256: "a".repeat(64), specSha256: "b".repeat(64), sourceSha256: "d".repeat(64), cells: 4, title: "Synthetic backend acceptance" };
const waitFor = async (label: string, condition: () => Promise<boolean>) => {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) { if (await condition()) return; await delay(100); }
	throw new Error(`Timed out: ${label}; status ${JSON.stringify(await service.status(dir, scope))}`);
};
try {
	await Promise.all([dir, downloads, exports, custom].map(path => mkdir(path, { recursive: true })));
	const fixture = checkpointFixture();
	const gridBytes = await fixture.grid.generateAsync({ type: "nodebuffer" });
	const checkpointBytes = await fixture.checkpoint.generateAsync({ type: "nodebuffer" });
	const gridPath = join(exports, "thermal-review-grid.zip");
	await writeFile(gridPath, gridBytes);
	basis.inputFingerprint = fixture.fingerprint;
	basis.gridArchiveSha256 = sha(gridBytes);
	const binding: CheckpointBinding = { ...basis, inputFingerprint: fixture.fingerprint, gridArchive: gridPath, gridArchiveSha256: sha(gridBytes) };
	const initial = await service.status(dir, scope);
	assert.equal(initial.usingProjectDefault, true);
	assert.equal(initial.destination, join(dir, "cases"));
	assert.equal(initial.checkpoints.length, 0);
	await service.bind(dir, binding);
	service.activate(dir);

	const checkpointName = (iteration: number, suffix = "123456789abc") => `thermal-checkpoint-${fixture.fingerprint.slice(0, 12)}-t${iteration}-${suffix}.zip`;
	const firstZip = join(downloads, checkpointName(1));
	await writeFile(firstZip + ".crdownload", checkpointBytes);
	await delay(400);
	assert.equal(arrived.length, 0, "Partial browser downloads must not become results");
	await rename(firstZip + ".crdownload", firstZip);
	await waitFor("automatic browser return", async () => (await service.status(dir, scope)).checkpoints.length === 1);
	assert.equal(arrived.length, 1, "A completed bound ZIP must emit one arrival without a manual import");
	const first = (await service.status(dir, scope)).checkpoints[0];
	assert.ok(first.path.startsWith(join(dir, "cases", "colab-checkpoints") + "/"));
	assert.equal(first.iteration, 1);
	assert.equal(first.converged, false);
	assert.equal(first.validationStatus, "independent-checkpoint");
	assert.equal(sha(await readFile(join(first.path, "thermal-review-grid.zip"))), sha(gridBytes));
	assert.equal(sha(await readFile(join(first.path, "thermal-checkpoint.zip"))), sha(checkpointBytes));
	assert.deepEqual((await readdir(first.path)).sort(), ["checkpoint.json", "provenance.json", "temperature-surface.v8", "thermal-checkpoint.zip", "thermal-review-grid.zip"]);
	const opened = await openCheckpoint(dir, scope, first.id);
	assert.equal(opened.view.reviewGridCheckpoint?.id, first.id);
	assert.equal(opened.view.bundle.preview, undefined);
	assert.ok(opened.view.bundle.patches[0].positionsMm instanceof Float32Array);
	assert.ok(opened.view.bundle.patches[0].temperatureC instanceof Float32Array);
	assert.ok(opened.view.bundle.patches[0].triangles instanceof Uint32Array);
	assert.ok(Math.abs(opened.view.bundle.patches.find(p => p.region === "solid_a" && p.patch === "wall")!.temperatureC[0] - 76.85) < 1e-4);
	const provenance = JSON.parse(await readFile(join(first.path, "provenance.json"), "utf8"));
	assert.equal(provenance.provenance.inputFingerprint, fixture.fingerprint);
	assert.equal(provenance.provenance.archiveSha256.checkpoint, sha(checkpointBytes));

	// A browser duplicate and an explicit repeat select the existing verified identity.
	await writeFile(join(downloads, checkpointName(1, "abcdefabcdef")), checkpointBytes);
	await delay(1200);
	assert.equal(arrived.length, 1);
	const choose = async (kind: "checkpoint" | "grid") => kind === "checkpoint" ? firstZip : gridPath;
	const duplicate = await service.manual(dir, basis, choose, async () => {}, downloads);
	assert.equal(duplicate?.id, first.id);
	assert.equal(arrived.length, 1);

	await service.setLocation(dir, custom);
	const changed = await service.status(dir, scope);
	assert.equal(changed.destination, custom);
	assert.equal(changed.usingProjectDefault, false);
	assert.equal(changed.checkpoints[0].path, first.path, "Storage changes must preserve previous publications");
	const secondFixture = checkpointFixture(2);
	const secondBytes = await secondFixture.checkpoint.generateAsync({ type: "nodebuffer" });
	await writeFile(join(downloads, checkpointName(2)), secondBytes);
	await waitFor("automatic custom destination return", async () => (await service.status(dir, scope)).checkpoints.length === 2);
	assert.equal(arrived.length, 2);
	const second = (await service.status(dir, scope)).checkpoints.find(c => c.iteration === 2)!;
	assert.ok(second.path.startsWith(join(custom, "colab-checkpoints") + "/"));
	assert.equal(sha(await readFile(join(second.path, "thermal-checkpoint.zip"))), sha(secondBytes));
	assert.equal((await service.manual(dir, basis, choose, async () => {}, downloads))?.path, first.path, "Repeat after destination change must reuse the old verified location");

	// Explicit project history permits another task to inspect a saved checkpoint, without changing its ownership.
	const scopeB = { ...scope, taskId: "task_b" };
	const history = await openCheckpoint(dir, scopeB, first.id);
	assert.equal(history.checkpoint.taskId, scope.taskId);
	assert.deepEqual(history.view.workflowScope, scopeB);
	await assert.rejects(openCheckpoint(dir, { ...scope, project: "foreign-project" }, first.id), /Invalid saved checkpoint record/);
	await assert.rejects(service.manual(dir, { ...basis, meshSha256: "e".repeat(64) }, choose, async () => {}, downloads), /do not match/);
	assert.equal((await service.status(dir, scope)).checkpoints.length, 2);
	assert.match((await service.status(dir, scope)).error ?? "", /do not match/);

	const foreign = checkpointFixture();
	foreign.checkpoint.file("checkpoint-manifest.json", JSON.stringify({ ...foreign.cm, inputFingerprint: "e".repeat(64) }));
	const foreignZip = join(root, "foreign.zip");
	await writeFile(foreignZip, await foreign.checkpoint.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(service.manual(dir, basis, async kind => kind === "checkpoint" ? foreignZip : gridPath, async () => {}, root), /different input manifest/);
	assert.equal((await service.status(dir, scope)).checkpoints.length, 2);
	const foreignLanding = join(downloads, checkpointName(9, "eeeeeeeeeeee"));
	await writeFile(foreignLanding, await readFile(foreignZip));
	await waitFor("foreign browser return inspected", async () => {
		try { const saved = JSON.parse(await readFile(join(dir, ".thermal/cloud-returns/watch-inspected.json"), "utf8")); return saved.files[foreignLanding]?.result?.fingerprint === "e".repeat(64); }
		catch { return false; }
	});
	assert.equal((await service.status(dir, scope)).checkpoints.length, 2, "A matching filename cannot authorize a foreign checkpoint manifest");
	await assert.rejects(service.manual(dir, basis, choose, async () => { throw new Error("selection changed"); }, downloads), /selection changed/);

	await waitFor("durable watcher arrivals", async () => {
		try { const saved = JSON.parse(await readFile(join(dir, ".thermal/cloud-returns/watch-attempts.json"), "utf8")); return Object.values(saved.attempts).filter((row: any) => row.status === "succeeded").length >= 2; }
		catch { return false; }
	});
	await service.close();
	const restartArrivals: ReviewGridCheckpoint[] = [];
	service = new ReviewCheckpointService(checkpoint => restartArrivals.push(checkpoint), downloads);
	service.activate(dir);
	const restarted = await service.status(dir, scope);
	assert.equal(restarted.destination, custom);
	assert.equal(restarted.checkpoints.length, 2);
	assert.equal((await openCheckpoint(dir, scope, first.id)).checkpoint.path, first.path);
	await delay(1200);
	assert.equal(restartArrivals.length, 0, "Restart must not reimport prior successful watcher returns");
	const thirdBytes = await checkpointFixture(3).checkpoint.generateAsync({ type: "nodebuffer" });
	await writeFile(join(custom, checkpointName(3)), thirdBytes);
	await waitFor("persisted binding and selected-folder watcher after restart", async () => (await service.status(dir, scope)).checkpoints.length === 3);
	assert.equal(restartArrivals.length, 1);
	const third = (await service.status(dir, scope)).checkpoints.find(c => c.iteration === 3)!;
	assert.equal(sha(await readFile(join(third.path, "thermal-checkpoint.zip"))), sha(thirdBytes));
	assert.equal((await openCheckpoint(dir, scope, third.id)).view.bundle.time, "3");
	const differentTask = await service.manual(dir, { ...basis, ...scopeB }, choose, async () => {}, downloads);
	assert.ok(differentTask && differentTask.id !== first.id);
	assert.equal(differentTask.taskId, "task_b");
	assert.ok(differentTask.path.startsWith(join(custom, "colab-checkpoints") + "/"));
	assert.equal((await service.status(dir, scopeB)).checkpoints.length, 1);
	assert.equal((await service.status(dir, scope)).checkpoints.length, 3);
	const arrivalsBeforeAmbiguity = restartArrivals.length;
	const ambiguousZip = join(custom, checkpointName(4));
	await writeFile(ambiguousZip, await checkpointFixture(4).checkpoint.generateAsync({ type: "nodebuffer" }));
	await waitFor("ambiguous return inspected", async () => {
		try { const saved = JSON.parse(await readFile(join(dir, ".thermal/cloud-returns/watch-inspected.json"), "utf8")); return saved.files[ambiguousZip]?.result?.iteration === 4; }
		catch { return false; }
	});
	assert.equal(restartArrivals.length, arrivalsBeforeAmbiguity, "An archive shared by multiple task bindings must not be routed to an arbitrary task");
	assert.equal((await service.status(dir, scope)).checkpoints.length, 3);

	// A bound arrival with the wrong project basis rejects through the real watcher and notifies status listeners.
	const rejectedDir = join(root, "wrong-basis-project"), rejectedDownloads = join(root, "wrong-basis-downloads");
	await Promise.all([rejectedDir, rejectedDownloads].map(path => mkdir(path)));
	const rejectedEvents: unknown[] = [], changedScopes: unknown[] = [];
	const rejectedService = new ReviewCheckpointService(value => rejectedEvents.push(value), rejectedDownloads, changed => changedScopes.push(changed));
	try {
		await rejectedService.bind(rejectedDir, { ...binding, meshSha256: "e".repeat(64) });
		rejectedService.activate(rejectedDir);
		await writeFile(join(rejectedDownloads, checkpointName(1)), checkpointBytes);
		await waitFor("wrong-basis watcher error", async () => /do not match/.test((await rejectedService.status(rejectedDir, scope)).error ?? ""));
		assert.equal((await rejectedService.status(rejectedDir, scope)).checkpoints.length, 0);
		assert.equal(rejectedEvents.length, 0);
		assert.ok(changedScopes.length >= 2, "Import start and failure must notify status listeners");
	} finally { await rejectedService.close(); }
	assert.equal((await readdir(join(custom, "colab-checkpoints"))).filter(name => name.startsWith(".import-")).length, 0, "Success and rejection must clean staging directories");
	assert.ok(!(await readdir(join(dir, ".thermal"))).includes("simulation-workflow"), "Checkpoint arrival must not create or adopt a solver execution");
	console.log("PASS real synthetic watcher arrivals, default/custom raw storage, typed persisted reopening, duplicate identity, task/project isolation, rejected inputs and restart reconciliation");
} finally { await service.close(); await rm(root, { recursive: true, force: true }); }
