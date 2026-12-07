/**
 * Guided optimisation with real runs, through the agent tool, without an LLM. On the synthetic
 * pin-fin plate (2 W/cm², water at 25 °C): minimise the heated surface's maximum with Δp ≤ 200 Pa,
 * varying the flow (0.05–0.3 L/min) and both ports' diameter (1.5–2.8 mm).
 *
 *   A  optimize: at most 5 runs; the best run meets the limit and beats the confirmed setup
 *   B  a brute-force 3 × 3 grid of runs over the same ranges must not beat A's best by more than
 *      0.1 K (slow: 9 more runs; run explicitly, after A, in the same project)
 *
 * Usage: node scripts/test-optimize.ts [projectDir] [letter...]   (default A)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProjectState } from "../src/agent/project-state.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { evaluateGoals, type GoalValues } from "../src/engine/goals.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import { StudyRunner, type Study } from "../src/engine/study.ts";
import type { AppUi } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-optimize"));
const runtime = findRuntime(home);
const geometry = findGeometryWorker(home);
if (!runtime || !geometry) {
	console.log(`SKIP: ${runtime ? "" : "OpenFOAM "}${geometry ? "" : "gmsh "}not installed`);
	process.exit(0);
}
const wanted = (l: string) => (only.length === 0 ? l === "A" : only.includes(l));
const ok = (msg: string) => console.log(`ok  ${msg}`);

mkdirSync(join(projectDir, "cad"), { recursive: true });
execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
const openfoam = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0, calibrate: false });
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: findCalculix(home), timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const studies = new StudyRunner(engine, projectDir);
const state = new ProjectState(projectDir, "v2512");
const ui: AppUi = {
	async reviewSpec(_spec, summary) {
		console.log(summary.split("\n").map((l) => `    | ${l}`).join("\n"));
		return { confirmed: true };
	},
	async showView() {},
	async chooseMesh() {
		return { cancelled: true };
	},
};
const tools = new Map(createThermalTools({ engine, ui, state, studies }).map((t) => [t.name, t]));
const call = async (name: string, params: Record<string, unknown>) => {
	const blocked = state.gate(name, params);
	if (blocked) throw new Error(`${name} blocked: ${blocked}`);
	const r = await tools.get(name)!.execute("t", params as never, undefined, undefined, undefined as never);
	return { text: (r.content[0] as { text: string }).text, details: r.details as { study?: Study } | undefined };
};

const goals = { objective: { quantity: "maxSurfaceC" as const, sense: "minimize" as const }, limits: [{ quantity: "pressureDropPa" as const, max: 200 }] };
const spec: SimulationSpec = {
	schemaVersion: "0.1",
	title: "Optimised pin-fin plate",
	scale: "device",
	runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "cad/pinfin-coldplate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "al6063" }] },
	fluidDomain: { kind: "coverPlate", material: "coolant", outline: { kind: "auto", marginMm: 3 }, ports: [{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 }, { id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 }] },
	materials: {
		al6063: { kind: "solid", name: "Aluminium 6063-T5", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "al6063" } },
		coolant: { kind: "fluid", name: "Water", preset: "water" },
	},
	heatSources: [],
	boundaries: [
		{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 2e4 } },
		{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.1 } } },
		{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
	],
	interfaces: [],
	physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
	mesh: { mesher: "auto", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.4, layers: 6 },
	outputs: { metrics: ["maxTemperature", "pressureDrop"], probes: [] },
	goals,
	assumptions: [],
};
const flow = "/boundaries/1/condition/flow/litersPerMin";
const diameters = ["/fluidDomain/ports/0/diameterMm", "/fluidDomain/ports/1/diameterMm"];
state.draft = spec as never;
state.markConfirmed();

const feasibleBest = (s: Study) => {
	const ok = s.variants.filter((v) => v.verified && evaluateGoals(goals, v.summary as GoalValues).feasible);
	return ok.reduce<(typeof ok)[number] | undefined>((a, v) => (!a || v.summary!.maxSurfaceC! < a.summary!.maxSurfaceC! ? v : a), undefined);
};
const latest = (prefix: string) => {
	const dir = join(projectDir, ".thermal", "studies");
	const all = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Study).filter((s) => s.title.startsWith(prefix));
	return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
};

if (wanted("A")) {
	const t0 = Date.now();
	const r = await call("optimize", {
		title: "Flow and ports for Δp ≤ 200 Pa",
		variables: [
			{ name: "flow L/min", paths: [flow], min: 0.05, max: 0.3 },
			{ name: "port Ø mm", paths: diameters, min: 1.5, max: 2.8, step: 0.05 },
		],
		budgetRuns: 5,
	});
	const done = await studies.wait(r.details!.study!.id);
	console.log((await call("study_status", { studyId: done.id })).text.split("\n").map((l) => `    ${l}`).join("\n"));
	assert.equal(done.state, "finished");
	assert.ok(done.variants.length <= 5);
	assert.ok(done.variants.every((v) => v.verified), JSON.stringify(done.variants.map((v) => v.failedChecks)));
	const best = feasibleBest(done);
	assert.ok(best, "a run meets the limit");
	const baseline = done.variants[0].summary!;
	assert.ok(best.summary!.maxSurfaceC! < baseline.maxSurfaceC!, "better than the confirmed setup");
	ok(`optimize: ${done.variants.length} runs in ${((Date.now() - t0) / 60000).toFixed(0)} min; best '${best.label}' ${best.summary!.maxSurfaceC} °C at Δp ${best.summary!.pressureDropPa} Pa (baseline ${baseline.maxSurfaceC} °C, ${baseline.pressureDropPa} Pa)`);
}

if (wanted("B")) {
	const opt = latest("Flow and ports");
	assert.ok(opt, "run A first, in the same project");
	const best = feasibleBest(opt)!;
	const variants = [0.1, 0.175, 0.25].flatMap((q) => [1.5, 2.15, 2.8].map((d) => ({ label: `${q} L/min, Ø ${d} mm`, changes: [{ path: flow, value: q }, ...diameters.map((path) => ({ path, value: d }))] })));
	const grid = await studies.wait(studies.start("Brute-force grid", spec, variants).id);
	for (const v of grid.variants) console.log(`    ${v.label}: ${v.summary?.maxSurfaceC} °C, Δp ${v.summary?.pressureDropPa} Pa, ${v.verified ? "verified" : `FAILED ${v.failedChecks?.join("; ") ?? v.message}`}`);
	const g = feasibleBest(grid);
	assert.ok(g, "some grid point meets the limit");
	assert.ok(best.summary!.maxSurfaceC! <= g.summary!.maxSurfaceC! + 0.1, `the grid's '${g.label}' ${g.summary!.maxSurfaceC} °C beats the optimiser's ${best.summary!.maxSurfaceC} °C`);
	ok(`brute-force grid (9 runs): best within the limit '${g.label}' ${g.summary!.maxSurfaceC} °C; the optimiser's ${best.summary!.maxSurfaceC} °C in ${opt.variants.length} runs is ${(g.summary!.maxSurfaceC! - best.summary!.maxSurfaceC!).toFixed(3)} K cooler`);
}
