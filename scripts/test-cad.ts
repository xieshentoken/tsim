/**
 * STEP import end to end, on synthetic STEP files with known answers:
 *
 *   A  TIM stack as STEP (box grid)       must match the 1D analytical rise, like tutorial 1
 *   B  chip on spreader (3D spreading)    box grid and tetrahedra must agree with each other
 *   C  copper + brass rod (curved, tets)  must match the analytical series resistance
 *   D  finned heat sink in air (box grid with fluid)   physics checks must pass
 *   E  overlapping bodies                 must be refused with a clear message
 *
 * Needs OpenFOAM and gmsh (scripts/dev/install-*.sh); skips otherwise.
 * Usage: node scripts/test-cad.ts [projectDir] [caseLetter...]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";
import type { MetricValue, VerificationCheck } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-cad"));
const runtime = findRuntime(home);
const geometry = findGeometryWorker(home);
if (!runtime || !geometry) {
	console.log(`SKIP: ${runtime ? "" : "OpenFOAM "}${geometry ? "" : "gmsh "}not installed`);
	process.exit(0);
}
const wanted = (letter: string) => only.length === 0 || only.includes(letter);

mkdirSync(join(projectDir, "cad"), { recursive: true });
execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
const engine = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0 });

// ---------------------------------------------------------------- spec helpers

const solid = (name: string, k: number, rho: number, cp: number) => ({
	kind: "solid" as const, name, densityKgPerM3: rho, specificHeatJPerKgK: cp,
	conductivity: { kind: "isotropic" as const, wPerMK: k }, source: { kind: "library" as const, libraryId: name },
});
const MATERIALS = {
	silicon: solid("Silicon", 148, 2330, 705),
	bnTim: solid("BN-filled TIM", 4.2, 2000, 1000),
	copper: solid("Copper C110", 388, 8940, 385),
	brass: solid("Brass C260", 109, 8530, 380),
	al6063: solid("Aluminium 6063-T5", 209, 2700, 900),
	alumina: solid("Alumina", 30, 3900, 880),
	air: { kind: "fluid" as const, name: "Air", preset: "air" as const },
};

function spec(title: string, file: string, bodies: Array<[string, string, string]>, rest: Partial<SimulationSpec>): SimulationSpec {
	const used = new Set(bodies.map(([, , m]) => m));
	if (rest.fluidDomain && rest.fluidDomain.kind === "enclosure") used.add(rest.fluidDomain.material);
	return {
		schemaVersion: "0.1",
		title,
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: bodies.map(([cadName, id, material]) => ({ id, cadName, role: "solid", material })) },
		materials: Object.fromEntries(Object.entries(MATERIALS).filter(([id]) => used.has(id))),
		heatSources: [],
		boundaries: [],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "medium", maxCells: 300_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature", "thermalResistance"], probes: [] },
		assumptions: [],
		...rest,
	};
}

let failures = 0;
const label = { pass: "PASS", warning: "NOTE", fail: "FAIL", notApplicable: "N/A " } as const;

async function run(s: SimulationSpec): Promise<{ checks: VerificationCheck[]; metrics: MetricValue[]; seconds: number }> {
	const started = Date.now();
	const errors = validateSpec(s).filter((i) => i.level === "error");
	assert.deepEqual(errors, [], `${s.title}: ${JSON.stringify(errors)}`);
	const est = await engine.estimateResources(s);
	const { caseDir } = await engine.generateCase(s);
	const mesh = await engine.mesh(caseDir);
	console.log(`   ${s.mesh.mesher === "auto" ? "" : `[${s.mesh.mesher}] `}mesh: ${mesh.cells} cells (estimated ${est.cells}), ${mesh.regions.map((r) => r.name).join(" + ")}, checkMesh ${mesh.checkMeshPassed ? "OK" : `FAILED ${mesh.problems.join("; ")}`}`);
	const runId = await engine.startRun(caseDir);
	const status = await engine.waitForRun(runId);
	const checks = await engine.verify(runId);
	const metrics = await engine.metrics(runId, s.outputs.metrics);
	const seconds = (Date.now() - started) / 1000;
	console.log(`   run: ${status.state} after ${status.iteration} iterations (${seconds.toFixed(0)} s total)`);
	for (const c of checks) {
		if (c.status === "fail") failures++;
		console.log(`   ${label[c.status]} ${c.name}: ${c.detail}`);
	}
	for (const m of metrics) console.log(`        ${m.metric} = ${m.value} ${m.unit}${m.where ? `  (${m.where})` : ""}`);
	return { checks, metrics, seconds };
}

function expectClose(what: string, simulated: number, expected: number, tolerancePercent: number) {
	const dev = (100 * (simulated - expected)) / expected;
	const ok = Math.abs(dev) <= tolerancePercent;
	if (!ok) failures++;
	console.log(`   ${ok ? "PASS" : "FAIL"} ${what}: ${simulated.toPrecision(5)} vs ${expected.toPrecision(5)} (${dev >= 0 ? "+" : ""}${dev.toFixed(2)} %; allowed ±${tolerancePercent} %)`);
}

const metric = (r: { metrics: MetricValue[] }, name: string) => r.metrics.find((m) => m.metric === name)!.value;

// ---------------------------------------------------------------- A: TIM stack from STEP

if (wanted("A")) {
	console.log("== A: TIM stack from STEP (box grid)");
	const report = await engine.inspectGeometry("cad/tim-stack.step");
	assert.equal(report.lengthUnit, "mm");
	assert.equal(report.mesher, "rectilinear");
	assert.deepEqual(report.bodies.map((b) => b.cadName), ["DIE", "TIM_PAD", "SPREADER_CU"]);
	console.log(`   inspect: ${report.bodies.map((b) => `${b.cadName} ${b.thinnestMm} mm`).join(", ")}; unit ${report.lengthUnit}`);
	const r = await run(spec("STEP A tim stack", "cad/tim-stack.step", [["DIE", "chip", "silicon"], ["TIM_PAD", "tim", "bnTim"], ["SPREADER_CU", "spreader", "copper"]], {
		boundaries: [
			{ id: "chipPower", where: { kind: "bodyFace", body: "chip", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 250000 } },
			{ id: "coldPlate", where: { kind: "bodyFace", body: "spreader", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 40 } },
		],
		interfaces: [
			{ between: ["chip", "tim"], resistance: { kind: "contactResistance", m2KPerW: 5e-6 } },
			{ between: ["tim", "spreader"], resistance: { kind: "contactResistance", m2KPerW: 5e-6 } },
		],
	}));
	const expected = 250000 * (0.5e-3 / 148 + 0.2e-3 / 4.2 + 2e-3 / 388 + 2 * 5e-6);
	expectClose("temperature rise vs 1D analytical", metric(r, "maxTemperature") - 40, expected, 0.5);
	console.log();
}

// ---------------------------------------------------------------- B: spreading, two meshers

if (wanted("B")) {
	console.log("== B: chip on spreader, 3D spreading (box grid vs tetrahedra)");
	const make = (mesher: "rectilinear" | "gmsh", resolution: "medium" | "fine") =>
		spec(`STEP B spreading ${mesher} ${resolution}`, "cad/chip-on-spreader.step", [["SPREADER_CU", "spreader", "copper"], ["DIE", "chip", "silicon"]], {
			heatSources: [{ id: "chipPower", body: "chip", powerW: 50 }],
			boundaries: [{ id: "coldPlate", where: { kind: "bodyFace", body: "spreader", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 40 } }],
			interfaces: [{ between: ["chip", "spreader"], resistance: { kind: "contactResistance", m2KPerW: 2e-5 } }],
			mesh: { mesher, resolution, maxCells: 300_000, boundaryLayers: false },
		});
	const fine = await run(make("rectilinear", "fine"));
	const medium = await run(make("rectilinear", "medium"));
	const tets = await run(make("gmsh", "medium"));
	const rise = (r: typeof fine) => metric(r, "maxTemperature") - 40;
	expectClose("box grid medium vs fine (mesh convergence)", rise(medium), rise(fine), 2);
	expectClose("tetrahedra vs box grid fine (independent meshers)", rise(tets), rise(fine), 2);
	console.log();
}

// ---------------------------------------------------------------- C: curved rod

if (wanted("C")) {
	console.log("== C: copper + brass rod, curved faces (tetrahedra)");
	const report = await engine.inspectGeometry("cad/rod.step");
	assert.equal(report.mesher, "gmsh");
	const q = 2e5;
	const r = await run(spec("STEP C rod", "cad/rod.step", [["ROD_CU", "copper", "copper"], ["ROD_BRASS", "brass", "brass"]], {
		boundaries: [
			{ id: "cold", where: { kind: "bodyFace", body: "copper", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 20 } },
			{ id: "hot", where: { kind: "bodyFace", body: "brass", side: "zMax" }, condition: { kind: "heatFlux", wPerM2: q } },
		],
		interfaces: [{ between: ["copper", "brass"], resistance: { kind: "contactResistance", m2KPerW: 1e-5 } }],
	}));
	expectClose("temperature rise vs series resistance", metric(r, "maxTemperature") - 20, q * (0.01 / 388 + 0.01 / 109 + 1e-5), 1);
	console.log();
}

// ---------------------------------------------------------------- D: heat sink in air

if (wanted("D")) {
	console.log("== D: finned heat sink in 2 m/s air (box grid with fluid)");
	const r = await run(spec("STEP D heat sink", "cad/heatsink-air.step", [["HEATSINK_AL", "sink", "al6063"], ["HEATER", "heater", "alumina"]], {
		fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 10, xMax: 10, yMin: 20, yMax: 40, zMin: 0, zMax: 20 } },
		heatSources: [{ id: "heaterPower", body: "heater", powerW: 5 }],
		boundaries: [
			{ id: "inflow", where: { kind: "domainFace", face: "yMin" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "velocity", mPerS: 2 } } },
			{ id: "outflow", where: { kind: "domainFace", face: "yMax" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
			{ id: "board", where: { kind: "domainFace", face: "zMin" }, condition: { kind: "adiabatic" } },
			{ id: "left", where: { kind: "domainFace", face: "xMin" }, condition: { kind: "symmetry" } },
			{ id: "right", where: { kind: "domainFace", face: "xMax" }, condition: { kind: "symmetry" } },
			{ id: "top", where: { kind: "domainFace", face: "zMax" }, condition: { kind: "symmetry" } },
		],
		outputs: { metrics: ["maxTemperature", "thermalResistance", "pressureDrop", "outletTemperature"], probes: [] },
		mesh: { mesher: "auto", resolution: "medium", maxCells: 150_000, boundaryLayers: false },
	}));
	const R = metric(r, "thermalResistance");
	const plausible = R > 1 && R < 20;
	if (!plausible) failures++;
	console.log(`   ${plausible ? "PASS" : "FAIL"} thermal resistance ${R} K/W is in the plausible range for a small sink at 2 m/s (1–20 K/W)`);
	console.log();
}

// ---------------------------------------------------------------- E: overlapping bodies

if (wanted("E")) {
	console.log("== E: overlapping bodies are refused");
	const report = await engine.inspectGeometry("cad/overlap.step");
	assert.equal(report.overlaps.length, 1);
	const bad = spec("STEP E overlap", "cad/overlap.step", [["BLOCK_A", "a", "copper"], ["BLOCK_B", "b", "copper"]], {
		boundaries: [{ id: "hot", where: { kind: "bodyFace", body: "a", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 50 } }],
	});
	const message = await engine.generateCase(bad).then(() => "", (e: Error) => e.message);
	const ok = /overlap by 125 mm³/.test(message);
	if (!ok) failures++;
	console.log(`   ${ok ? "PASS" : "FAIL"} inspect reports ${report.overlaps[0].volumeMm3.toPrecision(3)} mm³; generate_case says: ${message}\n`);
}

console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
