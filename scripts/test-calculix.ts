/**
 * CalculiX (temperature, warpage, stress) against references:
 *
 *   A  1D conduction through a 3-layer stack: rise = q″·Σt/k (±1 %)
 *   B  Cu/Si bilayer heated uniformly by 100 K: Timoshenko bimetal curvature (±3 %)
 *   C  10 µm Cu film on 1 mm Si, uniform 100 K: Timoshenko curvature and Stoney film stress
 *   D  lid stack (die, grease, Cu cover with Cu–diamond insert) in still air, 1 W:
 *      energy balance, TIM as 1D conduction, coarse vs medium mesh agree
 *   E  TIM gap 25 / 50 / 100 µm: TIM resistance grows with slope 1/k
 *   F  plasticity: 10 µm perfectly plastic Cu film (70 MPa) on 1 mm Si, heated by 100 K and cooled
 *      back: film stress −70 → +70 MPa (closed form), plastic strain as expected
 *   G  the lid stack with plastic copper, 3 power cycles at 4 W: residual warpage, plastic strain,
 *      shakedown or cyclic plasticity reported
 *   J  package: the lid stack on an organic substrate through bumps + underfill, the cover's foot
 *      glued to the substrate (sealed cavity), 2 W in still air (h = 10): energy balance, package
 *      warpage at the substrate bottom, cover warpage, interface stresses; then with plastic
 *      copper over 2 power cycles
 *   I  creep: 20 µm SAC305 film (Norton, library values) on 1 mm Si, heated by 100 K in 0.1 min and
 *      held 30 min: film stress relaxes as the closed form says (within 5 %)
 *
 * Usage: node scripts/test-calculix.ts [projectDir] [letter...]
 */
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { defaultTiming, machineProfile } from "../src/engine/machine.ts";
import { findCalculix } from "../src/engine/runtime.ts";
import type { MetricValue, VerificationCheck } from "../src/engine/types.ts";
import { LIBRARY } from "../src/spec/library.ts";
import type { SimulationSpec, SolidMaterial } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { home } from "./lib/dev-home.ts";

const [projectArg, ...only] = process.argv.slice(2);
const projectDir = resolve(projectArg || join(home.projects, "test-calculix"));
const runtime = findCalculix(home);
if (!runtime) {
	console.log("SKIP: CalculiX not installed (runtime/calculix)");
	process.exit(0);
}
const machine = machineProfile();
const engine = new CalculixEngine({ projectDir, runtime, timing: async () => defaultTiming(machine), machine: () => machine });
const wanted = (l: string) => only.length === 0 || only.includes(l);
const ok = (msg: string) => console.log(`ok  ${msg}`);
const lib = (id: string) => structuredClone(LIBRARY.find((e) => e.id === id)!.material);
const value = (ms: MetricValue[], metric: string, where?: RegExp, unit?: string) => ms.find((m) => m.metric === metric && (!where || where.test(m.where ?? "")) && (!unit || m.unit === unit))?.value;

