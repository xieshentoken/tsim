/** Diagnostic estimates must never calibrate, contact a model runtime or mutate simulation artifacts. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { machineKey, saveCalibration, type MachineProfile } from "../src/engine/machine.ts";
import type { GeometryWorker, InspectResult, LayerJob, LayerResult, WorkerRunOptions } from "../src/engine/cad/worker.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root = mkdtempSync(join(tmpdir(), "thermal-diagnostic-estimates-"));
const projectDir = join(root, "project"); mkdirSync(projectDir);
writeFileSync(join(projectDir, "saved-result.json"), '{"temperature":42,"state":"saved"}\n');
writeFileSync(join(projectDir, "conversation.json"), '["preserved history"]\n');
const originalFetch = globalThis.fetch;
let network = 0, commands = 0, callbacks = 0;
globalThis.fetch = async () => { network++; throw new Error("No network during diagnostic estimates."); };
const forbidden = (): never => { commands++; throw new Error("A diagnostic attempted to mesh, calibrate or solve."); };
const runtime: RuntimeAdapter = { description: "Offline diagnostic fixture", run: async () => forbidden(), start: forbidden };
const machine: MachineProfile = { cpu: "Offline", performanceCores: 2, logicalCores: 2, platform: "darwin", memoryGB: 32 };
const calibrationFile = join(root, "calibration.json");
const engine = new LocalEngine({ projectDir, runtime, machine, calibrationFile, calibrate: true });
const ccx = new CalculixEngine({ projectDir, runtime, machine: () => machine, timing: async () => { callbacks++; return engine.timing(); } });
const combined = new Engines(projectDir, engine, ccx);
const diagnostic = { diagnosticOnly: true };
const readSpec = (name: string) => JSON.parse(readFileSync(new URL(`../tutorials/${name}/spec.json`, import.meta.url), "utf8")) as SimulationSpec;
const plate = readSpec("02-heated-plate"), lid = readSpec("03-lid-warpage");
const coupled = structuredClone(lid); coupled.mechanics!.temperatures = "openfoam";
function snapshot() {
	return Object.fromEntries(readdirSync(root, { recursive: true }).map(String).sort().map(path => {
		const file = join(root, path), stat = statSync(file);
		return [path, stat.isFile() ? `${stat.mtimeMs}:${createHash("sha256").update(readFileSync(file)).digest("hex")}` : "directory"];
	}));
}
try {
	let before = snapshot();
	for (const spec of [plate, lid, coupled]) {
		const original = JSON.stringify(spec);
		const estimate = await combined.estimateResources(spec, diagnostic);
		assert.match(estimate.timingSource, /^not measured/);
		assert.equal(estimate.resourceAssessment!.budget.localModelMemoryKnown, false);
		const options = await combined.meshOptions(spec, diagnostic);
		assert.match(options.timing.source, /^not measured/);
		assert.equal(JSON.stringify(spec), original);
	}
	await ccx.estimateResources(lid, diagnostic);
	await ccx.meshOptions(lid, 20, diagnostic);
	await ccx.estimateCad(20_000, coupled, diagnostic);
	await ccx.estimateCad(1_000_000, coupled, diagnostic);
	assert.deepEqual(snapshot(), before, "no benchmark folders, calibration file, case files, result or history changes");
	assert.equal(commands, 0); assert.equal(network, 0); assert.equal(callbacks, 0);
	console.log("ok  calibration-enabled OpenFOAM, CalculiX and coupled diagnostic estimates use typical timing with zero commands/network/artifact changes");

	const cachedTiming = { fluid: 4e-6, solid: 2e-7, speedup: [1, 1.5], source: "measured on this computer (offline cached fixture)" };
	saveCalibration(calibrationFile, { key: machineKey(machine, runtime.description), measuredAt: "2026-01-01T00:00:00Z", benchmarkCells: { fluid: 1000, solid: 500 }, serialSecondsPerIteration: 1, timing: cachedTiming });
	before = snapshot();
	for (const spec of [plate, lid, coupled]) {
		assert.equal((await combined.estimateResources(spec, diagnostic)).timingSource, cachedTiming.source);
		assert.equal((await combined.meshOptions(spec, diagnostic)).timing.source, cachedTiming.source);
	}
	assert.deepEqual(snapshot(), before); assert.equal(commands, 0); assert.equal(network, 0); assert.equal(callbacks, 0);
	console.log("ok  diagnostic estimates preserve and reuse cached calibration across all solver paths without calling a legacy timing callback");

	const occupied = new LocalEngine({ projectDir, runtime, machine, calibrationFile, calibrate: true, localModelBytes: async () => 6e9 });
	const observed = await occupied.memoryBudget();
	const reused = await occupied.memoryBudget(diagnostic);
	assert.equal(reused.budgetGB, observed.budgetGB); assert.equal(reused.llmGB, 6);
	assert.match(reused.localModelSource, /last observation/);
	assert.ok(reused.assumptions.some(a => /may have changed/.test(a)));
	const controller = new AbortController(); controller.abort(new Error("Diagnostic cancelled by user"));
	for (const spec of [plate, lid, coupled]) {
		await assert.rejects(combined.estimateResources(spec, { ...diagnostic, signal: controller.signal }), /cancelled by user/);
		await assert.rejects(combined.meshOptions(spec, { ...diagnostic, signal: controller.signal }), /cancelled by user/);
	}
	assert.deepEqual(snapshot(), before);
	console.log("ok  existing local-model occupancy remains deducted and labelled as an old observation; pre-aborted diagnostics leave artifacts untouched");

	const cadFile = join(projectDir, "fixture.step"); writeFileSync(cadFile, "offline CAD metadata fixture\n");
	const cad: SimulationSpec = {
		...plate, geometry: { kind: "cad", file: "fixture.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "aluminium" }] },
		fluidDomain: { kind: "coverPlate", material: "coolant", outline: { kind: "auto", marginMm: 3 }, ports: [{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 }, { id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 }] },
		materials: { aluminium: plate.materials.aluminium, coolant: { kind: "fluid", name: "Water", preset: "water" } },
		boundaries: [{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.1 } } }, { id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } }],
	};
	const inspected: InspectResult = { lengthUnit: "mm", overlaps: [], bodies: [{ index: 0, cadName: "plate", volumeMm3: 2000, minMm: [0, 0, 0], maxMm: [40, 24, 4], thinnestMm: 4, boxShaped: false }] };
	for (const stage of ["inspect", "layer"] as const) {
		const stop = new AbortController();
		let onEnter!: () => void;
		const entered = new Promise<void>(resolve => { onEnter = resolve; });
		const pause = async (opts: WorkerRunOptions) => {
			assert.equal(opts.signal, stop.signal, `${stage} lost cancellation through the flow-regime path`);
			assert.equal(opts.timeoutMs, 1234, `${stage} lost its bounded timeout`);
			onEnter();
			await new Promise((_, reject) => opts.signal!.addEventListener("abort", () => reject(opts.signal!.reason), { once: true }));
		};
		const geometry = {
			inspect: async (_file: string, _dir: string, opts: WorkerRunOptions) => { if (stage === "inspect") await pause(opts); return inspected; },
			layer: async (_job: LayerJob, _dir: string, opts: WorkerRunOptions): Promise<LayerResult> => { await pause(opts); throw new Error("Unreachable after cancellation"); },
		} as unknown as GeometryWorker;
		const bounded = new LocalEngine({ projectDir, runtime, geometry, machine, calibrationFile, calibrate: true });
		before = snapshot();
		const running = bounded.meshOptions(cad, { ...diagnostic, timeoutMs: 1234, signal: stop.signal });
		const rejected = assert.rejects(running, /Stopped diagnostic/);
		await Promise.race([entered, rejected.then(() => { throw new Error("Diagnostic ended before reaching the cancellable worker stage."); })]);
		stop.abort(new Error("Stopped diagnostic")); await rejected;
		assert.deepEqual(snapshot(), before);
	}
	assert.equal(commands, 0); assert.equal(network, 0); assert.equal(callbacks, 0);
	console.log("ok  flow-regime CAD inspection and layer analysis receive the same Stop signal and timeout; cancellation writes no caches or simulation artifacts");
} finally { globalThis.fetch = originalFetch; rmSync(root, { recursive: true, force: true }); }
