/** Offline resource-contract boundaries and real engine estimate consistency. Never generates or solves. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessMeshOptions, assessResources, effectiveMemoryBudget } from "../src/engine/resource-assessment.ts";
import { LocalEngine, type LocalEngineOptions } from "../src/engine/local-engine.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import type { MachineProfile, MeshOptionsReport } from "../src/engine/types.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const budget = effectiveMemoryBudget({ totalGB: 16, reservedGB: 4, localModelGB: 3 });
assert.equal(budget.budgetGB, 9);
assert.equal(assessResources({ budget, isCad: false, memoryGB: 9 }).solverFits, true);
assert.equal(assessResources({ budget, isCad: false, memoryGB: 9.01 }).solverFits, false);
assert.equal(effectiveMemoryBudget({ totalGB: 16, reservedGB: 4, localModelGB: 20 }).budgetGB, 0);
assert.equal(effectiveMemoryBudget({ totalGB: 1, reservedGB: 2, localModelGB: 0 }).budgetGB, 0);
for (const localModelGB of [undefined, NaN, Infinity, -1]) {
	const unknown = effectiveMemoryBudget({ totalGB: 16, reservedGB: 4, localModelGB });
	assert.equal(unknown.localModelMemoryKnown, false);
	assert.ok(assessResources({ budget: unknown, isCad: false, memoryGB: 1 }).findings.some(f => f.code === "unknown-local-model-memory"));
}
assert.throws(() => effectiveMemoryBudget({ totalGB: NaN }), /physical memory/);
assert.throws(() => effectiveMemoryBudget({ totalGB: 16, reservedGB: -1 }), /Reserved memory/);
console.log("ok  effective memory deducts reserve and observed models; boundaries clamp safely and unknown observations remain explicit");

const assessment = assessResources({ budget, isCad: true, memoryGB: 12, runtimeMinutes: [2, 8], timingSource: "measured on fixture", cells: 1001, maxCells: 1000 });
assert.equal(assessment.scope, "solver-only");
assert.equal(assessment.solverFits, false);
for (const stage of assessment.stages.filter(s => s.stage !== "solver")) {
	assert.equal(stage.state, "unknown"); assert.equal(stage.memoryGB, null); assert.equal(stage.runtimeMinutes, null);
}
assert.equal(assessment.stages.find(s => s.stage === "solver")?.runtimeConfidence, "calibrated-extrapolation");
assert.ok(assessment.findings.some(f => f.code === "cell-limit-exceeded"));
assert.match(assessment.recommendations.find(r => r.id === "release-local-model-memory")!.detail, /could bring/);
const tooLarge = assessResources({ budget, isCad: false, memoryGB: 13 });
assert.match(tooLarge.recommendations.find(r => r.id === "release-local-model-memory")!.detail, /alone is insufficient/);
assert.ok(tooLarge.recommendations.find(r => r.id === "review-model-scope")!.assumptions.some(a => /Symmetry.*must be justified/.test(a)));
assert.equal(assessResources({ budget, isCad: false, memoryGB: NaN }).solverFits, null);
assert.equal(assessResources({ budget, isCad: false, memoryGB: 0.3, available: false }).stages.find(s => s.stage === "solver")!.memoryGB, null);
console.log("ok  solver scope, unknown CAD/mesh/processing costs, heuristic confidence and conditional remedies are explicit");

const none = assessMeshOptions({ budget, isCad: true, options: [{ available: false, fits: false, memoryGB: 0.3, runtimeMinutes: [0, 0] }] });
assert.equal(none.solverFits, null);
assert.ok(none.findings.some(f => f.code === "no-supported-mesh-option"));
const over = assessMeshOptions({ budget, isCad: true, options: [{ available: true, fits: false, memoryGB: 13, runtimeMinutes: [1, 2] }, { available: true, fits: false, memoryGB: 15, runtimeMinutes: [2, 3] }] });
assert.equal(over.solverFits, false);
assert.equal(over.stages.find(s => s.stage === "solver")!.memoryGB, 13);
assert.ok(over.findings.some(f => f.code === "no-fitting-mesh-option"));
assert.ok(over.recommendations.length >= 3);
console.log("ok  unavailable geometry and all-over-budget choices remain distinct and actionable");

const projectDir = mkdtempSync(join(tmpdir(), "thermal-resource-contract-"));
let commands = 0, probes = 0;
const forbidden = (): never => { commands++; throw new Error("No mesher, calibration or solver command is permitted in resource tests."); };
const runtime: RuntimeAdapter = { description: "Offline resource fixture", run: async () => forbidden(), start: forbidden };
const machine: MachineProfile = { cpu: "Offline", logicalCores: 4, performanceCores: 4, memoryGB: 16, platform: "darwin" };
const engineFor = (extra: Partial<LocalEngineOptions> = {}) => new LocalEngine({ projectDir, runtime, machine: { ...machine }, reservedMemoryGB: 4, secondsPerCellIteration: { fluid: 5e-6, solid: 1e-6 }, calibrate: false, localModelBytes: async () => { probes++; return 11.9e9; }, ...extra });
const makeCombined = (heat: LocalEngine) => new Engines(projectDir, heat, new CalculixEngine({ projectDir, runtime, timing: () => heat.timing(), machine: () => heat.machine() }));
function consistent(report: MeshOptionsReport) {
	assert.equal(report.memoryBudgetGB, report.resourceAssessment!.budget.budgetGB);
	assert.equal(report.resourceAssessment!.solverFits, report.options.filter(o => o.available).some(o => o.fits));
	for (const o of report.options) {
		assert.deepEqual(o.resourceAssessment!.budget, report.resourceAssessment!.budget);
		assert.equal(o.fits, o.available && o.resourceAssessment!.solverFits === true);
		assert.ok(!o.recommended || o.fits, "a recommendation must fit the same report budget");
	}
}
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("No network in resource tests."); };
try {
	const spec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
	spec.mesh.maxCells = 10_000_000;
	const snapshot = JSON.stringify(spec);
	const heat = engineFor();
	const report = await heat.meshOptions(spec);
	assert.equal(probes, 1, "one local-model observation per report"); consistent(report);
	assert.ok(report.options.every(o => !o.fits));
	for (const option of report.options) {
		const estimate = await heat.estimateResources({ ...spec, mesh: { ...spec.mesh, resolution: option.level } });
		assert.equal(estimate.memoryGB, option.memoryGB);
		assert.equal(estimate.fitsBudget, option.fits);
		assert.equal(estimate.resourceAssessment!.budget.budgetGB, report.memoryBudgetGB);
	}
	const ample = engineFor({ localModelBytes: async () => 0 });
	const fitting = await ample.meshOptions(spec); consistent(fitting);
	assert.ok(fitting.options.every(o => o.fits));
	assert.ok((await ample.estimateResources(spec)).fitsBudget);
	const limited = await ample.estimateResources({ ...spec, mesh: { ...spec.mesh, maxCells: 1 } });
	assert.equal(limited.fitsBudget, false);
	assert.ok(limited.resourceAssessment!.findings.some(f => f.code === "cell-limit-exceeded"));
	assert.equal(JSON.stringify(spec), snapshot);
	console.log("ok  real OpenFOAM estimates and all mesh levels share model-aware budgets without mutating the setup");

	const failedProbe = await engineFor({ localModelBytes: async () => { throw new Error("offline"); } }).memoryBudget();
	assert.equal(failedProbe.localModelMemoryKnown, false);
	const defaultProbe = engineFor({ localModelBytes: undefined });
	assert.equal((await defaultProbe.memoryBudget()).localModelMemoryKnown, false);
	for (const response of [{}, { models: [{ size: -1 }] }, { models: [{ size: "invalid" }] }]) {
		globalThis.fetch = async () => new Response(JSON.stringify(response));
		assert.equal((await defaultProbe.memoryBudget()).localModelMemoryKnown, false);
	}
	globalThis.fetch = async () => new Response(JSON.stringify({ models: [] }));
	assert.equal((await defaultProbe.memoryBudget()).localModelMemoryKnown, true);
	globalThis.fetch = async () => new Response(JSON.stringify({ models: [{ size: 3e9 }] }));
	assert.equal((await defaultProbe.memoryBudget()).budgetGB, 9);
	console.log("ok  unreachable, malformed and measured-empty model probes do not collapse into the same evidence");

	const lid = JSON.parse(readFileSync(new URL("../tutorials/03-lid-warpage/spec.json", import.meta.url), "utf8")) as SimulationSpec;
	lid.mesh.maxCells = 10_000_000;
	const calc = makeCombined(heat);
	const calcEstimate = await calc.estimateResources(lid);
	assert.equal(calcEstimate.fitsBudget, false);
	assert.equal(calcEstimate.resourceAssessment!.solverFits, false);
	const calcOptions = await calc.meshOptions(lid); consistent(calcOptions);
	assert.ok(calcOptions.options.every(o => !o.fits && !o.recommended));
	console.log("ok  CalculiX-only estimates and mesh recommendations honor the same effective allocation");

	const coupled = structuredClone(lid); coupled.mechanics!.temperatures = "openfoam";
	const heatCost = await ample.estimateResources(coupled);
	const stressCost = await makeCombined(ample).calculix.estimateResources(coupled);
	assert.ok(stressCost.memoryGB > heatCost.memoryGB, "fixture exercises the previously missed stress peak");
	const between = (stressCost.memoryGB + heatCost.memoryGB) / 2;
	const boundedHeat = engineFor({ machine: { ...machine, memoryGB: 1000 }, localModelBytes: async () => { probes++; return (1000 - 4 - between) * 1e9; } });
	const coupledEngine = makeCombined(boundedHeat);
	const beforeProbe = probes;
	const combined = await coupledEngine.estimateResources(coupled);
	assert.equal(probes - beforeProbe, 1, "coupled estimates reuse the heat budget observation");
	assert.equal(combined.memoryGB, stressCost.memoryGB);
	assert.equal(combined.fitsBudget, false);
	assert.ok(combined.resourceAssessment!.findings.some(f => f.code === "solver-memory-exceeded"));
	assert.ok((await boundedHeat.estimateResources(coupled)).fitsBudget, "heat fits but stress does not");
	const beforeOptions = probes;
	const coupledOptions = await coupledEngine.meshOptions(coupled); consistent(coupledOptions);
	assert.equal(probes - beforeOptions, 1, "coupled choices reuse the heat report's budget");
	assert.equal(coupledOptions.options.find(o => o.level === "medium")!.fits, false);
	assert.equal(commands, 0);
	assert.deepEqual(readdirSync(projectDir), [], "estimates must not generate simulation artifacts");
	console.log("ok  coupled heat/stress uses the sequential peak, shares one occupancy snapshot and issues no runtime commands");
} finally { globalThis.fetch = originalFetch; rmSync(projectDir, { recursive: true, force: true }); }
