/** Physical-input acceptance without a model call; --solver runs tiny isolated numerical cases. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Value } from "typebox/value";
import { HeatSource, type SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import { surfacePowerEvidence } from "../src/engine/surface-power.ts";
import { calculixSurfacePower } from "../src/engine/calculix/surface-power.ts";
import { buildDeck } from "../src/engine/calculix/deck.ts";
import { hexMeshFor } from "../src/engine/calculix/mesh.ts";
import { quickEstimate } from "../src/engine/quick.ts";
import { verify, type CaseMeta } from "../src/engine/analysis.ts";
import { latestHeatFlows, readDat } from "../src/engine/results.ts";

const base = JSON.parse(readFileSync(new URL("../tutorials/01-tim-stack/spec.json", import.meta.url), "utf8")) as SimulationSpec;
base.title = "Isolated surface power acceptance";
base.geometry = { kind: "layeredStack", footprintMm: { x: 20, y: 20 }, layers: [{ id: "block", material: "copper", thicknessMm: 2 }] };
base.materials = { copper: { kind: "solid", name: "Synthetic test solid", densityKgPerM3: 8000, specificHeatJPerKgK: 400, conductivity: { kind: "isotropic", wPerMK: 10 }, source: { kind: "measured", method: "synthetic acceptance fixture" } } };
base.interfaces = []; base.assumptions = []; base.mesh.resolution = "coarse"; base.execution = { cores: 1 };
base.boundaries[0].condition = { kind: "surfacePower", powerW: 10 };
const surface = () => structuredClone(base);
let groups = 0;
const pass = (name: string) => console.log(`PASS ${++groups}: ${name}`);

assert.deepEqual(validateSpec(base).filter(i => i.level === "error"), []);
const legacy = surface(); legacy.heatSources = [{ id: "bodyHeat", body: "block", powerW: 10 }]; legacy.boundaries[0].condition = { kind: "adiabatic" };
assert.deepEqual(validateSpec(legacy).filter(i => i.level === "error"), []);
const invalid = structuredClone(legacy);
Object.assign(invalid.heatSources[0], { where: { kind: "bodyFace", body: "block", side: "zMin" } });
assert.equal(Value.Check(HeatSource, invalid.heatSources[0]), false);
assert.match(validateSpec(invalid)[0].message, /surfacePower/);
assert.throws(() => buildCase(invalid), /unsupported fields/);
assert.throws(() => buildDeck(invalid, hexMeshFor(invalid)), /unsupported fields/);
for (const powerW of [0, -1, NaN, Infinity]) {
	const spec = surface(); spec.boundaries[0].condition = { kind: "surfacePower", powerW };
	assert.ok(validateSpec(spec).some(i => i.level === "error"));
}
pass("body-total-power compatibility; unknown selectors and invalid surface powers refused");

const built = buildCase(base);
assert.match(built.files["0.orig/block/T"], /mode\s+power;/);
assert.match(built.files["0.orig/block/T"], /Q\s+constant 10;/);
assert.equal(built.files["constant/block/fvOptions"], undefined);
const load = JSON.parse(built.files["surface-power.json"])[0];
assert.equal(load.powerW, 10); assert.ok(Math.abs(load.areaM2 - 0.0004) < 1e-12); assert.ok(Math.abs(load.fluxWPerM2 - 25000) < 1e-8);
const bodyOptions = buildCase(legacy).files["constant/block/fvOptions"];
assert.match(bodyOptions, /volumeMode\s+absolute;/); assert.match(bodyOptions, /explicit\s+10;/);
const q = quickEstimate(base); assert.equal(q.applicable, true); if (q.applicable) assert.equal(q.heatW, 10);
const cad = surface(); cad.geometry = { kind: "cad", file: "fixture.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "block", cadName: "*", material: "copper", role: "solid" }] };
cad.boundaries[0].where = { kind: "bodyFace", body: "block", side: "zMin" };
const cadPlan = { ...built.plan, regions: [{ ...built.plan.regions[0], patches: ["chipPower"] }] };
const pending = surfacePowerEvidence(cad, cadPlan)[0]; assert.equal(pending.areaSource, "pending mesh"); assert.equal(pending.areaM2, undefined);
const resolved = surfacePowerEvidence(cad, cadPlan, () => 0.0002)[0]; assert.equal(resolved.fluxWPerM2, 50000); assert.equal(resolved.areaSource, "resolved mesh");
assert.equal(quickEstimate(cad).applicable, false);
assert.throws(() => surfacePowerEvidence(cad, { regions: [...cadPlan.regions, { ...cadPlan.regions[0], name: "second" }] }), /exactly one/);
assert.throws(() => surfacePowerEvidence(cad, { regions: [{ ...cadPlan.regions[0], kind: "fluid" }] }), /including fluid/);
assert.throws(() => surfacePowerEvidence(cad, cadPlan, () => 0), /positive/);
pass("OpenFOAM preserves total Q; CAD area stays pending; ambiguous, empty and fluid selections refused");

for (const resolution of ["coarse", "medium"] as const) {
	const spec = surface(); spec.mesh.resolution = resolution;
	const mesh = hexMeshFor(spec), ccx = calculixSurfacePower(spec, mesh), deck = buildDeck(spec, mesh);
	const evidence = ccx.evidence[0]; assert.ok(Math.abs(evidence.areaM2! - 0.0004) < 1e-12);
	const dflux = [...deck.inp.matchAll(/^(\d+),S(\d+),([^\n]+)$/gm)];
	assert.ok(dflux.length > 1);
	const generatedPower = dflux.reduce((sum, [, elem, face, flux]) => {
		const selected = mesh.exterior.find(x => x.elem === Number(elem) && x.face === Number(face)); assert.ok(selected);
		return sum + Number(flux) * selected.areaMm2 * 1e-6;
	}, 0);
	assert.ok(Math.abs(generatedPower - 10) < 1e-8, `Generated CalculiX total ${generatedPower}`);
	assert.match(deck.inp, /Surface power chipPower: 10 W/);
}
const noFace = surface(); noFace.boundaries[0].where = { kind: "faceGroup", id: "absent" };
assert.throws(() => buildDeck(noFace, hexMeshFor(noFace)), /positive selected mesh area/);
pass("CalculiX actual DFLUX face records integrate to 10 W on two mesh resolutions");

const fixture = mkdtempSync("/private/tmp/thermal-physical-intent-verify-");
const dat = (name: string, body: string) => { const dir = join(fixture, "postProcessing", "block", name, "0"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "values.dat"), body); };
const meta: CaseMeta = { spec: base, plan: built.plan, monitors: built.monitors, maxIterations: built.maxIterations };
dat("minMax_block", "100\tT\t312.15\t(0 0 0)\t333.15\t(0 0 0)\n");
dat("heatFlux_block", "100\tbottom\t0\t0\t10\n100\ttop\t0\t0\t-10\n");
dat("T_block_bottom", "# Area : 0.0004\n100\t318.15\n");
const run = { converged: true, flowStalled: true, settledWithinK: 0.001, flowResidual: 0.01, iterations: 100, maxResidual: 0.01, meshOk: true, meshProblems: [] };
const verified = verify(fixture, meta, run);
assert.equal(verified.find(c => c.name === "Applied surface power (chipPower)")?.status, "pass");
assert.equal(verified.find(c => c.name === "1D thermal resistance")?.status, "pass");
const drift = verified.find(c => c.name === "Converged")!.detail;
assert.match(drift, /iteration drift, not temperature accuracy/); assert.doesNotMatch(drift, /reliable to|temperatures are what count/);
const bounds = verified.find(c => c.name === "Temperatures physically possible")!;
assert.equal(bounds.status, "warning"); assert.match(bounds.detail, /does not establish/); assert.doesNotMatch(bounds.detail, /are unaffected/);
const bodyResolution = verify(fixture, { ...meta, spec: legacy }, run).find(c => c.name === "Mesh resolution")!;
assert.equal(bodyResolution.status, "warning"); assert.match(bodyResolution.detail, /cell count alone does not establish/);
dat("heatFlux_block", "100\tbottom\t0\t0\t9\n100\ttop\t0\t0\t-9\n");
const wrong = verify(fixture, meta, run);
assert.equal(wrong.find(c => c.name === "Energy balance")?.status, "pass");
assert.equal(wrong.find(c => c.name === "Applied surface power (chipPower)")?.status, "fail", "global balance cannot hide wrong applied Q");
unlinkSync(join(fixture, "postProcessing/block/T_block_bottom/0/values.dat"));
assert.equal(verify(fixture, meta, run).find(c => c.name === "Applied surface power (chipPower)")?.status, "fail");
pass("observable checks reject wrong/missing Q evidence; iteration drift and energy balance do not claim accuracy");

if (process.argv.includes("--solver") || process.argv.includes("--calculix")) {
	const { LocalEngine } = await import("../src/engine/local-engine.ts");
	const { CalculixEngine } = await import("../src/engine/calculix/engine.ts");
	const { findRuntime, findCalculix } = await import("../src/engine/runtime.ts");
	const { homeLayout, resolveHomeRoot } = await import("../src/platform/home.ts");
	const projectDir = mkdtempSync("/private/tmp/thermal-physical-intent-solver-");
	const installed = homeLayout(resolveHomeRoot({ repoRoot: join(import.meta.dirname, "..") }));
	// Read the installed runtime, while giving solver subprocesses a fresh whitespace-free home.
	const home = { ...homeLayout(join(projectDir, "runtime-home")), runtime: installed.runtime };
	mkdirSync(home.childHome, { recursive: true }); mkdirSync(home.tmp, { recursive: true });
	const runtime = findRuntime(home); assert.ok(runtime, "OpenFOAM runtime required");
	const engine = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0, pollMs: 250, calibrate: false });
	const evidence: unknown[] = [];
	for (const spec of process.argv.includes("--solver") ? [surface(), legacy] : []) {
		spec.title = spec.heatSources.length ? "Body total power fixture" : "Surface total power fixture";
		const { caseDir } = await engine.generateCase(spec);
		const mesh = await engine.mesh(caseDir); assert.ok(mesh.checkMeshPassed, mesh.problems.join("; "));
		if (!spec.heatSources.length) {
			assert.equal(mesh.surfacePowerEvidence?.[0].areaSource, "resolved mesh");
			assert.ok(Math.abs(mesh.surfacePowerEvidence[0].areaM2! - 0.0004) < 1e-10);
		}
		const id = await engine.startRun(caseDir), status = await engine.waitForRun(id), checks = await engine.verify(id);
		assert.equal(status.state, "converged", status.logTail.join("\n"));
		const heat = latestHeatFlows(readDat(caseDir, "block", "heatFlux_block"));
		assert.ok(Math.abs(-heat.top - 10) < 0.1, `Removed ${-heat.top} W instead of 10 W`);
		if (!spec.heatSources.length) {
			assert.equal(checks.find(c => c.name === "Applied surface power (chipPower)")?.status, "pass");
			assert.equal(checks.find(c => c.name === "1D thermal resistance")?.status, "pass");
		}
		assert.equal(checks.filter(c => c.status === "fail").length, 0, JSON.stringify(checks));
		evidence.push({ caseDir, status: status.state, iterations: status.iteration, heat, checks });
		console.log(`SOLVER PASS ${spec.title}: ${mesh.cells} cells, ${status.iteration} iterations, heat out ${-heat.top} W`);
	}
	const ccxRuntime = findCalculix(home); assert.ok(ccxRuntime, "CalculiX runtime required");
	const ccx = new CalculixEngine({ projectDir, runtime: ccxRuntime, timing: () => engine.timing(), machine: () => engine.machine() });
	const ccxSpec = surface(); ccxSpec.title = "CalculiX surface total power fixture";
	const { caseDir } = await ccx.generateCase(ccxSpec);
	const ccxMesh = await ccx.mesh(caseDir); assert.ok(ccxMesh.checkMeshPassed);
	assert.equal(ccxMesh.surfacePowerEvidence?.[0].areaSource, "resolved mesh");
	const id = await ccx.startRun(caseDir), status = await ccx.waitForRun(id), checks = await ccx.verify(id);
	assert.equal(status.state, "converged", status.logTail.join("\n"));
	assert.equal(checks.find(c => c.name === "Energy balance")?.status, "pass", JSON.stringify(checks));
	assert.equal(checks.filter(c => c.status === "fail").length, 0, JSON.stringify(checks));
	evidence.push({ caseDir, status: status.state, checks });
	writeFileSync(join(projectDir, "acceptance.json"), JSON.stringify(evidence, null, 2));
	console.log(`SOLVER PASS CalculiX: ${projectDir}/acceptance.json`);
}
console.log(`${groups} physical-intent groups passed.`);