const base = (title: string, rest: Partial<SimulationSpec>): SimulationSpec => ({
	schemaVersion: "0.1",
	title,
	scale: "device",
	runtime: { distribution: "esi", version: "v2512" },
	geometry: rest.geometry!,
	materials: rest.materials!,
	heatSources: [],
	boundaries: [],
	interfaces: [],
	physics: { time: { kind: "steady" }, flowRegime: "auto", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
	mesh: { mesher: "auto", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false },
	mechanics: { referenceTemperatureC: 25, support: { kind: "free" } },
	outputs: { metrics: ["maxTemperature"], probes: [] },
	assumptions: [],
	...rest,
});

async function run(label: string, spec: SimulationSpec, metrics: string[]) {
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
	const ms = await engine.metrics(runId, metrics);
	console.log(`    ${label}: ${mesh.cells} elements, ${status.state} in ${((Date.now() - t0) / 1000).toFixed(0)} s (estimated ${est.runtimeMinutes.join("–")} min)`);
	for (const c of checks) console.log(`      ${c.status.toUpperCase().padEnd(13)} ${c.name}: ${c.detail}`);
	for (const m of ms) console.log(`      ${m.metric}: ${m.value} ${m.unit} (${m.where})`);
	assert.equal(status.state, "converged", status.logTail.join(" | "));
	return { checks, ms, runId };
}

const failed = (checks: VerificationCheck[]) => checks.filter((c) => c.status === "fail");

if (wanted("A")) {
	const mats = { si: lib("silicon"), grease: lib("thermalGrease"), cu: lib("copper") };
	mats.grease.conductivity = { kind: "isotropic", wPerMK: 4.2 };
	const spec = base("CalculiX 1D stack", {
		geometry: { kind: "layeredStack", footprintMm: { x: 20, y: 20 }, layers: [{ id: "chip", material: "si", thicknessMm: 0.5 }, { id: "tim", material: "grease", thicknessMm: 0.1 }, { id: "spreader", material: "cu", thicknessMm: 2 }] },
		materials: mats,
		boundaries: [
			{ id: "heater", where: { kind: "faceGroup", id: "bottom" }, condition: { kind: "heatFlux", wPerM2: 2.5e5 } },
			{ id: "sink", where: { kind: "faceGroup", id: "top" }, condition: { kind: "fixedTemperature", temperatureC: 40 } },
		],
	});
	const r = await run("1D stack", spec, ["maxTemperature"]);
	assert.deepEqual(failed(r.checks).map((c) => c.name), []);
	ok(`1D conduction: ${r.checks.find((c) => c.name === "1D thermal resistance")!.detail.split(".")[0]}`);
}

function bilayer(title: string, bottom: [string, string, number], top: [string, string, number], footprint: number, cellSizeMm?: number) {
	const T = { kind: "fixedTemperature" as const, temperatureC: 125 };
	return base(title, {
		geometry: { kind: "layeredStack", footprintMm: { x: footprint, y: footprint }, layers: [{ id: bottom[0], material: bottom[1], thicknessMm: bottom[2] }, { id: top[0], material: top[1], thicknessMm: top[2] }] },
		materials: { cu: lib("copper"), si: lib("silicon") },
		boundaries: ["bottom", "top", "sides"].map((id) => ({ id: `t_${id}`, where: { kind: "faceGroup" as const, id }, condition: T })),
		mesh: { mesher: "auto", resolution: "medium", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm },
	});
}

if (wanted("B")) {
	const r = await run("Cu/Si bilayer", bilayer("CalculiX bilayer", ["base", "cu", 1], ["chip", "si", 0.5], 20), ["warpage"]);
	const ref = r.checks.find((c) => c.name === "Timoshenko bimetal curvature")!;
	assert.equal(ref?.status, "pass", ref?.detail);
	ok(`bimetal: ${ref.detail.split(". ")[0]}`);
}

if (wanted("C")) {
	const r = await run("Cu film on Si", bilayer("CalculiX thin film", ["wafer", "si", 1], ["film", "cu", 0.01], 10, 0.25), ["warpage"]);
	const ref = r.checks.find((c) => /Stoney/.test(c.name))!;
	assert.equal(ref?.status, "pass", ref?.detail);
	ok(`thin film: ${ref.detail}`);
}

function lidStack(gapMm: number, resolution: "coarse" | "medium" | "fine" = "medium", ring = "copper"): SimulationSpec {
	const air = { kind: "convective" as const, hWPerM2K: 10, ambientTemperatureC: 25 };
	return base(`Lid stack, gap ${gapMm * 1000} um, ${resolution}`, {
		geometry: {
			kind: "lidStack",
			die: { id: "die", material: "silicon", xMm: 10, yMm: 10, thicknessMm: 0.5 },
			tim: { id: "tim", material: "grease", gapMm },
			lid: { id: "lid", material: ring, xMm: 30, yMm: 30, thicknessMm: 2, insert: { id: "insert", material: "cuDiamond", xMm: 10, yMm: 10 } },
		},
		materials: { silicon: lib("silicon"), grease: lib("thermalGrease"), copper: lib("copper"), stainless304: lib("stainless304"), cuDiamond: lib("cuDiamond") },
		heatSources: [{ id: "chip", body: "die", powerW: 1 }],
		boundaries: ["dieBottom", "dieSides", "timSides", "lidTop", "lidSides", "lidBottom"].map((id) => ({ id: `air_${id}`, where: { kind: "faceGroup" as const, id }, condition: air })),
		mesh: { mesher: "auto", resolution, maxCells: 2_000_000, boundaryLayers: false },
	});
}

const LID_METRICS = ["maxTemperature", "thermalResistance", "junctionToCaseResistance", "timResistance", "bondLineThickness", "warpage", "vonMisesStress", "interfaceStress"];

if (wanted("D")) {
	const coarse = await run("lid stack, coarse", lidStack(0.05, "coarse"), LID_METRICS);
	const medium = await run("lid stack, medium", lidStack(0.05, "medium"), LID_METRICS);
	for (const r of [coarse, medium]) assert.deepEqual(failed(r.checks).map((c) => `${c.name}: ${c.detail}`), []);
	const w = (r: typeof coarse) => value(r.ms, "warpage", /peak-to-valley/)!;
	const tj = (r: typeof coarse) => value(r.ms, "maxTemperature")!;
	const dw = Math.abs(w(medium) / w(coarse) - 1);
	const dt = Math.abs((tj(medium) - 25) / (tj(coarse) - 25) - 1);
	assert.ok(dw < 0.05, `warpage coarse ${w(coarse)} vs medium ${w(medium)} µm`);
	assert.ok(dt < 0.01, `junction rise coarse vs medium: ${dt}`);
	ok(`lid stack: Tj ${tj(medium)} °C, warpage ${w(medium)} µm (coarse ${w(coarse)} µm, ${(100 * dw).toFixed(1)} %); checks pass`);
}

if (wanted("E")) {
	const gaps = [0.025, 0.05, 0.1];
	const rows: Array<{ gap: number; r: number; rja: number }> = [];
	for (const gap of gaps) {
		const r = await run(`gap ${gap * 1000} µm`, lidStack(gap, "coarse"), ["thermalResistance", "timResistance"]);
		rows.push({ gap, r: value(r.ms, "timResistance", undefined, "K·mm²/W")!, rja: value(r.ms, "thermalResistance")! });
	}
	const slope = (rows[2].r - rows[0].r) / ((rows[2].gap - rows[0].gap) * 1000); // K·mm²/W per µm
	const expected = 1 / 10; // 1/k in K·mm²/W per µm for k = 10 W/mK
	assert.ok(Math.abs(slope / expected - 1) < 0.05, `slope ${slope} vs ${expected}`);
	ok(`gap study: TIM resistance ${rows.map((x) => `${x.gap * 1000} µm → ${x.r} K·mm²/W (R_ja ${x.rja} K/W)`).join(", ")}; slope ${slope.toFixed(4)} vs 1/k = 0.1 K·mm²/W per µm`);
}

if (wanted("F")) {
	const spec = bilayer("CalculiX plastic film", ["wafer", "si", 1], ["film", "cu", 0.01], 10, 1.25);
	spec.mesh.resolution = "coarse";
	(spec.materials.cu as SolidMaterial).mechanical!.tangentModulusGPa = 0;
	spec.mechanics = { referenceTemperatureC: 25, support: { kind: "free" }, plasticity: true, cycle: { roomTemperatureC: 25, cycles: 1 } };
	const r = await run("plastic film", spec, ["warpage", "residualWarpage", "plasticStrain", "residualStress"]);
	const ref = r.checks.find((c) => c.name === "Thin-film plasticity (closed form)");
	assert.equal(ref?.status, "pass", ref?.detail ?? "no closed-form check");
	ok(`plastic film: ${ref!.detail.split(" Elastic mismatch")[0]}`);
}

if (wanted("G")) {
	const spec = lidStack(0.05, "coarse");
	spec.heatSources[0].powerW = 4;
	spec.mechanics = { referenceTemperatureC: 25, support: { kind: "free" }, plasticity: true, cycle: { roomTemperatureC: 25, cycles: 3 } };
	const r = await run("lid stack, plastic, 3 cycles at 4 W", spec, [...LID_METRICS, "residualWarpage", "residualStress", "plasticStrain"]);
	assert.deepEqual(failed(r.checks).map((c) => `${c.name}: ${c.detail}`), []);
	const res = value(r.ms, "residualWarpage", /peak-to-valley/)!;
	const op = value(r.ms, "warpage", /peak-to-valley/)!;
	assert.ok(res > 0 && res < op, `residual ${res} vs operating ${op} µm`);
	const shake = r.checks.find((c) => c.name === "Shakedown");
	ok(`lid stack, plastic copper, 3 cycles at 4 W: warpage ${op} µm hot, ${res} µm left at room; plastic strain ${value(r.ms, "plasticStrain", /lid: largest/)} %; ${shake?.status}: ${shake?.detail.split(":")[0]}`);
}

if (wanted("I")) {
	const spec = bilayer("CalculiX creeping solder film", ["wafer", "si", 1], ["film", "solder", 0.02], 10, 1.25);
	spec.mesh.resolution = "coarse";
	spec.materials = { si: lib("silicon"), solder: lib("sac305") };
	(spec.geometry as { layers: Array<{ material: string }> }).layers[1].material = "solder";
	spec.mechanics = { referenceTemperatureC: 25, support: { kind: "free" }, cycle: { roomTemperatureC: 25, cycles: 1, rampMinutes: 0.1, hotDwellMinutes: 30, coldDwellMinutes: 30 } };
	const r = await run("creeping film", spec, ["warpage", "residualWarpage", "plasticStrain", "residualStress"]);
	const ref = r.checks.find((c) => c.name === "Thin-film creep relaxation (closed form)");
	assert.equal(ref?.status, "pass", ref?.detail ?? "no closed-form check");
	ok(`creeping film: ${ref!.detail}`);
}

if (wanted("J")) {
	const air = { kind: "convective" as const, hWPerM2K: 10, ambientTemperatureC: 25 };
	const pkg = (title: string, mechanics: SimulationSpec["mechanics"]): SimulationSpec => {
		const spec = lidStack(0.05, "coarse");
		spec.title = title;
		const g = spec.geometry as Extract<SimulationSpec["geometry"], { kind: "lidStack" }>;
		g.substrate = { id: "substrate", material: "organicSubstrate", xMm: 40, yMm: 40, thicknessMm: 1 };
		g.interconnect = { id: "bumps", material: "underfill", thicknessMm: 0.1 };
		g.adhesive = { id: "glue", material: "lidAdhesive", thicknessMm: 0.1 };
		g.lid.foot = { widthMm: 3 };
		Object.assign(spec.materials, { organicSubstrate: lib("organicSubstrate"), underfill: lib("underfill"), lidAdhesive: lib("lidAdhesive") });
		spec.heatSources[0].powerW = 2;
		spec.boundaries = ["lidTop", "lidSides", "substrateBottom", "substrateSides", "substrateTop", "adhesiveSides"].map((id) => ({ id: `air_${id}`, where: { kind: "faceGroup" as const, id }, condition: air }));
		spec.mechanics = mechanics;
		return spec;
	};
	const elastic = await run("package, 2 W", pkg("Package, 2 W", { referenceTemperatureC: 25, support: { kind: "free" } }), LID_METRICS);
	assert.deepEqual(failed(elastic.checks).map((c) => `${c.name}: ${c.detail}`), []);
	const pkgWarp = value(elastic.ms, "warpage", /substrate bottom \(package warpage\), peak/);
	assert.ok(pkgWarp !== undefined && pkgWarp > 0, "package warpage reported");
	const plastic = await run("package, plastic Cu, 2 cycles", pkg("Package, plastic, cycled", { referenceTemperatureC: 25, support: { kind: "free" }, plasticity: true, cycle: { roomTemperatureC: 25, cycles: 2 } }), [...LID_METRICS, "residualWarpage", "plasticStrain"]);
	assert.deepEqual(failed(plastic.checks).map((c) => `${c.name}: ${c.detail}`), []);
	ok(`package at 2 W: Tj ${value(elastic.ms, "maxTemperature")} °C, package warpage ${pkgWarp} µm, cover ${value(elastic.ms, "warpage", /cover top, peak/)} µm; plastic and cycled: left at room ${value(plastic.ms, "residualWarpage", /substrate bottom/)} µm`);
}
