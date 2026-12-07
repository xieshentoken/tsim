import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { TaskSimulationExecution, type SimulationExecutionSetup } from "../src/app/main/simulation-workflow/execution.ts";
import { bindRunPlan, PlanStore, readRunPlan, type PlanInput } from "../src/workflow/analysis-plan.ts";
import { SimulationExecutionStore } from "../src/app/main/simulation-workflow/execution-store.ts";
import { caseDirectory, initializeCaseDirectory } from "../src/engine/case-directory.ts";
import type { MeshReport, ResourceEstimate, RunState, SimulationEngine } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { chatHistory } from "../src/app/main/chat-history.ts";
import { recordSolverResult } from "../src/app/main/simulation-workflow/solver-result-notice.ts";
import { writeSolverPrecheckFixture } from "./lib/solver-precheck-fixture.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-simulation-execution-")));
const fingerprint = "a".repeat(64);
const spec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
const mesh: MeshReport = {
	cells: 300, regions: [{ name: "plate", kind: "solid", cells: 50 }, { name: "air", kind: "fluid", cells: 250 }],
	checkMeshPassed: true, problems: [], conformalInterfaces: [{ regions: ["plate", "air"], faces: 5 }],
};
const estimate: ResourceEstimate = {
	cells: 300, memoryGB: 0.2, runtimeMinutes: [0, 1], cores: 1, timingSource: "fixture",
	fitsBudget: true, conflicts: [], notes: [],
};
type WorkflowEngine = ConstructorParameters<typeof TaskSimulationExecution>[0]["engine"];

function scenario(name: string) {
	const projectDir = join(scratch, name);
	mkdirSync(projectDir);
	let source: SimulationExecutionSetup = { fingerprint, spec: structuredClone(spec) };
	let caseDir = "";
	let runId = "";
	let state: RunState = "running";
	let launches = 0;
	let stops = 0;
	let verificationCalls = 0;
	let fit = true;
	let savesRun = true;
	let willThrowOnLaunch = false;
	let checks: "pass" | "fail" | "notApplicable" | "unavailable" = "pass";
	let noMetrics = false;
	let beforeMesh: SimulationEngine["mesh"] | undefined;
	let beforeInitialization: (() => Promise<void>) | undefined;
	let beforeLaunch: (() => Promise<void>) | undefined;
	let initializations = 0;
	let meshReport = mesh;
	const finish = (terminal: RunState) => {
		state = terminal;
		writeFileSync(join(caseDir, ".thermal", "run.json"), JSON.stringify({ runId, state, caseDir }));
	};
	const engine: WorkflowEngine = {
		estimateResources: async (_spec, opts) => {
			assert.equal(opts?.skipCalibration, true);
			return { ...estimate, fitsBudget: fit };
		},
		generateCase: async (input, opts) => {
			assert.equal(opts?.skipCalibration, true);
			assert.ok(opts?.caseKey);
			assert.equal(opts?.strictMesh, source.strictMesh);
			caseDir = caseDirectory(projectDir, input, opts.caseKey);
			initializeCaseDirectory(caseDir, opts.caseKey);
			for (const folder of ["system", "constant", "0", "0.orig", ".thermal"]) mkdirSync(join(caseDir, folder));
			writeFileSync(join(caseDir, "system", "controlDict"), "approved controls");
			writeFileSync(join(caseDir, "constant", "mesh"), "original checked mesh");
			writeFileSync(join(caseDir, ".thermal", "case.json"), JSON.stringify({ spec: input, cores: 1 }));
			writeSolverPrecheckFixture(caseDir, mesh);
			return { caseDir, files: ["system/controlDict"] };
		},
		mesh: async (dir, signal, progress, options) => {
			assert.equal(dir, caseDir);
			assert.equal(options?.strictMesh, source.strictMesh);
			if (beforeMesh) await beforeMesh(dir, signal, progress);
			writeFileSync(join(caseDir, ".thermal", "mesh.json"), JSON.stringify(meshReport));
			return meshReport;
		},
		prepareInitialization: async () => {
			initializations++;
			await beforeInitialization?.();
			writeFileSync(join(caseDir, "0", "prepared"), "prepared fields before confirmation");
			return { schemaVersion: 1, requested: { kind: "fresh" }, applied: "fresh", accepted: true, reasons: [], createdAt: new Date().toISOString(), elapsedMs: 1, pdeCorrectionRequired: true, fluxPolicy: "regenerate-from-target-velocity-and-density" };
		},
		startRun: async dir => {
			assert.equal(dir, caseDir);
			launches++;
			await beforeLaunch?.();
			runId = `${basename(dir)}@1`;
			if (willThrowOnLaunch) {
				if (savesRun) finish("converged");
				throw new Error("Lost contact while starting");
			}
			return runId;
		},
		runStatus: async id => {
			assert.equal(id, runId);
			return { runId, state, iteration: 20, residuals: { T: 1e-7 }, logTail: [] };
		},
		stopRun: async id => { assert.equal(id, runId); stops++; finish("stopped"); },
		verify: async id => {
			verificationCalls++;
			assert.equal(id, runId);
			assert.equal(existsSync(join(caseDir, ".thermal", "run.json")), true, "Verification must wait for the saved native run.");
			if (checks === "unavailable") throw new Error("No saved solver fields.");
			return [{ name: "Mesh quality", status: checks, detail: "Fixture check." }];
		},
		metrics: async (id, wanted) => {
			assert.equal(id, runId);
			assert.deepEqual(wanted, spec.outputs.metrics);
			return noMetrics ? [] : [{ metric: "maxTemperature", value: 28.88, unit: "°C" }];
		},
	};
	const service = (taskId = "mock-task") => new TaskSimulationExecution({ projectDir, taskId, engine, readSetup: () => source });
	return {
		projectDir, service, finish,
		launches: () => launches,
		initializations: () => initializations,
		setInitializationHook: (hook: () => Promise<void>) => { beforeInitialization = hook; },
		setLaunchHook: (hook: () => Promise<void>) => { beforeLaunch = hook; },
		stops: () => stops,
		verificationCalls: () => verificationCalls,
		folder: () => caseDir,
		setSource: (value: SimulationExecutionSetup) => { source = value; },
		setFit: (value: boolean) => { fit = value; },
		setMesh: (value: MeshReport) => { meshReport = value; },
		setHook: (value: SimulationEngine["mesh"]) => { beforeMesh = value; },
		throwOnLaunch: (save: boolean) => { willThrowOnLaunch = true; savesRun = save; },
		setNoMetrics: (value: boolean) => { noMetrics = value; },
		setChecks: (value: typeof checks) => { checks = value; },
	};
}

