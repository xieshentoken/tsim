/**
 * Pin-fin cold plate with the cover not in the file (fluidDomain 'coverPlate'),
 * on a synthetic STEP laid out like a benchmark plate: a 40 × 24 × 2 mm base with
 * countersunk holes and 61 staggered elliptical pins, 2 × 1 × 2 mm, as separate
 * unnamed bodies.
 *
 *   A  inspection groups the 61 identical pins and suggests the cover-plate setup
 *   B  mesh options: extruded and tetrahedral resolutions with cells, memory and time
 *   C  validation catches port mistakes
 *   D  extruded mesh, full run: energy balance, coolant rise = Q/(ṁ·cp), estimate vs actual cells
 *   E  tetrahedral mesh of the same case: agrees with D (slow: run explicitly)
 *   G  extruded hexahedra are refused clearly (their pyramid transition fails checkMesh; disabled)
 *   F  a flow rate in the turbulent range selects k-ω SST; a slow one stays laminar
 *
 * Usage: node scripts/test-coldplate.ts [projectDir] [letter...]   (default A B C D F)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import type { MetricValue, VerificationCheck } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-coldplate"));
const runtime = findRuntime(home);
const geometry = findGeometryWorker(home);
if (!runtime || !geometry) {
	console.log(`SKIP: ${runtime ? "" : "OpenFOAM "}${geometry ? "" : "gmsh "}not installed`);
	process.exit(0);
}
const wanted = (letter: string) => (only.length === 0 ? letter !== "E" : only.includes(letter));
const compare = (label: string, a: Awaited<ReturnType<typeof runCase>>, b: Awaited<ReturnType<typeof runCase>>) => {
	const rise = (r: typeof a, where?: RegExp) => value(r.ms, "heatedSurfaceTemperature", where)! - 25;
	const out: string[] = [];
	for (const [name, w] of [["max", /^maximum/], ["average", /^average/]] as const) {
		const x = rise(a, w);
		const y = rise(b, w);
		out.push(`${name} surface rise ${x.toFixed(3)} vs ${y.toFixed(3)} K (${(100 * (y / x - 1)).toFixed(1)} %)`);
	}
	const pa = value(a.ms, "pressureDrop")!;
	const pb = value(b.ms, "pressureDrop")!;
	out.push(`Δp ${pa} vs ${pb} Pa (${(100 * (pb / pa - 1)).toFixed(1)} %)`);
	console.log(`    ${label}: ${out.join("; ")}`);
	return { avg: rise(b, /^average/) / rise(a, /^average/) - 1, dp: pb / pa - 1 };
};
const ok = (msg: string) => console.log(`ok  ${msg}`);

mkdirSync(join(projectDir, "cad"), { recursive: true });
execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
const engine = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0, calibrate: false });

const HEAT_FLUX = 2e4; // W/m² on the base bottom
const FLOW_LPM = 0.1;
const BOTTOM_AREA_MM2 = 40 * 24 - 2 * Math.PI * 1.0 ** 2; // minus the two Ø2 mm through holes

function coldPlate(overrides: Partial<SimulationSpec> = {}, flowLpm = FLOW_LPM): SimulationSpec {
	return {
		schemaVersion: "0.1",
		title: "Synthetic pin-fin cold plate",
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: {
			kind: "cad", file: "cad/pinfin-coldplate.step", format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: [{ id: "plate", cadName: "*", role: "solid", material: "al6063" }],
		},
		fluidDomain: {
			kind: "coverPlate",
			material: "coolant",
			outline: { kind: "auto", marginMm: 3 },
			ports: [
				{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 },
				{ id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 },
			],
		},
		materials: {
			al6063: { kind: "solid", name: "Aluminium 6063-T5", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "al6063" } },
			coolant: { kind: "fluid", name: "Water", preset: "water" },
		},
		heatSources: [],
		boundaries: [
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: HEAT_FLUX } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: flowLpm } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.4, layers: 6 },
		outputs: { metrics: ["maxTemperature", "pressureDrop"], probes: [] },
		assumptions: [],
		...overrides,
	};
}

const value = (ms: MetricValue[], metric: string, where?: RegExp) => ms.find((m) => m.metric === metric && (!where || where.test(m.where ?? "")))?.value;

async function runCase(label: string, spec: SimulationSpec) {
	const issues = validateSpec(spec).filter((i) => i.level === "error");
	assert.deepEqual(issues, [], JSON.stringify(issues));
	const estimate = await engine.estimateResources(spec);
	const t0 = Date.now();
	const { caseDir } = await engine.generateCase(spec);
	const mesh = await engine.mesh(caseDir);
	assert.ok(mesh.checkMeshPassed, `${label}: checkMesh: ${mesh.problems.join("; ")}`);
	console.log(`    ${label}: ${mesh.cells} cells (${mesh.regions.map((r) => `${r.name} ${r.cells}`).join(", ")}), estimated ${estimate.cells}; meshed in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
	const runId = await engine.startRun(caseDir);
	const status = await engine.waitForRun(runId);
	const checks: VerificationCheck[] = await engine.verify(runId);
	const ms = await engine.metrics(runId, ["maxTemperature", "pressureDrop", "coolantTemperatureRise", "heatedSurfaceTemperature", "surfaceTemperatureSpread", "outletTemperature"]);
	console.log(`    ${label}: ${status.state} after ${status.iteration} iterations, ${status.secondsPerIteration ?? "?"} s/iteration`);
	for (const c of checks) console.log(`      ${c.status.toUpperCase().padEnd(4)} ${c.name}: ${c.detail}`);
	for (const m of ms) console.log(`      ${m.metric}: ${m.value} ${m.unit} (${m.where})`);
	return { status, checks, ms, mesh, estimate };
}

if (wanted("A")) {
	const report = await engine.inspectGeometry("cad/pinfin-coldplate.step");
	assert.equal(report.bodyCount, 62);
	const pins = report.families.find((f) => f.count === 61);
	assert.ok(pins, JSON.stringify(report.families));
	assert.deepEqual(pins.sizeMm, [2, 1, 2]);
	assert.ok(report.notes.some((n) => /coverPlate/.test(n)));
	assert.ok(report.bodies.length <= 3, `bodies listed: ${report.bodies.length}`);
	ok(`inspection: ${report.bodyCount} bodies, ${pins.count} identical pins ${pins.sizeMm.join(" × ")} mm (${pins.names}); cover-plate setup suggested`);
}

if (wanted("B")) {
	const t0 = Date.now();
	const report = await engine.meshOptions(coldPlate({ mesh: { mesher: "auto", resolution: "medium", maxCells: 5_000_000, boundaryLayers: false } }));
	console.log(`    ${report.machine.cpu}, ${report.machine.performanceCores} cores, ${report.machine.memoryGB} GB; ${report.memoryBudgetGB} GB for the solver; speeds ${report.timing.source}`);
	for (const n of report.notes) console.log(`    note: ${n}`);
	for (const o of report.options) {
		console.log(`    ${o.recommended ? "*" : " "} ${o.label.padEnd(28)} ${o.available ? `${String(o.cells).padStart(9)} cells  ${o.memoryGB} GB  ${o.runtimeMinutes.join("–")} min on ${o.cores} core(s)` : `unavailable: ${o.reason}`}`);
	}
	const ext = report.options.filter((o) => o.scheme === "extruded");
	assert.equal(ext.length, 3);
	assert.ok(ext.every((o) => o.available && o.cells > 0));
	assert.ok(ext[0].cells < ext[1].cells && ext[1].cells < ext[2].cells);
	const tet = report.options.find((o) => o.id === "gmsh-medium")!;
	assert.ok(tet.cells > 2 * ext[1].cells, `tets ${tet.cells} vs prisms ${ext[1].cells}`);
	assert.equal(report.options.find((o) => o.scheme === "rectilinear")?.available, false);
	assert.ok(report.extruded && report.extruded.minGapMm! > 0.75 && report.extruded.minGapMm! < 0.77, `min gap ${report.extruded?.minGapMm}`);
	assert.ok(report.options.some((o) => o.recommended));
	ok(`mesh options in ${((Date.now() - t0) / 1000).toFixed(0)} s: narrowest gap ${report.extruded!.minGapMm} mm (exact 0.760); prisms ${ext.map((o) => o.cells).join(" / ")} cells vs tetrahedra ${tet.cells} (medium)`);
}

if (wanted("C")) {
	const errors = (s: unknown) => validateSpec(s).filter((i) => i.level === "error").map((i) => i.message).join(" | ");
	const noOutlet = coldPlate();
	noOutlet.boundaries = noOutlet.boundaries.filter((b) => b.id !== "outlet");
	assert.match(errors(noOutlet), /Port 'out' has no condition/);
	const wrongPort = coldPlate();
	wrongPort.boundaries[1].where = { kind: "port", id: "nope" };
	assert.match(errors(wrongPort), /No port 'nope'/);
	const overlapping = coldPlate();
	(overlapping.fluidDomain as { ports: Array<{ xMm: number }> }).ports[1].xMm = 7;
	assert.match(errors(overlapping), /overlap/);
	const extrudedNoCover = coldPlate({ fluidDomain: undefined, mesh: { mesher: "extruded", resolution: "coarse", maxCells: 1e6, boundaryLayers: false } });
	assert.match(errors(extrudedNoCover), /extruded mesher/);
	const outside = coldPlate({ fluidDomain: { kind: "coverPlate", material: "coolant", outline: { kind: "auto", marginMm: 9 }, ports: (coldPlate().fluidDomain as unknown as { ports: never }).ports } });
	await assert.rejects(engine.estimateResources(outside), /reaches past the base's top face|holes or steps/);
	ok("validation: missing port condition, unknown port, overlapping ports, extruded without cover, cavity past the base");
}

let extruded: Awaited<ReturnType<typeof runCase>> | undefined;
if (wanted("D")) {
	extruded = await runCase("extruded", coldPlate());
	const { checks, ms, mesh, estimate } = extruded;
	assert.ok(checks.filter((c) => c.status === "fail").length === 0, "a verification check failed");
	const q = (HEAT_FLUX * BOTTOM_AREA_MM2) / 1e6;
	const mdot = (FLOW_LPM / 60000) * 997;
	const expectedRise = q / (mdot * 4181);
	const rise = value(ms, "coolantTemperatureRise")!;
	assert.ok(Math.abs(rise / expectedRise - 1) < 0.01, `coolant rise ${rise} K vs Q/(m·cp) = ${expectedRise.toFixed(4)} K`);
	const dp = value(ms, "pressureDrop")!;
	assert.ok(dp > 0, `pressure drop ${dp}`);
	assert.ok(Math.abs(estimate.cells / mesh.cells - 1) < 0.25, `estimate ${estimate.cells} vs ${mesh.cells}`);
	const hand = checks.find((c) => c.name === "Hand estimate (1D network)");
	assert.equal(hand?.status, "pass", hand?.detail ?? "no hand-estimate check");
	ok(`extruded: coolant rise ${rise} K = Q/(ṁ·cp) ${expectedRise.toFixed(3)} K for ${q.toFixed(2)} W; Δp ${dp} Pa; cell estimate within ${Math.abs(100 * (estimate.cells / mesh.cells - 1)).toFixed(0)} %`);
}

if (wanted("E")) {
	const tets = await runCase("tetrahedral", coldPlate({ mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.4 } }));
	assert.ok(tets.checks.filter((c) => c.status === "fail").length === 0, "a verification check failed");
	if (extruded) compare("prisms vs tetrahedra", extruded, tets);
	ok("tetrahedral cover-plate mesh runs and passes the checks");
}

if (wanted("G")) {
	const hex = coldPlate({ mesh: { mesher: "extrudedHex", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.4, layers: 6 } });
	await assert.rejects(engine.generateCase(hex), /not available yet/);
	const options = await engine.meshOptions(coldPlate());
	assert.ok(options.options.filter((o) => o.scheme === "extrudedHex").every((o) => !o.available && /not available yet/i.test(o.reason ?? "")));
	ok("extruded hexahedra are offered as unavailable, with the reason, and refused if set directly");
}

if (wanted("F")) {
	const fast = coldPlate({}, 20);
	const est = await engine.estimateResources(fast);
	assert.deepEqual(est.conflicts, []);
	assert.ok(est.notes.some((n) => /k-ω SST/.test(n)), est.notes.join(" | "));
	const { caseDir } = await engine.generateCase(fast);
	assert.match(readFileSync(join(caseDir, "constant", "coolant", "turbulenceProperties"), "utf8"), /kOmegaSST/);
	assert.match(readFileSync(join(caseDir, "0.orig", "coolant", "omega"), "utf8"), /turbulentMixingLengthFrequencyInlet/);
	const slow = await engine.estimateResources(coldPlate());
	assert.ok(slow.notes.some((n) => /Laminar flow: Re ≈/.test(n)), slow.notes.join(" | "));
	ok(`flow regime: 20 L/min solved with k-ω SST (${est.notes.find((n) => /SST/.test(n))}); 0.1 L/min: ${slow.notes.find((n) => /Laminar/.test(n))}`);
}
