/**
 * Coupled runs: OpenFOAM heat transfer, then CalculiX warpage and stress at the mapped temperatures.
 *
 *   A  lid stack with film coefficients (h = 10) solved both ways: CalculiX alone (one coupled
 *      step) and OpenFOAM → mapping → CalculiX. Junction temperature, TIM resistance, warpage and
 *      stress must agree; the mapping check must pass.
 *   B  the same lid stack in still air computed by OpenFOAM (natural convection in a closed box
 *      whose walls are at 25 °C, like the JEDEC still-air chamber): energy balance, TIM as 1D
 *      conduction, mapping, effective h in the natural-convection range; warpage and stress.
 *      COUPLED_RESOLUTION=medium for the mesh check against coarse.
 *   C  a study over the TIM gap (25 and 100 µm) in that still air: R_TIM grows as BLT/k, the
 *      junction moves by about that difference, every variant verified.
 *   D  still air with radiation (fvDOM), cover and insert painted black (ε 0.9): net radiation
 *      against εσA(T⁴ − T_w⁴), energy balance, the junction cooler than without radiation.
 *   F  CAD parts: a Cu/Si bilayer from STEP heated uniformly by 100 K, stress mesh = OpenFOAM's
 *      box grid (C3D20R) and gmsh tetrahedra (C3D10), against the same stack in CalculiX alone
 *      (validated against Timoshenko): bow of the bottom face within 3 %.
 *   E  the synthetic pin-fin cold plate (61 pins) cooled by water, heated from below: flatness
 *      of the heated face, stresses; temperatures carried over exactly.
 *   H  k(T): a 3-layer stack whose TIM conductivity doubles from 25 to 125 °C, heated from below,
 *      solved by OpenFOAM (polynomial k) and CalculiX (table): both against the exact 1D rise
 *      (Kirchhoff: ∫k dT = q·t per layer, within 1 %).
 *   K  the package of test-calculix J in computed still air (closed box at 25 °C, gravity), with
 *      radiation (solder mask and black cover, ε 0.9): runs, checks pass, sealed cavity stays empty.
 *   G  plasticity through the CAD path: the bilayer of F with plastic copper, heated by 100 K and
 *      cooled back, against the same stack in CalculiX alone: bow hot within 3 %, bow left at room
 *      within 1 % of the hot bow.
 *
 * Usage: node scripts/test-coupled.ts [projectDir] [letter...]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import { solverFor } from "../src/engine/solver.ts";
import { StudyRunner } from "../src/engine/study.ts";
import type { MetricValue, VerificationCheck } from "../src/engine/types.ts";
import { LIBRARY } from "../src/spec/library.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-coupled"));
const runtime = findRuntime(home);
const ccx = findCalculix(home);
if (!runtime || !ccx) {
	console.log("SKIP: OpenFOAM or CalculiX not installed");
	process.exit(0);
}
const geometry = findGeometryWorker(home);
const openfoam = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0, calibrate: false });
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: ccx, timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const wanted = (l: string) => only.length === 0 || only.includes(l);
const ok = (msg: string) => console.log(`ok  ${msg}`);
const lib = (id: string) => structuredClone(LIBRARY.find((e) => e.id === id)!.material);
const value = (ms: MetricValue[], metric: string, where?: RegExp, unit?: string) => ms.find((m) => m.metric === metric && (!where || where.test(m.where ?? "")) && (!unit || m.unit === unit))?.value;
const METRICS = ["maxTemperature", "thermalResistance", "junctionToCaseResistance", "timResistance", "bondLineThickness", "warpage", "vonMisesStress", "interfaceStress", "heatTransferCoefficient", "residualWarpage", "residualStress", "plasticStrain"];

function lidStack(title: string, rest: Partial<SimulationSpec>): SimulationSpec {
	return {
		schemaVersion: "0.1",
		title,
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: {
			kind: "lidStack",
			die: { id: "die", material: "silicon", xMm: 10, yMm: 10, thicknessMm: 0.5 },
			tim: { id: "tim", material: "grease", gapMm: 0.05 },
			lid: { id: "lid", material: "copper", xMm: 30, yMm: 30, thicknessMm: 2, insert: { id: "insert", material: "cuDiamond", xMm: 10, yMm: 10 } },
		},
		materials: { silicon: lib("silicon"), grease: lib("thermalGrease"), copper: lib("copper"), cuDiamond: lib("cuDiamond") },
		heatSources: [{ id: "chip", body: "die", powerW: 1 }],
		boundaries: [],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false },
		mechanics: { referenceTemperatureC: 25, support: { kind: "free" } },
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [],
		...rest,
	};
}

async function run(label: string, spec: SimulationSpec) {
	const errors = validateSpec(spec).filter((i) => i.level === "error");
	assert.deepEqual(errors, [], JSON.stringify(errors));
	const est = await engine.estimateResources(spec);
	const t0 = Date.now();
	const { caseDir } = await engine.generateCase(spec);
	const mesh = await engine.mesh(caseDir);
	assert.ok(mesh.checkMeshPassed, mesh.problems.join("; "));
	const runId = await engine.startRun(caseDir);
	const status = await engine.waitForRun(runId);
	const checks: VerificationCheck[] = await engine.verify(runId);
	const ms = await engine.metrics(runId, METRICS);
	console.log(`    ${label} (${solverFor(spec)}): ${mesh.cells} cells, ${status.state} after ${status.iteration} iterations in ${((Date.now() - t0) / 1000).toFixed(0)} s (estimated ${est.runtimeMinutes.join("–")} min)`);
	for (const n of est.notes) console.log(`      note: ${n}`);
	for (const c of checks) console.log(`      ${c.status.toUpperCase().padEnd(13)} ${c.name}: ${c.detail}`);
	for (const m of ms) console.log(`      ${m.metric}: ${m.value} ${m.unit} (${m.where})`);
	assert.equal(status.state, "converged", status.logTail.join(" | "));
	return { checks, ms, runId };
}

const failed = (checks: VerificationCheck[]) => checks.filter((c) => c.status === "fail").map((c) => `${c.name}: ${c.detail}`);
const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a / b - 1) <= tol, `${what}: ${a} vs ${b} (${(100 * (a / b - 1)).toFixed(2)} %, allowed ${100 * tol} %)`);

if (wanted("A")) {
	const air = { kind: "convective" as const, hWPerM2K: 10, ambientTemperatureC: 25 };
	const boundaries = ["dieBottom", "dieSides", "timSides", "lidTop", "lidSides", "lidBottom"].map((id) => ({ id: `air_${id}`, where: { kind: "faceGroup" as const, id }, condition: air }));
	const alone = await run("CalculiX alone", lidStack("Lid stack h10, CalculiX", { boundaries }));
	const coupled = await run("OpenFOAM then CalculiX", lidStack("Lid stack h10, coupled", { boundaries, mechanics: { referenceTemperatureC: 25, support: { kind: "free" }, temperatures: "openfoam" } }));
	assert.deepEqual(failed(alone.checks), []);
	assert.deepEqual(failed(coupled.checks), []);
	assert.equal(coupled.checks.find((c) => c.name === "Temperatures carried over to the stress mesh")?.status, "pass");
	const rise = (r: typeof alone) => value(r.ms, "maxTemperature")! - 25;
	near(rise(coupled), rise(alone), 0.01, "junction temperature rise");
	near(value(coupled.ms, "timResistance", undefined, "K·mm²/W")!, value(alone.ms, "timResistance", undefined, "K·mm²/W")!, 0.03, "TIM resistance");
	const pv = (r: typeof alone) => value(r.ms, "warpage", /peak-to-valley/)!;
	near(pv(coupled), pv(alone), 0.03, "warpage");
	const p99 = (r: typeof alone) => value(r.ms, "vonMisesStress", /^lid: 99th/)!;
	near(p99(coupled), p99(alone), 0.05, "copper 99th-percentile von Mises");
	const blt = (r: typeof alone) => value(r.ms, "bondLineThickness", /mean under/)!;
	near(blt(coupled), blt(alone), 0.002, "mean BLT under load");
	ok(`h = 10 both ways: Tj ${value(coupled.ms, "maxTemperature")} vs ${value(alone.ms, "maxTemperature")} °C, warpage ${pv(coupled)} vs ${pv(alone)} µm, σ P99 (Cu) ${p99(coupled)} vs ${p99(alone)} MPa`);
}

function stillAir(title: string, resolution = (process.env.COUPLED_RESOLUTION as "coarse") ?? "coarse"): SimulationSpec {
	const wall = { kind: "fixedTemperature" as const, temperatureC: 25 };
	return lidStack(title, {
		fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 30, xMax: 30, yMin: 30, yMax: 30, zMin: 25, zMax: 50 } },
		materials: { silicon: lib("silicon"), grease: lib("thermalGrease"), copper: lib("copper"), cuDiamond: lib("cuDiamond"), air: { kind: "fluid", name: "Air", preset: "air" } as SimulationSpec["materials"][string] },
		boundaries: (["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const).map((face) => ({ id: `wall_${face}`, where: { kind: "domainFace" as const, face }, condition: wall })),
		physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "on", directionDown: [0, 0, -1] }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution, maxCells: 2_000_000, boundaryLayers: false },
	});
}

if (wanted("B")) {
	const spec = stillAir("Lid stack in still air (closed box)");
	assert.equal(solverFor(spec), "coupled");
	const r = await run("still air", spec);
	assert.deepEqual(failed(r.checks), []);
	const h = value(r.ms, "heatTransferCoefficient")!;
	assert.ok(h > 3 && h < 15, `effective h ${h} W/m²K outside the natural-convection range`);
	ok(`still air: Tj ${value(r.ms, "maxTemperature")} °C, effective h ${h} W/m²K, warpage ${value(r.ms, "warpage", /peak-to-valley/)} µm, R_TIM ${value(r.ms, "timResistance", undefined, "K·mm²/W")} K·mm²/W`);
}

if (wanted("C")) {
	const studies = new StudyRunner(engine, projectDir);
	const gaps = [0.025, 0.1];
	const started = studies.start(
		"TIM gap in still air",
		stillAir("Lid stack in still air, gap study", "coarse"),
		gaps.map((g) => ({ label: `${g * 1000} µm`, changes: [{ path: "/geometry/tim/gapMm", value: g }] })),
	);
	const done = await studies.wait(started.id);
	for (const v of done.variants) console.log(`    ${v.label}: ${v.state}, verified ${v.verified}; ${JSON.stringify(v.summary)}${v.failedChecks?.length ? ` FAILED ${v.failedChecks.join(" | ")}` : ""}${v.message ? ` (${v.message})` : ""}`);
	assert.ok(done.variants.every((v) => v.verified), "every variant verified");
	const [thin, thick] = done.variants.map((v) => v.summary!);
	const slope = (thick.rTimKmm2W! - thin.rTimKmm2W!) / ((gaps[1] - gaps[0]) * 1000);
	assert.ok(Math.abs(slope / 0.1 - 1) < 0.05, `R_TIM slope ${slope} K·mm²/W per µm vs 1/k = 0.1`);
	// The extra TIM resistance (7.5 K·mm²/W over 100 mm², at about 0.95 W) adds about 0.07 K at the junction.
	const dTj = thick.maxTemperatureC! - thin.maxTemperatureC!;
	assert.ok(dTj > 0 && dTj < 0.5, `junction moved by ${dTj} K`);
	ok(`gap study in still air: R_TIM ${thin.rTimKmm2W} → ${thick.rTimKmm2W} K·mm²/W (slope ${slope.toFixed(4)}), Tj ${thin.maxTemperatureC} → ${thick.maxTemperatureC} °C, h_eff ${thin.hEffWm2K} / ${thick.hEffWm2K} W/m²K, BLT ${thin.bltMeanUm} / ${thick.bltMeanUm} µm`);
}

if (wanted("D")) {
	const spec = stillAir("Lid stack in still air with radiation, black cover", "coarse");
	spec.physics.radiation = "fvDOM";
	for (const id of ["copper", "cuDiamond"]) (spec.materials[id] as { emissivity?: number }).emissivity = 0.9;
	const r = await run("still air + radiation", spec);
	assert.deepEqual(failed(r.checks), []);
	const rad = r.checks.find((c) => c.name.startsWith("Radiation"));
	assert.equal(rad?.status, "pass", rad?.detail ?? "no radiation check");
	const h = value(r.ms, "heatTransferCoefficient")!;
	assert.ok(h > 10 && h < 20, `effective h ${h} W/m²K with a black cover`);
	ok(`still air + radiation (black cover): Tj ${value(r.ms, "maxTemperature")} °C, effective h ${h} W/m²K; ${rad!.detail}`);
}

function cadSpec(title: string, file: string, rest: Partial<SimulationSpec>): SimulationSpec {
	return {
		schemaVersion: "0.1",
		title,
		scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [] },
		materials: {},
		heatSources: [],
		boundaries: [],
		interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false },
		mechanics: { referenceTemperatureC: 25, support: { kind: "free" } },
		outputs: { metrics: ["maxTemperature"], probes: [] },
		assumptions: [],
		...rest,
	};
}

if (wanted("F") || wanted("E") || wanted("G")) {
	if (!geometry) {
		console.log("SKIP F/E: gmsh not installed");
		process.exit(0);
	}
	execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
}

if (wanted("F")) {
	const hot = { kind: "fixedTemperature" as const, temperatureC: 125 };
	const materials = { cu: lib("copper"), si: lib("silicon") };
	// CalculiX alone: the layer stack, validated against Timoshenko in test-calculix (B).
	const stack = await run(
		"bilayer, CalculiX alone",
		lidStack("Bilayer Cu/Si, CalculiX alone", {
			geometry: { kind: "layeredStack", footprintMm: { x: 20, y: 20 }, layers: [{ id: "base", material: "cu", thicknessMm: 1 }, { id: "chip", material: "si", thicknessMm: 0.5 }] },
			materials,
			heatSources: [],
			boundaries: ["bottom", "top", "sides"].map((id) => ({ id: `t_${id}`, where: { kind: "faceGroup" as const, id }, condition: hot })),
		}),
	);
	const bow = (ms: MetricValue[]) => value(ms, "warpage", /centre minus corners/)!;
	const results: string[] = [];
	for (const mesher of ["rectilinear", "gmsh"] as const) {
		const spec = cadSpec(`Bilayer Cu/Si from STEP, ${mesher}`, "cad/bilayer.step", {
			geometry: { kind: "cad", file: "cad/bilayer.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "base", cadName: "BASE_CU", role: "solid", material: "cu" }, { id: "chip", cadName: "CHIP_SI", role: "solid", material: "si" }] },
			materials,
			boundaries: ["base", "chip"].map((body) => ({ id: `t_${body}`, where: { kind: "bodyExterior" as const, body }, condition: hot })),
			// Tetrahedra follow the thinnest part (0.5 mm silicon / 1.5 at coarse): about 45,000 here.
			mesh: { mesher, resolution: mesher === "gmsh" ? "coarse" : "medium", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: mesher === "gmsh" ? 0.6 : 0.5 },
		});
		assert.equal(solverFor(spec), "coupled");
		const r = await run(`bilayer from STEP, ${mesher}`, spec);
		assert.deepEqual(failed(r.checks), []);
		near(bow(r.ms), bow(stack.ms), 0.03, `bow, ${mesher} vs CalculiX alone`);
		results.push(`${mesher} ${bow(r.ms)} µm`);
	}
	ok(`bilayer +100 K, bow of the bottom face: CalculiX alone ${bow(stack.ms)} µm; from STEP: ${results.join(", ")}`);
}

if (wanted("E")) {
	const spec = cadSpec("Synthetic pin-fin cold plate, warpage", "cad/pinfin-coldplate.step", {
		geometry: { kind: "cad", file: "cad/pinfin-coldplate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "al" }] },
		fluidDomain: {
			kind: "coverPlate",
			material: "coolant",
			outline: { kind: "auto", marginMm: 3 },
			ports: [
				{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 },
				{ id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 },
			],
		},
		materials: { al: lib("aluminium6063"), coolant: { kind: "fluid", name: "Water", preset: "water" } },
		boundaries: [
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 2e4 } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: 0.1 } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		mesh: { mesher: "auto", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 0.4, layers: 6 },
	});
	const r = await run("pin-fin cold plate", spec);
	assert.deepEqual(failed(r.checks), []);
	assert.equal(r.checks.find((c) => c.name === "Temperatures carried over to the stress mesh")?.status, "pass");
	const pv = value(r.ms, "warpage", /peak-to-valley/)!;
	assert.ok(pv > 0 && pv < 50, `flatness ${pv} µm`);
	ok(`cold plate: heated-face flatness ${pv} µm (bow ${value(r.ms, "warpage", /centre minus/)} µm), σ P99 ${value(r.ms, "vonMisesStress", /99th/)} MPa, max ${value(r.ms, "maxTemperature")} °C`);
}

if (wanted("G")) {
	const hot = { kind: "fixedTemperature" as const, temperatureC: 125 };
	const materials = { cu: lib("copper"), si: lib("silicon") };
	const mechanics = { referenceTemperatureC: 25, support: { kind: "free" as const }, plasticity: true, cycle: { roomTemperatureC: 25, cycles: 1 } };
	const stack = await run(
		"plastic bilayer, CalculiX alone",
		lidStack("Plastic bilayer Cu/Si, CalculiX alone", {
			geometry: { kind: "layeredStack", footprintMm: { x: 20, y: 20 }, layers: [{ id: "base", material: "cu", thicknessMm: 1 }, { id: "chip", material: "si", thicknessMm: 0.5 }] },
			materials,
			heatSources: [],
			boundaries: ["bottom", "top", "sides"].map((id) => ({ id: `t_${id}`, where: { kind: "faceGroup" as const, id }, condition: hot })),
			mechanics,
		}),
	);
	const cad = await run(
		"plastic bilayer from STEP",
		cadSpec("Plastic bilayer Cu/Si from STEP", "cad/bilayer.step", {
			geometry: { kind: "cad", file: "cad/bilayer.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "base", cadName: "BASE_CU", role: "solid", material: "cu" }, { id: "chip", cadName: "CHIP_SI", role: "solid", material: "si" }] },
			materials,
			boundaries: ["base", "chip"].map((body) => ({ id: `t_${body}`, where: { kind: "bodyExterior" as const, body }, condition: hot })),
			mesh: { mesher: "rectilinear", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 1 },
			mechanics,
		}),
	);
	for (const r of [stack, cad]) assert.deepEqual(failed(r.checks), []);
	const bow = (ms: MetricValue[], metric: string) => value(ms, metric, /centre minus corners/)!;
	near(bow(cad.ms, "warpage"), bow(stack.ms, "warpage"), 0.03, "bow hot");
	// The bow left at room is a small remainder (about 3 % of the hot bow) set by a thin plastic zone at
	// the free edges, which depends on the mesh there (−3.57 vs −3.84 µm on 1 mm vs 1.25 mm cells):
	// judged against the hot bow, the deformation that produced it.
	const resDiff = Math.abs(bow(cad.ms, "residualWarpage") - bow(stack.ms, "residualWarpage"));
	assert.ok(resDiff <= 0.01 * Math.abs(bow(stack.ms, "warpage")), `bow left at room: ${bow(cad.ms, "residualWarpage")} vs ${bow(stack.ms, "residualWarpage")} µm, more than 1 % of the hot bow apart`);
	ok(`plastic bilayer +100 K and back: bow hot ${bow(cad.ms, "warpage")} vs ${bow(stack.ms, "warpage")} µm, left at room ${bow(cad.ms, "residualWarpage")} vs ${bow(stack.ms, "residualWarpage")} µm (CAD path vs CalculiX alone)`);
}

if (wanted("H")) {
	const tim = { ...lib("thermalGrease"), conductivity: { kind: "isotropicTable" as const, wPerMK: [{ temperatureC: 25, value: 2 }, { temperatureC: 75, value: 3 }, { temperatureC: 125, value: 4 }] } };
	const stack = (title: string) =>
		lidStack(title, {
			geometry: { kind: "layeredStack", footprintMm: { x: 20, y: 20 }, layers: [{ id: "chip", material: "si", thicknessMm: 0.5 }, { id: "tim", material: "tim", thicknessMm: 0.2 }, { id: "spreader", material: "cu", thicknessMm: 2 }] },
			materials: { si: lib("silicon"), tim, cu: lib("copper") },
			heatSources: [],
			boundaries: [
				{ id: "heater", where: { kind: "faceGroup", id: "bottom" }, condition: { kind: "heatFlux", wPerM2: 2.5e5 } },
				{ id: "sink", where: { kind: "faceGroup", id: "top" }, condition: { kind: "fixedTemperature", temperatureC: 40 } },
			],
			mechanics: undefined,
		});
	const foam = await run("k(T) stack, OpenFOAM", stack("k(T) stack, OpenFOAM"));
	const ccx = await run("k(T) stack, CalculiX", { ...stack("k(T) stack, CalculiX"), mechanics: { referenceTemperatureC: 25, support: { kind: "free" }, temperatures: "calculix" } });
	for (const [label, r] of [["OpenFOAM", foam], ["CalculiX", ccx]] as const) {
		const ref = r.checks.find((c) => c.name === "1D thermal resistance");
		assert.equal(ref?.status, "pass", `${label}: ${ref?.detail ?? "no 1D check"}`);
	}
	ok(`k(T) stack: OpenFOAM ${foam.checks.find((c) => c.name === "1D thermal resistance")!.detail.split(" (")[0]}; CalculiX ${ccx.checks.find((c) => c.name === "1D thermal resistance")!.detail.split(" (")[0]}`);
}

if (wanted("K")) {
	const spec = stillAir("Package in still air with radiation", "coarse");
	const g = spec.geometry as Extract<SimulationSpec["geometry"], { kind: "lidStack" }>;
	g.substrate = { id: "substrate", material: "organicSubstrate", xMm: 40, yMm: 40, thicknessMm: 1 };
	g.interconnect = { id: "bumps", material: "underfill", thicknessMm: 0.1 };
	g.adhesive = { id: "glue", material: "lidAdhesive", thicknessMm: 0.1 };
	g.lid.foot = { widthMm: 3 };
	Object.assign(spec.materials, { organicSubstrate: lib("organicSubstrate"), underfill: lib("underfill"), lidAdhesive: lib("lidAdhesive") });
	for (const id of ["copper", "cuDiamond"]) (spec.materials[id] as { emissivity?: number }).emissivity = 0.9;
	spec.physics.radiation = "fvDOM";
	spec.heatSources[0].powerW = 2;
	const r = await run("package in still air", spec);
	assert.deepEqual(failed(r.checks), []);
	ok(`package in still air with radiation: Tj ${value(r.ms, "maxTemperature")} °C, effective h ${value(r.ms, "heatTransferCoefficient")} W/m²K, package warpage ${value(r.ms, "warpage", /substrate bottom \(package warpage\), peak/)} µm`);
}
