/** Offline startup ordering and cancellation regressions; fake engines are not CFD evidence. */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createThermalTools } from "../src/agent/tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { StudyRunner } from "../src/engine/study.ts";
import type { Engines } from "../src/engine/engines.ts";
import type { AppUi, SimulationEngine } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { InitializationPlan } from "../src/engine/acceleration/contracts.ts";

const root = mkdtempSync(join(tmpdir(), "startup-lifecycle-"));
const spec = JSON.parse(readFileSync(new URL("../tutorials/01-tim-stack/spec.json", import.meta.url), "utf8")) as SimulationSpec;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
const estimate = { cells: 10, memoryGB: 0.1, runtimeMinutes: [0, 1] as [number, number], cores: 1, timingSource: "fixture", fitsBudget: true, conflicts: [], notes: [] };
function scenario(name: string, plan: InitializationPlan = { kind: "fresh" }) {
	const project = join(root, name), caseDir = join(project, "cases", "fixture"); mkdirSync(caseDir, { recursive: true });
	const operations: string[] = [], preparing = deferred(), launching = deferred();
	let prepareWait: Promise<void> | undefined, launchWait: Promise<void> | undefined;
	const engine = {
		generateCase: async () => { operations.push("generate"); return { caseDir, files: [] }; },
		mesh: async () => { operations.push("mesh"); return { cells: 10, regions: [], checkMeshPassed: true, problems: [] }; },
		estimateResources: async () => estimate,
		prepareInitialization: async (_dir: string, _plan?: InitializationPlan, signal?: AbortSignal) => {
			operations.push("prepare"); preparing.resolve(); await prepareWait;
			// Intentionally tolerate a backend that ignores its signal; caller must check too.
			return { schemaVersion: 1 as const, requested: plan, applied: "fresh" as const, accepted: plan.kind === "fresh", reasons: plan.kind === "fresh" ? [] : ["Fixture fallback"], createdAt: new Date().toISOString(), elapsedMs: 1, pdeCorrectionRequired: true, fluxPolicy: "regenerate-from-target-velocity-and-density" as const };
		},
		startRun: async () => { operations.push("start"); launching.resolve(); await launchWait; return "fixture@1"; },
		stopRun: async () => { operations.push("stop"); },
		waitForRun: async () => ({ runId: "fixture@1", state: operations.includes("stop") ? "stopped" as const : "converged" as const, iteration: 10, residuals: {}, logTail: [] }),
		verify: async () => [], metrics: async () => [],
	} as unknown as Engines;
	const state = new ProjectState(project, "v2512"); state.restoreDraft(spec as unknown as Record<string, unknown>); state.markConfirmed(); state.recordEstimate(estimate);
	const tools = createThermalTools({ engine, state, ui: {} as AppUi });
	const call = (name: string, input = {}, signal?: AbortSignal) => tools.find(t => t.name === name)!.execute("test", input as never, signal, undefined, undefined as never);
	return { engine, state, call, operations, preparing, launching, project, waitPrepare: (p: Promise<void>) => { prepareWait = p; }, waitLaunch: (p: Promise<void>) => { launchWait = p; } };
}
try {
	for (const plan of [{ kind: "fresh" }, { kind: "history" }, { kind: "model", modelId: "absent" }] as InitializationPlan[]) {
		const s = scenario(`pi-${plan.kind}`, plan);
		await s.call("generate_case"); const meshed = await s.call("mesh_case");
		assert.deepEqual((meshed.details as { initialization: { requested: InitializationPlan } }).initialization.requested, plan);
		await s.call("run_solver", { action: "start" });
		assert.deepEqual(s.operations, ["generate", "mesh", "prepare", "start"], "Only mesh preparation initializes; start preserves the approved fields.");
	}
	{
		const s = scenario("pi-prepare-stop"), hold = deferred(), abort = new AbortController(); s.waitPrepare(hold.promise);
		await s.call("generate_case"); const result = s.call("mesh_case", {}, abort.signal); await s.preparing.promise; abort.abort(); hold.resolve();
		await assert.rejects(result, /abort/i); assert.equal(s.state.isMeshed(), false); assert.equal(s.operations.includes("start"), false);
		await assert.rejects(s.call("run_solver", { action: "start" }), /mesh/i);
	}
	{
		const s = scenario("pi-launch-stop"), hold = deferred(), abort = new AbortController(); s.waitLaunch(hold.promise);
		await s.call("generate_case"); await s.call("mesh_case"); const result = s.call("run_solver", { action: "start" }, abort.signal);
		await s.launching.promise; abort.abort(); hold.resolve(); await assert.rejects(result, /abort/i);
		assert.deepEqual(s.operations.slice(-2), ["start", "stop"]); assert.equal(s.state.lastRun?.state, "stopped");
	}
	for (const phase of ["prepare", "launch"] as const) {
		const s = scenario(`study-stop-${phase}`), hold = deferred();
		if (phase === "prepare") s.waitPrepare(hold.promise); else s.waitLaunch(hold.promise);
		const runner = new StudyRunner(s.engine, s.project), study = runner.start("Cancellation", spec, [{ label: "original", changes: [] }]);
		await (phase === "prepare" ? s.preparing.promise : s.launching.promise); await runner.stop(study.id); hold.resolve();
		const result = await runner.wait(study.id); assert.equal(result.state, "stopped"); assert.equal(result.variants[0].state, "stopped");
		assert.equal(s.operations.filter(o => o === "start").length, phase === "prepare" ? 0 : 1);
		assert.equal(s.operations.filter(o => o === "stop").length, phase === "prepare" ? 0 : 1);
	}
	console.log("PASS ordinary Pi fresh/history/model preparation ordering and receipts; Pi/Study prepare cancellation and late launch cancellation");
} finally { rmSync(root, { recursive: true, force: true }); }