try {
	const test = scenario("approved");
	const app = test.service();
	assert.equal(await app.status(), undefined);
	assert.equal(existsSync(join(test.projectDir, ".thermal")), false);
	await assert.rejects(app.prepare("b".repeat(64)), /changed/);
	const prepared = await app.prepare(fingerprint);
	assert.equal(prepared.stage, "mesh_ready", prepared.message);
	assert.equal(test.launches(), 0);
	assert.equal(await test.service("different-task").status(), undefined);
	await assert.rejects(app.prepare(fingerprint), /already has a checked mesh/);
	await assert.rejects(app.start("an-old-attempt", fingerprint), /no longer refers/);
	test.setFit(false);
	await assert.rejects(app.start(prepared.attemptId, fingerprint), /exceeds the solver budget/);
	test.setFit(true);
	const planStore = new PlanStore(test.projectDir, "mock-task");
	const path = join(test.projectDir, planStore.evidencePath);
	const executionStore = new SimulationExecutionStore(test.projectDir, "mock-task");
	const checked = executionStore.read()!;
	const planInput: PlanInput = { question: "Is the heated plate under the limit?", targets: [{ quantity: "maxTemperatureC", max: 85 }],
		evidence: { meshStudy: "auto", uncertainty: "no" }, agreedWithUser: true };
	const legacy = { ...planInput, version: 1, createdAt: "2026-01-01T00:00:00.000Z" };
	assert.equal(planStore.latest(), undefined);
	writeFileSync(path, JSON.stringify({ plans: [] }));
	assert.equal(planStore.latest(), undefined);
	for (const corrupt of ["{", "null", "[]", "{}", '{"plans":{}}', '{"plans":[null]}',
		JSON.stringify({ plans: [{ ...legacy, targets: [{ quantity: "maxTemperatureC", max: "85" }] }] }),
		JSON.stringify({ plans: [{ ...legacy, evidence: { meshStudy: "auto" } }] }),
		JSON.stringify({ plans: [{ ...legacy, agreedWithUser: false }] }),
		JSON.stringify({ plans: [legacy, legacy] }),
	]) {
		writeFileSync(path, corrupt);
		await assert.rejects(app.start(prepared.attemptId, fingerprint), /saved analysis plan could not be verified/);
		assert.equal(test.launches(), 0);
		assert.equal(executionStore.hasClaim(checked), false);
		assert.deepEqual(executionStore.read(), checked);
		assert.equal(readFileSync(path, "utf8"), corrupt);
		assert.ok(await app.checkedCase(fingerprint, prepared.attemptId));
	}
	writeFileSync(path, JSON.stringify({ plans: [legacy] }));
	assert.deepEqual(planStore.latest(), legacy);
	// Simulate interruption after the immutable plan binding and before the start claim.
	bindRunPlan(test.folder(), "mock-task", checked.specHash, legacy);
	assert.equal(executionStore.hasClaim(checked), false);
	const launch = app.start(prepared.attemptId, fingerprint);
	await assert.rejects(app.start(prepared.attemptId, fingerprint), /in progress/);
	const started = await launch;
	assert.equal(started.stage, "running");
	assert.equal(test.launches(), 1);
	assert.equal(test.initializations(), 1, "Start must not initialize or modify sealed fields a second time.");
	assert.deepEqual(readRunPlan(test.folder(), "mock-task", checked.specHash), legacy);
	await assert.rejects(test.service().start(prepared.attemptId, fingerprint), /no longer refers/);
	await app.stop("outdated-attempt");
	assert.equal(test.stops(), 0);
	test.finish("converged");
	const result = await test.service().status();
	assert.ok(result);
	assert.equal(result.stage, "verified", result.message);
	assert.equal(result?.run?.runId, started.run?.runId);
	assert.equal(result?.metrics?.[0].value, 28.88);
	const savedSpec = app.savedResultSpec(prepared.attemptId, started.run!.runId);
	assert.deepEqual(savedSpec, spec);
	const changedDraft = structuredClone(spec);
	changedDraft.title = "Different current draft";
	test.setSource({ fingerprint: "c".repeat(64), spec: changedDraft });
	assert.deepEqual(app.savedResultSpec(prepared.attemptId, started.run!.runId), spec, "Saved mapping must not come from the current draft");
	assert.throws(() => app.savedResultSpec("stale-attempt", started.run!.runId), /no longer matches/);
	const savedCaseFile = join(test.folder(), ".thermal", "case.json");
	const originalCase = readFileSync(savedCaseFile, "utf8");
	const alteredCase = JSON.parse(originalCase);
	alteredCase.spec.title = "Tampered saved spec";
	writeFileSync(savedCaseFile, JSON.stringify(alteredCase));
	assert.throws(() => app.savedResultSpec(prepared.attemptId, started.run!.runId), /no longer matches/);
	writeFileSync(savedCaseFile, originalCase);
	rmSync(join(test.folder(), ".thermal", "run.json"));
	assert.equal((await test.service().status())?.stage, "uncertain");
	console.log("ok  Empty/task-bound status, separate confirmations, duplicate and stale clicks, fresh budget and verified saved results");

	const preparingAgain = scenario("archive-verified-run");
	const historyHost = preparingAgain.service();
	const historyStore = new SimulationExecutionStore(preparingAgain.projectDir, "mock-task");
	const original = await historyHost.prepare(fingerprint);
	const originalRun = (await historyHost.start(original.attemptId, fingerprint)).run!.runId;
	preparingAgain.finish("converged");
	await historyHost.status();
	const priorRun = historyStore.readRun(originalRun)!;
	const attempts = join(preparingAgain.projectDir, ".thermal", "simulation-workflow", "mock-task", "attempts");
	writeFileSync(attempts, "unavailable archive");
	await assert.rejects(historyHost.prepare(fingerprint), /evidence directory|linked|non-directory/);
	assert.deepEqual(historyStore.read(), priorRun, "An archive failure must leave the current run receipt in place");
	rmSync(attempts);
	await assert.rejects(historyHost.prepare(fingerprint, undefined, original.attemptId), /already has a saved run/);
	preparingAgain.setFit(false);
	const rejectedPreparation = await historyHost.prepare(fingerprint);
	assert.equal(rejectedPreparation.stage, "failed");
	assert.deepEqual(historyStore.readRun(originalRun), priorRun, "A later preparation failure must still leave the original run available");
	historyStore.archive({ ...priorRun, message: "attempted duplicate archive" });
	assert.deepEqual(historyStore.readRun(originalRun), priorRun, "Archiving an existing attempt preserves its saved receipt");
	assert.equal(preparingAgain.launches(), 1);
	console.log("ok  Earlier run archive remains available across a failed preparation and duplicate archive");

	const strict = scenario("adopted-strict");
	strict.setSource({ fingerprint, spec, strictMesh: true, repairRequirements: { expectedInterfaces: [["plate", "air"]] } });
	const absentQuality = await strict.service().prepare(fingerprint);
	assert.equal(absentQuality.stage, "failed");
	assert.match(absentQuality.message, /Strict mesh acceptance evidence/);
	const strictMesh: MeshReport = { ...mesh, quality: { mode: "strict", passed: true, exitCode: 0,
		regions: mesh.regions.map(region => ({ name: region.name, status: "passed", cells: region.cells, failedChecks: 0, findings: [] })), problems: [] } };
	strict.setMesh({ ...strictMesh, conformalInterfaces: [] });
	const missing = await strict.service().prepare(fingerprint);
	assert.equal(missing.stage, "failed");
	assert.match(missing.message, /no verified conformal interface between plate and air/);
	strict.setMesh(strictMesh);
	assert.equal((await strict.service().prepare(fingerprint)).stage, "mesh_ready");
	assert.equal(strict.launches(), 0);

	const gap = scenario("adopted-separated");
	gap.setSource({ fingerprint, spec, strictMesh: true, repairRequirements: { expectedInterfaces: [], separatedRegions: ["plate", "air"] } });
	gap.setMesh(strictMesh);
	assert.match((await gap.service().prepare(fingerprint)).message, /approved zero-shared-faces mesh/);
	gap.setMesh({ ...strictMesh, conformalInterfaces: [] });
	assert.equal((await gap.service().prepare(fingerprint)).stage, "mesh_ready");
	assert.equal(gap.launches(), 0);

	const changed = scenario("changed");
	const changedApp = changed.service();
	const one = await changedApp.prepare(fingerprint);
	changed.setSource({ fingerprint: "b".repeat(64), spec, cadSha256: undefined });
	await assert.rejects(changedApp.start(one.attemptId, fingerprint), /changed/);
	const two = await changedApp.prepare("b".repeat(64));
	assert.notEqual(one.attemptId, two.attemptId);
	writeFileSync(join(changed.folder(), "constant", "mesh"), "changed mesh");
	const invalid = await changedApp.start(two.attemptId, two.fingerprint);
	assert.equal(invalid.stage, "mesh_ready", "A blocked read-only precheck leaves the unused mesh available for review and exact restoration.");
	assert.equal(invalid.precheck?.passed, false);
	assert.ok(invalid.precheck?.issues.some(issue => issue.code === "workflow_identity" && /differ from the checked version/.test(issue.evidence)));
	assert.equal(changed.launches(), 0);
	console.log("ok  A new source revision invalidates old approval and byte changes to the actual mesh block launch");

	const blocked = scenario("blocked");
	const blockedApp = blocked.service();
	blocked.setMesh({ ...mesh, checkMeshPassed: false, problems: ["P038/P046 conformity failed"] });
	const blockage = await blockedApp.prepare(fingerprint);
	assert.equal(blockage.stage, "failed");
	assert.match(blockage.message, /P038\/P046/);
	assert.equal(blocked.launches(), 0);
	blocked.setMesh(mesh);
	let ready: () => void;
	const reachedMesh = new Promise<void>(resolve => { ready = resolve; });
	blocked.setHook(async (_dir, signal) => new Promise((_resolve, reject) => {
		ready();
		signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
	}));
	const preparing = blockedApp.prepare(fingerprint);
	await reachedMesh;
	const during = await blockedApp.status();
	assert.equal(during?.stage, "preparing");
	await blockedApp.stop("old");
	await blockedApp.stop(during.attemptId);
	assert.match((await preparing).message, /stopped/);
	console.log("ok  checkMesh failure and a matched native Stop prevent launch");

	const initializationStop = scenario("stop-initialization"), initializationApp = initializationStop.service();
	let releaseInitialization!: () => void, reachedInitialization!: () => void;
	const initializationEntered = new Promise<void>(resolve => { reachedInitialization = resolve; });
	const initializationHeld = new Promise<void>(resolve => { releaseInitialization = resolve; });
	initializationStop.setInitializationHook(async () => { reachedInitialization(); await initializationHeld; });
	const preparingInitialization = initializationApp.prepare(fingerprint); await initializationEntered;
	const initRecord = await initializationApp.status(); await initializationApp.stop(initRecord!.attemptId); releaseInitialization();
	const stoppedInitialization = await preparingInitialization;
	assert.equal(stoppedInitialization.stage, "failed"); assert.match(stoppedInitialization.message, /preparation stopped/i); assert.equal(initializationStop.launches(), 0);
	const launchStop = scenario("stop-launch"), launchApp = launchStop.service();
	const launchMesh = await launchApp.prepare(fingerprint);
	let releaseLaunch!: () => void, reachedLaunch!: () => void;
	const launchEntered = new Promise<void>(resolve => { reachedLaunch = resolve; });
	const launchHeld = new Promise<void>(resolve => { releaseLaunch = resolve; });
	launchStop.setLaunchHook(async () => { reachedLaunch(); await launchHeld; });
	const launchingStopped = launchApp.start(launchMesh.attemptId, fingerprint); await launchEntered;
	await launchApp.stop(launchMesh.attemptId); releaseLaunch();
	assert.equal((await launchingStopped).run?.state, "stopped"); assert.equal(launchStop.stops(), 1);
	assert.equal(launchStop.initializations(), 1);
	const stoppedLaunch = await launchApp.status(); assert.equal(stoppedLaunch?.stage, "failed"); assert.equal(stoppedLaunch.run?.state, "stopped");
	console.log("ok  Initialization precedes sealed confirmation once; stop during initialization or late launch handoff prevents surviving solver work");

	const recover = scenario("recover");
	const recoverApp = recover.service();
	const readyToRecover = await recoverApp.prepare(fingerprint);
	recover.throwOnLaunch(true);
	assert.equal((await recoverApp.start(readyToRecover.attemptId, fingerprint)).stage, "uncertain");
	assert.equal((await recover.service().status())?.stage, "verified");
	assert.equal(recover.launches(), 1);
	const uncertain = scenario("uncertain");
	const uncertainApp = uncertain.service();
	const readyUncertain = await uncertainApp.prepare(fingerprint);
	uncertain.throwOnLaunch(false);
	assert.equal((await uncertainApp.start(readyUncertain.attemptId, fingerprint)).stage, "uncertain");
	assert.equal((await uncertain.service().status())?.stage, "uncertain");
	await assert.rejects(uncertain.service().prepare(fingerprint), /Resolve the previous solver start/);
	assert.equal(uncertain.launches(), 1);
	console.log("ok  A lost launch acknowledgement reconciles only from a matching saved run and never repeats a solver launch");

	for (const [state, checks, outcome] of [
		["converged", "pass", "completed"], ["converged", "fail", "failed"],
		["diverged", "pass", "failed"], ["failed", "unavailable", "failed"], ["stopped", "unavailable", "stopped"],
	] as const) {
		const fixture = scenario(`notice-${state}-${checks}`);
		const store = new TaskStore(fixture.projectDir);
		const id = store.active.id;
		const manager = store.manager(id);
		const service = fixture.service(id);
		const mesh = await service.prepare(fingerprint);
		assert.equal(recordSolverResult(manager, mesh), undefined);
		const started = await service.start(mesh.attemptId, mesh.fingerprint);
		assert.equal(recordSolverResult(manager, started), undefined);
		fixture.setChecks(checks);
		fixture.finish(state);
		const result = await service.status();
		assert.equal(result?.stage, outcome === "completed" ? "verified" : "failed");
		const notice = recordSolverResult(manager, result);
		assert.equal(notice?.outcome, outcome);
		assert.ok(notice?.text.includes(started.run!.runId));
		assert.equal(recordSolverResult(manager, await service.status()), undefined);
		const reopened = new TaskStore(fixture.projectDir).manager(id);
		assert.equal(recordSolverResult(reopened, await fixture.service(id).status()), undefined);
		assert.deepEqual(chatHistory(reopened), [notice]);
		assert.equal(fixture.launches(), 1);
	}
	console.log("ok  Completed, failed verification, diverged, failed without fields and stopped runs persist one notice in their own task");

	for (const [state, check] of [["converged", "pass"], ["converged", "fail"], ["failed", "unavailable"], ["stopped", "unavailable"]] as const) {
		const history = scenario(`historical-${state}-${check}`);
		const originalHost = history.service();
		const ready = await originalHost.prepare(fingerprint);
		const running = await originalHost.start(ready.attemptId, ready.fingerprint);
		history.setChecks(check);
		history.finish(state);
		const terminal = await originalHost.status();
		assert.equal(terminal?.stage, check === "pass" ? "verified" : "failed");
		const file = join(history.projectDir, ".thermal", "simulation-workflow", "mock-task", "execution.json");
		const persisted = JSON.parse(readFileSync(file, "utf8"));
		persisted.updatedAt = "2001-01-01T00:00:00.000Z";
		writeFileSync(file, JSON.stringify(persisted));
		utimesSync(file, new Date("2001-01-01T00:00:00Z"), new Date("2001-01-01T00:00:00Z"));
		const before = { bytes: readFileSync(file), stat: statSync(file, { bigint: true }) };
		const calls = history.verificationCalls();
		const freshHost = history.service();
		assert.equal((await freshHost.status())?.stage, terminal?.stage);
		assert.equal(history.verificationCalls(), calls + 1, "A fresh host must re-derive the saved verification evidence");
		assert.deepEqual(readFileSync(file), before.bytes);
		assert.equal(statSync(file, { bigint: true }).mtimeNs, before.stat.mtimeNs);
		assert.equal(statSync(file, { bigint: true }).ino, before.stat.ino);
		assert.equal((await freshHost.reverify(ready.attemptId, running.run!.runId))?.stage, terminal?.stage);
		assert.equal(history.verificationCalls(), calls + 2, "Explicit reverify must bypass the in-memory verification cache");
		assert.deepEqual(readFileSync(file), before.bytes);
		assert.equal(statSync(file, { bigint: true }).mtimeNs, before.stat.mtimeNs);
		assert.equal(history.launches(), 1);
		if (check === "pass") {
			history.setChecks("fail");
			assert.equal((await freshHost.reverify(ready.attemptId, running.run!.runId))?.stage, "failed");
			assert.notDeepEqual(readFileSync(file), before.bytes, "Changed verification evidence must still persist");
			const savedRun = join(history.folder(), ".thermal", "run.json");
			writeFileSync(savedRun, JSON.stringify({ ...JSON.parse(readFileSync(savedRun, "utf8")), unexpectedChange: true }));
			const guarded = await history.service().status();
			assert.equal(guarded?.stage, "uncertain");
			assert.match(guarded!.message, /saved result does not belong/);
			assert.equal(history.launches(), 1);
		}
	}
	console.log("ok  Fresh hosts and explicit reverify preserve identical historical verified/failed receipt bytes, mtime and inode; changed checks and tampered run evidence remain guarded");

	const retryFixture = scenario("verification-retry");
	const retry = retryFixture.service();
	const retryMesh = await retry.prepare(fingerprint);
	const retryRun = await retry.start(retryMesh.attemptId, retryMesh.fingerprint);
	retryFixture.finish("converged");
	retryFixture.setChecks("unavailable");
	assert.equal((await retry.status())?.stage, "uncertain", "Thrown verifier errors remain recoverable unknowns");
	retryFixture.setChecks("pass");
	assert.equal((await retry.reverify(retryMesh.attemptId, retryRun.run!.runId))?.stage, "verified");
	retryFixture.setNoMetrics(true);
	assert.equal((await retry.reverify(retryMesh.attemptId, retryRun.run!.runId))?.stage, "failed");
	retryFixture.setNoMetrics(false);
	retryFixture.setChecks("notApplicable");
	assert.equal((await retry.reverify(retryMesh.attemptId, retryRun.run!.runId))?.stage, "failed");
	retryFixture.setChecks("pass");
	assert.equal((await retry.reverify(retryMesh.attemptId, retryRun.run!.runId))?.stage, "verified");
	await assert.rejects(retry.reverify("stale-attempt", retryRun.run!.runId), /no longer matches/);
	await assert.rejects(retry.reverify(retryMesh.attemptId, "other@1"), /no longer matches/);
	assert.equal(retryFixture.launches(), 1);
	console.log("ok  Scoped verification retry recovers transient output errors, blocks empty/inapplicable evidence and never restarts the solver");
} finally { rmSync(scratch, { recursive: true, force: true }); }
