/** Controller and acceptance tests; these fixtures are not physical CFD performance claims. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareAccelerationRuns, requiredBenchmarkMetrics, runAccelerationBenchmark, type AccelerationBenchmark } from "../src/engine/acceleration/benchmark.ts";
import type { SimulationEngine, RunStatus, VerificationCheck } from "../src/engine/types.ts";
import type { InitializationPlan, InitializationReceipt, SnapshotSummary } from "../src/engine/acceleration/contracts.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const receipt = (plan: InitializationPlan): InitializationReceipt => ({ schemaVersion: 1, requested: plan, applied: plan.kind === "fresh" ? "fresh" : "same-mesh",
	accepted: true, reasons: [], createdAt: new Date().toISOString(), elapsedMs: 2, pdeCorrectionRequired: true, fluxPolicy: "regenerate-from-target-velocity-and-density" });
const checks: VerificationCheck[] = [{ name: "Converged", status: "pass", detail: "Synthetic test fixture" }];
const record: AccelerationBenchmark = { schemaVersion: 1, id: "synthetic", taskId: "synthetic", specHash: "a".repeat(64), createdAt: new Date().toISOString(), status: "completed",
	initialization: { kind: "history" }, hardware: { platform: "fixture", arch: "fixture", cpu: "fixture", logicalCores: 1, memoryBytes: 1, node: "fixture" },
	requiredMetrics: ["maxSurfaceC", "pressureDropPa"], tolerances: { temperatureK: 0.1, pressurePercent: 1 }, repeats: 3, runs: [] };
for (let pair = 0; pair < 3; pair++) for (const arm of ["fresh", "accelerated"] as const) record.runs.push({ pair, arm, state: "converged", checks, problems: [],
	initialization: receipt(arm === "fresh" ? { kind: "fresh" } : { kind: "history" }), costsMs: { solver: arm === "fresh" ? 180 : 60 },
	totalMs: arm === "fresh" ? 200 : 100, summary: { maxSurfaceC: arm === "fresh" ? 60 : 60.02, pressureDropPa: 100 } });
const passed = compareAccelerationRuns(record, 500);
assert.equal(passed.accepted, true); assert.equal(passed.speedup, 2); assert.equal(passed.breakEvenSolves, 5);
const bootstrapped = compareAccelerationRuns({ ...record, historyBootstrap: { runId: "first", snapshotId: "reference", totalMs: 400, archiveMs: 20 } }, 500);
assert.equal(bootstrapped.totalUpfrontMs, 900); assert.equal(bootstrapped.breakEvenSolves, 9);
assert.equal(bootstrapped.trainingBreakEvenSolves, 5, "History reference construction must not disappear behind a zero training cost.");
const fallen = structuredClone(record); fallen.runs[1].initialization = { ...receipt({ kind: "fresh" }), accepted: false };
assert.equal(compareAccelerationRuns(fallen).accepted, false, "fallback is not an acceleration success");
const wrong = structuredClone(record); wrong.runs[1].summary!.pressureDropPa = 110;
assert.equal(compareAccelerationRuns(wrong).accepted, false, "a faster wrong solution cannot pass");
for (const arms of [["fresh"], ["accelerated"], ["fresh", "accelerated"]]) {
	const missing = structuredClone(record);
	missing.runs.filter(run => arms.includes(run.arm)).forEach(run => { delete run.summary!.pressureDropPa; });
	assert.equal(compareAccelerationRuns(missing).accepted, false, `Required pressure absent in ${arms} must fail.`);
}
const thermalOnly = structuredClone(record); thermalOnly.requiredMetrics = ["maxSurfaceC"];
thermalOnly.runs.forEach(run => { delete run.summary!.pressureDropPa; });
assert.equal(compareAccelerationRuns(thermalOnly).accepted, true);
const legacy = structuredClone(record); delete legacy.requiredMetrics; assert.equal(compareAccelerationRuns(legacy).accepted, false);
const slow = structuredClone(record); slow.runs.filter(r => r.arm === "accelerated").forEach(r => r.totalMs = 220);
assert.equal(compareAccelerationRuns(slow).accepted, false, "I/O/preparation overhead can remove solver speedup");
assert.equal(compareAccelerationRuns({ ...record, repeats: 1 }).accepted, false);
const warned = structuredClone(record); warned.runs[1].checks = [{ name: "Continuity", status: "warning", detail: "Synthetic warning" }];
assert.equal(compareAccelerationRuns(warned).accepted, false);

const project = mkdtempSync(join(tmpdir(), "thermal-benchmark-"));
try {
	const spec = JSON.parse(readFileSync(new URL("fixtures/examples/cold-plate.spec.json", import.meta.url), "utf8")) as SimulationSpec;
	assert.ok(requiredBenchmarkMetrics(spec).includes("pressureDropPa"));
	const goals = structuredClone(spec); goals.outputs.metrics = ["maxTemperature"]; goals.boundaries = [];
	goals.goals = { objective: { quantity: "maxTemperatureC", sense: "minimize" }, limits: [{ quantity: "pressureDropPa", max: 1000 }] };
	assert.deepEqual(requiredBenchmarkMetrics(goals), ["maxTemperatureC", "pressureDropPa"]);
	delete goals.goals; assert.deepEqual(requiredBenchmarkMetrics(goals), ["maxTemperatureC"]);
	const calls: string[] = [], keys = new Set<string>(); let index = 0;
	let missingPressure: "fresh" | "accelerated" | "both" | undefined, currentArm: "fresh" | "accelerated" = "fresh";
	const engine = {
		async generateCase(_spec: SimulationSpec, opts: { caseKey: string; strictMesh: boolean }) { assert.deepEqual(_spec, spec); assert.equal(opts.strictMesh, true); assert.ok(!keys.has(opts.caseKey)); keys.add(opts.caseKey); calls.push("generate"); return { caseDir: join(project, `case-${++index}`), files: [] }; },
		async mesh(_dir: string, _signal: unknown, _progress: unknown, opts: { strictMesh: boolean }) { assert.equal(opts.strictMesh, true); calls.push("mesh"); return { checkMeshPassed: true, cells: 1, problems: [] }; },
		async prepareInitialization(_dir: string, plan: InitializationPlan) { calls.push(`initialize:${plan.kind}`); currentArm = plan.kind === "fresh" ? "fresh" : "accelerated"; if (plan.kind === "history") assert.equal(plan.snapshotId, "snapshot-reference"); return receipt(plan); },
		async startRun() { calls.push("start"); return `run-${index}`; },
		async runStatus(runId: string): Promise<RunStatus> { return { runId, state: "converged", iteration: 10, residuals: {}, logTail: [] }; },
		async verify() { calls.push("verify"); return checks; },
		async metrics() { return [{ metric: "maxTemperature", value: 50, unit: "°C" }, ...(missingPressure === "both" || missingPressure === currentArm ? [] : [{ metric: "pressureDrop", value: 100, unit: "Pa" }])]; },
		async captureSnapshot() { calls.push("archive"); return { id: "snapshot-reference", eligibleForTraining: true } as SnapshotSummary; },
		async stopRun() { calls.push("stop"); },
	} as unknown as SimulationEngine;
	const live = await runAccelerationBenchmark(engine, project, { taskId: "test", spec, initialization: { kind: "history" }, repeats: 2 }, { pollMs: 1 });
	assert.equal(live.status, "completed"); assert.equal(live.runs.length, 4); assert.equal(keys.size, 4);
	assert.deepEqual(calls.filter(c => c.startsWith("initialize")), ["initialize:fresh", "initialize:history", "initialize:history", "initialize:fresh"]);
	assert.equal(calls.filter(c => c === "archive").length, 4, "both arms pay archive cost");
	assert.equal(live.historyBootstrap?.runId, live.runs[0].runId);
	assert.equal(live.historyBootstrap?.totalMs, live.runs[0].totalMs);
	assert.equal(live.result?.historyBootstrapMs, live.runs[0].totalMs);
	for (const run of live.runs) assert.ok(["generate", "mesh", "initialization", "solver", "verify", "metrics", "archive"].every(p => p in run.costsMs));
	spec.outputs.metrics = ["maxTemperature", "pressureDrop"];
	for (const missing of ["fresh", "accelerated", "both"] as const) {
		missingPressure = missing;
		const incomplete = await runAccelerationBenchmark(engine, project, { taskId: "missing-pressure", spec, initialization: { kind: "history" }, repeats: 3 }, { pollMs: 1 });
		assert.equal(incomplete.result?.accepted, false);
		assert.equal(incomplete.result?.comparablePairs, 0);
		assert.ok(incomplete.result?.reasons.some(reason => reason.includes("required metric pressureDropPa")));
	}
	spec.outputs.metrics = ["maxTemperature"]; spec.boundaries = []; delete spec.goals;
	missingPressure = "both";
	const thermalController = await runAccelerationBenchmark(engine, project, { taskId: "thermal-only", spec, initialization: { kind: "history" }, repeats: 3 }, { pollMs: 1 });
	assert.deepEqual(thermalController.requiredMetrics, ["maxTemperatureC"]);
	assert.equal(thermalController.result?.comparablePairs, 3);
	const previousCases = keys.size;
	const aborter = new AbortController(); aborter.abort();
	const aborted = await runAccelerationBenchmark(engine, project, { taskId: "test", spec, initialization: { kind: "history" }, repeats: 1 }, { signal: aborter.signal });
	assert.equal(aborted.status, "cancelled"); assert.equal(keys.size, previousCases, "abort starts no new Case");
	console.log("ok paired benchmark: immutable cases, alternating order, phase costs, fresh fallback/quality/final-state rejection, training amortisation, cancellation");
} finally { rmSync(project, { recursive: true, force: true }); }
