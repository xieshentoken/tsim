/** Per-run convergence gate: monitor fixtures validate lifecycle, not physical CFD accuracy. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { fullIterationResidualsPassed, plannedResidualFields, validateRunStartOptions } from "../src/engine/run-convergence.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { writeJsonAtomic } from "../src/engine/acceleration/dataset.ts";
import { writeSolverPrecheckFixture } from "./lib/solver-precheck-fixture.ts";
const table = (time = 200, h = 1e-5) => ({ columns: ["Time", "h_initial", "p_initial"], rows: [[String(time), String(h), "0.000001"]], header: {} });
assert.equal(fullIterationResidualsPassed(["a", "b"], [{ region: "a", table: table() }, { region: "b", table: table(199) }], 1e-4), false);
assert.equal(fullIterationResidualsPassed(["a", "b"], [{ region: "a", table: table() }], 1e-4), false);
assert.equal(fullIterationResidualsPassed(["a"], [{ region: "a", table: table(200, 0.001) }], 1e-4), false);
assert.equal(fullIterationResidualsPassed(["a"], [{ region: "a", table: { ...table(), columns: ["Time", "p_initial"] } }], 1e-4), false);
assert.equal(fullIterationResidualsPassed(["a"], [{ region: "a", table: table(200, NaN) }], 1e-4), false);
assert.equal(fullIterationResidualsPassed(["a", "b"], [{ region: "a", table: table() }, { region: "b", table: table() }], 1e-4), true);
for (const maximum of [NaN, Infinity, 0, -1, 2]) assert.throws(() => validateRunStartOptions({ maxFieldResidual: maximum }));
const root = mkdtempSync(join(realpathSync(tmpdir()), "run-convergence-"));
const children = new Map<string, EventEmitter>();
const engine = new LocalEngine({ projectDir: root, pollMs: 5, runtime: { description: "offline", run: async () => ({ code: 0, output: "" }),
	start(_cmd, options) { const child = new EventEmitter(); (child as unknown as ChildProcess).kill = () => true; children.set(options.cwd, child); return child as ChildProcess; } } });
function make(name: string) {
	const dir = join(root, "cases", name); mkdirSync(dir, { recursive: true });
	for (const folder of ["system", "constant", "0", "0.orig"]) mkdirSync(join(dir, folder));
	const meta = { spec: { geometry: { kind: "layeredStack" }, physics: { time: { kind: "steady" } }, materials: {}, mesh: {}, interfaces: [] } as unknown as SimulationSpec,
		plan: { regions: [{ name: "a", kind: "solid" }, { name: "b", kind: "solid" }] }, cores: 1, maxIterations: 200,
		monitors: { residuals: [{ region: "a", name: "res" }, { region: "b", name: "res" }], patchAverage: [], minMax: [] } } as unknown as CaseMeta;
	writeJsonAtomic(join(dir, ".thermal/case.json"), meta); writeSolverPrecheckFixture(dir); return dir;
}
function output(dir: string, region: string, time: number, h: number) { const folder = join(dir, "postProcessing", region, "res", "0"); mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "solverInfo.dat"), `# Time\th_initial\tp_initial\n${time}\t${h}\t0.000001\n`); }
try {
	const strict = make("strict"), normal = make("normal");
	const strictId = await engine.startRun(strict, undefined, { maxFieldResidual: 1e-4 }), normalId = await engine.startRun(normal);
	for (const dir of [strict, normal]) for (const region of ["a", "b"]) output(dir, region, 200, 0.001);
	await delay(30); assert.equal(existsSync(join(strict, "STOP")), false); assert.equal(existsSync(join(normal, "STOP")), true, "Strict options cannot leak into another run.");
	output(strict, "a", 200, 1e-5); output(strict, "b", 199, 1e-5); await delay(30); assert.equal(existsSync(join(strict, "STOP")), false);
	output(strict, "b", 200, 1e-5); await delay(30); assert.equal(existsSync(join(strict, "STOP")), true);
	children.get(strict)!.emit("close", 0); children.get(normal)!.emit("close", 0);
	assert.equal((await engine.waitForRun(strictId)).state, "converged"); assert.equal((await engine.waitForRun(normalId)).state, "converged");
	const cover = make("cover-3d"), coverMeta = JSON.parse(readFileSync(join(cover, ".thermal/case.json"), "utf8")) as CaseMeta;
	coverMeta.spec.geometry = { kind: "cad" } as unknown as SimulationSpec["geometry"];
	coverMeta.spec.fluidDomain = { kind: "coverPlate" } as unknown as SimulationSpec["fluidDomain"];
	coverMeta.spec.materials = { coolant: { kind: "fluid", name: "Water", preset: "water" } };
	coverMeta.plan.regions[1].kind = "fluid"; coverMeta.plan.regions[1].material = "coolant"; coverMeta.plan.patchTypes = {};
	assert.deepEqual(plannedResidualFields(coverMeta, "b"), ["Ux", "Uy", "Uz", "p_rgh", "h"]);
	assert.deepEqual(plannedResidualFields({ ...coverMeta, turbulent: true }, "b"), ["Ux", "Uy", "Uz", "p_rgh", "h", "k", "omega"]);
	assert.deepEqual(plannedResidualFields({ ...coverMeta, plan: { ...coverMeta.plan, patchTypes: { frontAndBack: "empty" } } }, "b"), ["h"]);
	writeJsonAtomic(join(cover, ".thermal/case.json"), coverMeta);
	writeSolverPrecheckFixture(cover);
	const coverId = await engine.startRun(cover, undefined, { maxFieldResidual: 1e-4 });
	output(cover, "a", 200, 1e-5); output(cover, "b", 200, 1e-5);
	await delay(30); assert.equal(existsSync(join(cover, "STOP")), false, "Low h alone cannot certify the cover-plate fluid region.");
	const fluidColumns = ["Ux", "Uy", "Uz", "p_rgh", "h"];
	for (const missing of fluidColumns) {
		const reported = fluidColumns.filter(field => field !== missing);
		const partial = { columns: ["Time", ...reported.map(field => `${field}_initial`)], rows: [["200", ...reported.map(() => "0.00001")]], header: {} };
		assert.equal(fullIterationResidualsPassed(["b"], [{ region: "b", table: partial, requiredFields: fluidColumns }], 1e-4), false, `Missing ${missing} must fail`);
	}
	const complete = { columns: ["Time", ...fluidColumns.map(field => `${field}_initial`)], rows: [["200", ...fluidColumns.map(() => "0.00001")]], header: {} };
	assert.equal(fullIterationResidualsPassed(["b"], [{ region: "b", table: complete, requiredFields: [...fluidColumns, "k", "omega"] }], 1e-4), false);
	writeFileSync(join(cover, "postProcessing/b/res/0/solverInfo.dat"), `# ${complete.columns.join("\t")}\n${complete.rows[0].join("\t")}\n`);
	await delay(30); assert.equal(existsSync(join(cover, "STOP")), true);
	children.get(cover)!.emit("close", 0); assert.equal((await engine.waitForRun(coverId)).state, "converged");
	const late = make("late"), lateId = await engine.startRun(late, undefined, { maxFieldResidual: 1e-4 });
	for (const region of ["a", "b"]) output(late, region, 200, 1e-5);
	await delay(30); assert.equal(existsSync(join(late, "STOP")), true);
	output(late, "a", 201, 0.001); output(late, "b", 201, 0.001);
	children.get(late)!.emit("close", 0); assert.equal((await engine.waitForRun(lateId)).state, "stopped", "Final iteration must satisfy the contract after asynchronous STOP.");
	const limited = make("limited"), limitedId = await engine.startRun(limited, undefined, { maxFieldResidual: 1e-4 });
	for (const region of ["a", "b"]) output(limited, region, 200, 0.001);
	children.get(limited)!.emit("close", 0); assert.equal((await engine.waitForRun(limitedId)).state, "stopped", "Normal iteration limit remains effective without residual success.");
	const aborted = new AbortController(); aborted.abort(); await assert.rejects(engine.startRun(make("cancelled"), aborted.signal), /abort/i);
	const decomposing = make("decomposing"), decompositionMeta = JSON.parse(readFileSync(join(decomposing, ".thermal/case.json"), "utf8"));
	decompositionMeta.cores = 2; writeJsonAtomic(join(decomposing, ".thermal/case.json"), decompositionMeta);
	writeSolverPrecheckFixture(decomposing);
	let releaseDecomposition!: () => void, reachedDecomposition!: () => void, prematureStarts = 0;
	const decompositionEntered = new Promise<void>(resolve => { reachedDecomposition = resolve; });
	const decompositionHeld = new Promise<void>(resolve => { releaseDecomposition = resolve; });
	const stopped = new AbortController();
	const decompositionEngine = new LocalEngine({ projectDir: root, runtime: { description: "offline cancellation",
		async run(_command, options) { assert.equal(options.signal, stopped.signal); reachedDecomposition(); await decompositionHeld; return { code: 0, output: "" }; },
		start() { prematureStarts++; throw new Error("Cancelled decomposition must not launch a solver."); } } });
	const pendingStart = decompositionEngine.startRun(decomposing, stopped.signal); await decompositionEntered; stopped.abort(); releaseDecomposition();
	await assert.rejects(pendingStart, /abort/i); assert.equal(prematureStarts, 0); assert.equal(existsSync(join(decomposing, ".thermal/run-inputs.json")), false);
	console.log("PASS per-run full-iteration residual gate includes h, rejects partial/missing monitors, preserves other runs, cancellation and iteration limits");
} finally { rmSync(root, { recursive: true, force: true }); }
