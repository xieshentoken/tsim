/**
 * Turbulent flow (k-ω SST) against references:
 *
 *   T  heated flat plate in 30 m/s air, Re ≈ 1.9×10⁶: average Nusselt number in the
 *      turbulent flat-plate band; energy balance; 'auto' must pick SST by itself
 *   J  pin-fin cold plate fed by a turbulent jet (1 L/min through Ø2 mm, Re ≈ 12,000):
 *      converges, energy balance, coolant rise = Q/(ṁ·cp)
 *   L  the same plate at 0.1 L/min (laminar), solved laminar and with SST forced:
 *      how far SST's lack of a transition model moves a laminar answer
 *
 * Usage: node scripts/test-turbulence.ts [projectDir] [letter...]   (default T J)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import type { MetricValue } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-turbulence"));
const runtime = findRuntime(home);
if (!runtime) {
	console.log("SKIP: OpenFOAM not installed");
	process.exit(0);
}
const geometry = findGeometryWorker(home);
const wanted = (letter: string) => (only.length === 0 ? letter !== "L" : only.includes(letter));
const ok = (msg: string) => console.log(`ok  ${msg}`);
const engine = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0, calibrate: false });
const value = (ms: MetricValue[], metric: string, where?: RegExp) => ms.find((m) => m.metric === metric && (!where || where.test(m.where ?? "")))?.value;

async function run(label: string, spec: SimulationSpec) {
	const errors = validateSpec(spec).filter((i) => i.level === "error");
	assert.deepEqual(errors, [], JSON.stringify(errors));
	const est = await engine.estimateResources(spec);
	const { caseDir } = await engine.generateCase(spec);
	const mesh = await engine.mesh(caseDir);
	assert.ok(mesh.checkMeshPassed, `${label}: ${mesh.problems.join("; ")}`);
	const runId = await engine.startRun(caseDir);
	const status = await engine.waitForRun(runId);
	const checks = await engine.verify(runId);
	const ms = await engine.metrics(runId, ["maxTemperature", "heatedSurfaceTemperature", "coolantTemperatureRise", "pressureDrop", "nusseltNumber", "heatTransferCoefficient"]);
	console.log(`    ${label}: ${mesh.cells} cells, ${status.state} after ${status.iteration} iterations`);
	for (const n of est.notes) console.log(`      note: ${n}`);
	for (const c of checks) console.log(`      ${c.status.toUpperCase().padEnd(13)} ${c.name}: ${c.detail}`);
	for (const m of ms) console.log(`      ${m.metric}: ${m.value} ${m.unit} (${m.where})`);
	return { status, checks, ms, est, caseDir };
}

if (wanted("T")) {
	const spec = JSON.parse(readFileSync(join(import.meta.dirname, "..", "tutorials", "02-heated-plate", "spec.json"), "utf8")) as SimulationSpec;
	spec.title = "Turbulent flat plate, air 30 m/s";
	const g = spec.geometry as Extract<SimulationSpec["geometry"], { kind: "plateInChannel" }>;
	g.plate.lengthMm = 1000;
	g.plate.thicknessMm = 2;
	g.channelHeightMm = 100;
	g.upstreamMm = 50;
	g.downstreamMm = 200;
	const inlet = spec.boundaries.find((b) => b.condition.kind === "inlet")!.condition as Extract<SimulationSpec["boundaries"][number]["condition"], { kind: "inlet" }>;
	inlet.flow = { kind: "velocity", mPerS: 30 };
	const heated = spec.boundaries.find((b) => b.condition.kind === "heatFlux")!.condition as { wPerM2: number };
	heated.wPerM2 = 2000;
	spec.physics.flowRegime = "auto";
	const r = await run("flat plate", spec);
	assert.ok(r.est.notes.some((n) => /k-ω SST/.test(n)), "auto should choose SST at Re ≈ 1.9e6");
	const ref = r.checks.find((c) => c.name === "Turbulent flat-plate correlation");
	assert.ok(ref, "turbulent reference check missing");
	const failed = r.checks.filter((c) => c.status === "fail");
	assert.deepEqual(failed.map((c) => c.name), [], failed.map((c) => c.detail).join(" | "));
	ok(`turbulent flat plate: ${ref.detail.split(".")[0]}`);
}

function coldPlate(flowLpm: number, regime: SimulationSpec["physics"]["flowRegime"]): SimulationSpec {
	return {
		schemaVersion: "0.1",
		title: `Turbulence test plate ${flowLpm} L/min ${regime}`,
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
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 2e5 } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: flowLpm } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: regime, gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "extruded", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.254, layers: 8 },
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [],
	};
}

if ((wanted("J") || wanted("L")) && geometry) {
	mkdirSync(join(projectDir, "cad"), { recursive: true });
	execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
}

if (wanted("J") && geometry) {
	const r = await run("jet-fed plate, 1 L/min", coldPlate(1, "auto"));
	assert.ok(r.est.notes.some((n) => /turbulent jet/.test(n)));
	const failed = r.checks.filter((c) => c.status === "fail");
	assert.deepEqual(failed.map((c) => c.name), [], failed.map((c) => c.detail).join(" | "));
	const mdotCp = (1 / 60000) * 997 * 4181;
	const nominal = (2e5 * (40 * 24 - 2 * Math.PI)) / 1e6;
	const rise = value(r.ms, "coolantTemperatureRise")!;
	// Compare the rise against the heat the coolant actually carried away, not against the nominal
	// power: the solver's own energy balance (checked separately, limit 1 %) is what makes the two
	// differ, and on a coarse tetrahedral jet mesh that imbalance alone can exceed 1 %.
	const out = Number(/heat out ([\d.]+) W/.exec(r.checks.find((c) => /energy balance/i.test(c.name))?.detail ?? "")?.[1]);
	assert.ok(Number.isFinite(out), "the energy balance check reported no heat-out figure");
	const riseFromOut = out / mdotCp;
	assert.ok(Math.abs(rise / riseFromOut - 1) < 0.005, `rise ${rise} K vs ${riseFromOut.toFixed(3)} K implied by the heat out (${out} W)`);
	// It must still sit next to the nominal power, loosely: this catches a wrong coolant, flow rate or cp.
	assert.ok(Math.abs(rise / (nominal / mdotCp) - 1) < 0.05, `rise ${rise} K vs ${(nominal / mdotCp).toFixed(3)} K from the nominal power`);
	ok(
		`jet-fed plate with SST: verified; coolant rise ${rise} K = Q_out/(ṁ·cp) ${riseFromOut.toFixed(3)} K for ${out} W out (nominal ${nominal.toFixed(1)} W, ${(100 * (rise / (nominal / mdotCp) - 1)).toFixed(2)} %); Δp ${value(r.ms, "pressureDrop")} Pa`,
	);
}

if (wanted("L") && geometry) {
	const lam = await run("0.1 L/min laminar", coldPlate(0.1, "laminar"));
	const sst = await run("0.1 L/min SST", coldPlate(0.1, "turbulent"));
	const rise = (r: typeof lam) => value(r.ms, "heatedSurfaceTemperature", /^average/)! - 25;
	const d = rise(sst) / rise(lam) - 1;
	const dp = value(sst.ms, "pressureDrop")! / value(lam.ms, "pressureDrop")! - 1;
	ok(`laminar flow solved with SST: average surface rise ${rise(sst).toFixed(3)} vs ${rise(lam).toFixed(3)} K laminar (${(100 * d).toFixed(1)} %), Δp ${(100 * dp).toFixed(1)} %`);
}
