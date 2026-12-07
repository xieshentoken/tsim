/** Offline curve, contract, dictionary and verification acceptance; --solver adds isolated ESI runs. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fluidCurvePolynomial, fluidEnthalpyChange, fluidMaterialIssues, fluidPropertiesAt } from "../src/spec/fluid-properties.ts";
import type { FluidMaterial, FluidPropertyCurve } from "../src/spec/fluid-schema.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import { fluidProps, fluidThermo } from "../src/engine/templates/materials.ts";
import { flowRegime } from "../src/engine/regime.ts";
import { verify, type CaseMeta } from "../src/engine/analysis.ts";
import { fluidRangeChecks, fluidRangeViolation } from "../src/engine/fluid-range.ts";

const constant = (value: number): FluidPropertyCurve => ({ kind: "constant", value });
const variable: FluidMaterial = { kind: "fluid", name: "Synthetic variable liquid (test only)", preset: "custom", temperatureDependent: {
	temperatureRangeC: [0, 100], densityKgPerM3: { kind: "polynomial", referenceTemperatureC: 25, coefficients: [997, -0.3] },
	specificHeatJPerKgK: { kind: "polynomial", referenceTemperatureC: 25, coefficients: [4180, 5] },
	conductivityWPerMK: { kind: "table", points: [{ temperatureC: 0, value: 0.575 }, { temperatureC: 50, value: 0.625 }, { temperatureC: 100, value: 0.675 }] },
	viscosityPaS: { kind: "expPolynomial", referenceTemperatureC: 25, coefficients: [Math.log(0.001), -0.02] },
} };
let checks = 0;
const pass = (name: string) => console.log(`PASS ${++checks}: ${name}`);
assert.deepEqual(fluidMaterialIssues(variable), []);
assert.deepEqual(fluidProps({ kind: "fluid", name: "Water", preset: "water" }), { rho: 997, cp: 4181, mu: 8.9e-4, k: 0.607, molWeight: 18.02, idealGas: false });
assert.equal(fluidThermo({ kind: "fluid", name: "Legacy custom", preset: "custom", custom: { densityKgPerM3: 1000, specificHeatJPerKgK: 4000, conductivityWPerMK: 0.6, viscosityPaS: 0.001 } }).thermoType instanceof Object, true);
assert.ok(fluidMaterialIssues({ kind: "fluid", name: "Missing values", preset: "custom" }).some(i => i.level === "error"));
pass("legacy constants/presets retained; incomplete custom fluids refused");
const p25 = fluidPropertiesAt(variable.temperatureDependent!, 25), p75 = fluidPropertiesAt(variable.temperatureDependent!, 75);
assert.equal(p25.densityKgPerM3, 997); assert.equal(p75.densityKgPerM3, 982);
assert.ok(Math.abs(p75.viscosityPaS - 0.001 / Math.E) < 1e-12);
assert.equal(p75.specificHeatJPerKgK, 4430); assert.ok(Math.abs(p25.conductivityWPerMK - 0.6) < 1e-12);
assert.throws(() => fluidPropertiesAt(variable.temperatureDependent!, 101), /outside/);
assert.ok(Math.abs(fluidEnthalpyChange(variable.temperatureDependent!, 25, 75) - (4180 * 50 + 2.5 * 50 ** 2)) < 1e-8);
pass("Celsius/reference conversion, table interpolation, exponential curve and Cp integral");
for (const key of ["densityKgPerM3", "specificHeatJPerKgK", "conductivityWPerMK", "viscosityPaS"] as const) {
	const fit = fluidCurvePolynomial(variable.temperatureDependent![key], [0, 100]);
	assert.equal(fit.coefficients.length, 8); assert.ok(fit.maxRelativeError <= 0.01);
	for (const temperature of [0, 12.5, 25, 75, 100]) {
		const value = fit.coefficients.reduceRight((v, c) => v * (temperature + 273.15) + c, 0);
		assert.ok(Math.abs(value / fluidPropertiesAt(variable.temperatureDependent!, temperature)[key] - 1) <= 0.01);
	}
}
pass("all four solver polynomials reproduce the declared data to <=1% in kelvin");
for (const curve of [
	{ kind: "polynomial", referenceTemperatureC: 0, coefficients: [-0.000001, 0, 1] },
	{ kind: "table", points: [{ temperatureC: 50, value: 1 }, { temperatureC: 50, value: 2 }] },
	{ kind: "expPolynomial", referenceTemperatureC: 0, coefficients: [1000] },
] as FluidPropertyCurve[]) {
	const bad = structuredClone(variable); bad.temperatureDependent!.viscosityPaS = curve;
	assert.ok(fluidMaterialIssues(bad).some(i => i.level === "error"));
}
const sharp: FluidPropertyCurve = { kind: "table", points: [{ temperatureC: 0, value: 1 }, { temperatureC: 49.99, value: 1 }, { temperatureC: 50, value: 10 }, { temperatureC: 50.01, value: 1 }, { temperatureC: 100, value: 1 }] };
assert.throws(() => fluidCurvePolynomial(sharp, [0, 100]), /within 1%/);
for (const [curve, range] of [
	[{ kind: "polynomial", referenceTemperatureC: 200, coefficients: [1000, 0, 0, 0, 0, 160] }, [199.5, 200.5]],
	[{ kind: "polynomial", referenceTemperatureC: 25, coefficients: [1000, 0, 0, 0, 0, 0, 2] }, [24, 26]],
] as Array<[FluidPropertyCurve, number[]]>) assert.throws(() => fluidCurvePolynomial(curve, range), /within 1%/);
assert.throws(() => fluidCurvePolynomial({ kind: "polynomial", referenceTemperatureC: 200, coefficients: [1000, 0, 0, 0, 0, 0, 0.1] }, [199, 201], { enthalpy: true }), /within 1%/);
pass("negative extrema, duplicate temperatures, overflow, ill-conditioned ESI values/enthalpy and inaccurate fits rejected");
const spec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
const g = spec.geometry as Extract<SimulationSpec["geometry"], { kind: "plateInChannel" }>;
spec.title = "Variable liquid offline acceptance"; spec.materials[g.fluid.material] = structuredClone(variable);
spec.mesh.resolution = "coarse"; spec.mesh.maxCells = 100000;
g.plate.lengthMm = 20; g.plate.thicknessMm = 0.5; g.channelHeightMm = 1; g.upstreamMm = 2; g.downstreamMm = 5;
for (const b of spec.boundaries) { if (b.condition.kind === "inlet") { b.condition.flow = { kind: "velocity", mPerS: 0.01 }; b.condition.temperatureC = 25; } if (b.condition.kind === "heatFlux") b.condition.wPerM2 = 10000; }
assert.deepEqual(validateSpec(spec).filter(i => i.level === "error"), []);
const built = buildCase(spec), thermo = built.files[`constant/${g.fluid.id}/thermophysicalProperties`];
assert.match(thermo, /icoPolynomial/); assert.match(thermo, /hPolynomial/); assert.match(thermo, /muCoeffs<8>/); assert.match(thermo, /rhoCoeffs<8>/);
const denseSpec = structuredClone(spec); denseSpec.materials[g.fluid.material] = { kind: "fluid", name: "Dense fixture", preset: "custom", custom: { densityKgPerM3: 3000, specificHeatJPerKgK: 1000, conductivityWPerMK: 0.1, viscosityPaS: 0.01 } };
assert.match(buildCase(denseSpec).files[`system/${g.fluid.id}/fvSolution`], /rhoMax\s+3300/);
assert.match(built.files["system/controlDict"], /weightedSum/); assert.match(built.files["system/controlDict"], /hFlux/);
const hotSpec = structuredClone(spec); (hotSpec.boundaries.find(b => b.condition.kind === "inlet")!.condition as { temperatureC: number }).temperatureC = 75;
assert.ok(flowRegime(hotSpec).reynolds[0].value > flowRegime(spec).reynolds[0].value * 2);
const outside = structuredClone(spec); outside.physics.initialTemperatureC = 101;
assert.ok(validateSpec(outside).some(i => i.level === "error" && /outside/.test(i.message)));
pass("spec/generator uses field-dependent models, enthalpy flux and inlet-dependent Reynolds number");
const fixture = mkdtempSync(join(tmpdir(), "thermal-fluid-verify-"));
const dat = (region: string, name: string, body: string) => { const dir = join(fixture, "postProcessing", region, name, "0"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "values.dat"), body); };
const meta: CaseMeta = { spec, plan: built.plan, monitors: built.monitors, maxIterations: built.maxIterations };
const region = g.fluid.id;
dat(region, `minMax_${region}`, "100\tT\t298.15\t(0 0 0)\t350\t(0 0 0)\n");
assert.equal(fluidRangeChecks(fixture, meta)[0].status, "pass");
dat(region, `minMax_${region}`, "100\tT\t298.15\t(0 0 0)\t400\t(0 0 0)\n200\tT\t298.15\t(0 0 0)\t350\t(0 0 0)\n");
assert.match(fluidRangeViolation(fixture, meta)!, /iteration 100/);
pass("out-of-range iteration remains invalid even if later temperatures recover");
const inPatch = built.monitors.bulk.find(b => b.patch === "inlet")!, outPatch = built.monitors.bulk.find(b => b.patch === "outlet")!;
for (const [b, mdot, temperature, hFlux] of [[inPatch, -1, 298.15, -400], [outPatch, 1, 350, 500]] as const) {
	for (const [suffix, v] of [["mdot", mdot], ["T", temperature], ["K", 0], ["hFlux", hFlux]]) dat(b.region, `${b.name}_${suffix}`, `100\t${v}\n`);
}
dat(g.plate.id, `heatFlux_${g.plate.id}`, "100\tplateBottom\t0\t0\t100\n");
const energy = verify(fixture, meta, { converged: true, iterations: 100, maxResidual: 1e-8, meshOk: true, meshProblems: [] }).find(c => c.name === "Energy balance")!;
assert.equal(energy.status, "pass", energy.detail);
unlinkSync(join(fixture, "postProcessing", inPatch.region, `${inPatch.name}_T`, "0/values.dat"));
assert.equal(verify(fixture, meta, { converged: true, iterations: 100, maxResidual: 1e-8, meshOk: true, meshProblems: [] }).find(c => c.name === "Energy balance")?.status, "fail");
pass("energy validation integrates solver h flux and rejects missing variable-fluid port data");
console.log(`${checks} offline fluid groups passed.`);

if (process.argv.includes("--solver")) {
	const { LocalEngine } = await import("../src/engine/local-engine.ts");
	const { findRuntime } = await import("../src/engine/runtime.ts");
	const { home } = await import("./lib/dev-home.ts");
	const runtime = findRuntime(home); assert.ok(runtime, "ESI OpenFOAM runtime is required for --solver");
	const projectDir = resolve(process.env.FLUID_TEST_DIR ?? mkdtempSync("/private/tmp/thermal-fluid-solver-"));
	const engine = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0, pollMs: 250 });
	const solverSpec = structuredClone(spec); solverSpec.title = "Synthetic variable-property liquid acceptance";
	const { caseDir } = await engine.generateCase(solverSpec);
	// This low-speed high-Cp benchmark converges slowly. Allow more iterations, retaining the production convergence criteria.
	const control = join(caseDir, "system/controlDict");
	writeFileSync(control, readFileSync(control, "utf8").replace(/(endTime\s+)4000;/, (_, prefix) => `${prefix}12000;`).replace(/(writeInterval\s+)4000;/, (_, prefix) => `${prefix}12000;`));
	const metadata = join(caseDir, ".thermal/case.json"), caseMeta = JSON.parse(readFileSync(metadata, "utf8")); caseMeta.maxIterations = 12000; writeFileSync(metadata, JSON.stringify(caseMeta, null, 2));
	const mesh = await engine.mesh(caseDir);
	assert.ok(mesh.checkMeshPassed, mesh.problems.join("; "));
	const runId = await engine.startRun(caseDir); const result = await engine.waitForRun(runId); const checks = await engine.verify(runId);
	writeFileSync(join(projectDir, "acceptance.json"), JSON.stringify({ caseDir, result, checks }, null, 2));
	console.log(JSON.stringify({ caseDir, state: result.state, iteration: result.iteration, checks: checks.map(c => ({ name: c.name, status: c.status, detail: c.detail })) }));
	assert.ok(result.state === "converged", `Solver state ${result.state}: ${result.logTail.join(" ")}`);
	assert.equal(checks.find(c => c.name === "Energy balance")?.status, "pass");
	assert.equal(checks.find(c => c.name === `Fluid property range (${region})`)?.status, "pass");
	assert.equal(checks.filter(c => c.status === "fail").length, 0);
	// Independently integrate the supplied Cp curve over saved patch temperatures and mass fluxes.
	// This does not reuse the solver's h field and therefore detects a wrong Cp/temperature conversion.
	const timeDir = join(caseDir, String(result.iteration), region);
	const scalarValues = (text: string, field: string): number[] => {
		const uniform = new RegExp(`\\b${field}\\s+uniform\\s+([^;]+);`).exec(text);
		if (uniform) return [Number(uniform[1])];
		const nonuniform = new RegExp(`\\b${field}\\s+nonuniform\\s+List<scalar>\\s+(\\d+)\\s*\\(([\\s\\S]*?)\\)\\s*;`).exec(text);
		assert.ok(nonuniform, `Missing scalar ${field}`);
		const values = nonuniform[2].trim().split(/\s+/).map(Number); assert.equal(values.length, Number(nonuniform[1])); return values;
	};
	const fieldText = (name: string) => readFileSync(join(timeDir, name), "utf8");
	const tText = fieldText("T"), rhoText = fieldText("rho"), phiText = fieldText("phi");
	const temperatures = scalarValues(tText, "internalField"), densities = scalarValues(rhoText, "internalField");
	assert.equal(temperatures.length, densities.length);
	assert.ok(Math.max(...temperatures) - Math.min(...temperatures) > 1, "Fixture needs a nontrivial temperature distribution");
	for (let i = 0; i < temperatures.length; i++) assert.ok(Math.abs(densities[i] / fluidPropertiesAt(variable.temperatureDependent!, temperatures[i] - 273.15).densityKgPerM3 - 1) < 1e-5);
	const patch = (text: string, name: string) => { const m = new RegExp(`\\n\\s*${name}\\s*\\{([\\s\\S]*?)\\n\\s*\\}`).exec(text); assert.ok(m, `Missing patch ${name}`); return m[1]; };
	let independentHeatW = 0;
	for (const name of ["inlet", "outlet"]) {
		const ts = scalarValues(patch(tText, name), "value"), fluxes = scalarValues(patch(phiText, name), "value");
		for (let i = 0; i < Math.max(ts.length, fluxes.length); i++) independentHeatW += fluxes[fluxes.length === 1 ? 0 : i] * fluidEnthalpyChange(variable.temperatureDependent!, 25, ts[ts.length === 1 ? 0 : i] - 273.15);
	}
	const inputW = 10000 * g.plate.lengthMm * g.widthMm * 1e-6;
	assert.ok(Math.abs(independentHeatW / inputW - 1) < 0.01, `Independent Cp integral gives ${independentHeatW} W vs ${inputW} W`);
	writeFileSync(join(projectDir, "independent-properties.json"), JSON.stringify({ inputW, independentHeatW, cells: temperatures.length, minTemperatureC: Math.min(...temperatures) - 273.15, maxTemperatureC: Math.max(...temperatures) - 273.15, expectedViscosityAtMinPaS: fluidPropertiesAt(variable.temperatureDependent!, Math.min(...temperatures) - 273.15).viscosityPaS, expectedViscosityAtMaxPaS: fluidPropertiesAt(variable.temperatureDependent!, Math.max(...temperatures) - 273.15).viscosityPaS }, null, 2));
	console.log(`PASS real ESI v2512 variable-property solve and independent rho(T)/Cp integral: ${projectDir}`);
	const restricted = structuredClone(solverSpec);
	restricted.title = "Synthetic narrow-range liquid rejection";
	(restricted.materials[g.fluid.material] as FluidMaterial).temperatureDependent!.temperatureRangeC = [24, 26];
	const narrow = await engine.generateCase(restricted); const narrowMesh = await engine.mesh(narrow.caseDir);
	assert.ok(narrowMesh.checkMeshPassed, narrowMesh.problems.join("; "));
	const rejectedId = await engine.startRun(narrow.caseDir); const rejected = await engine.waitForRun(rejectedId);
	const rejectedChecks = await engine.verify(rejectedId);
	writeFileSync(join(projectDir, "range-rejection.json"), JSON.stringify({ caseDir: narrow.caseDir, result: rejected, checks: rejectedChecks }, null, 2));
	assert.equal(rejected.state, "failed");
	assert.equal(rejectedChecks.find(c => c.name === `Fluid property range (${region})`)?.status, "fail");
	console.log(`PASS real ESI range rejection at iteration ${rejected.iteration}: ${projectDir}`);
}
