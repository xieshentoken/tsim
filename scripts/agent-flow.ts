/**
 * The agent's tool sequence against the real engine, without an LLM: each call
 * goes through the same gate the Pi extension applies, then the tool's execute().
 * Checks that the gates block out-of-order calls and that a confirmed spec runs
 * through to verified results.
 *
 * Usage: node scripts/agent-flow.ts [projectDir]
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProjectState } from "../src/agent/project-state.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findCalculix, findRuntime } from "../src/engine/runtime.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { Engines } from "../src/engine/engines.ts";
import { home, syntheticStepCommand } from "./lib/dev-home.ts";
import type { AppUi, MeshOptionsReport } from "../src/engine/types.ts";
import { StudyRunner, type Study } from "../src/engine/study.ts";

const projectDir = resolve(process.argv[2] || join(home.projects, "test-agent-flow"));
const runtime = findRuntime(home);
if (!runtime) {
	console.log("SKIP: no OpenFOAM installation found");
	process.exit(0);
}

const geometry = findGeometryWorker(home);
const openfoam = new LocalEngine({ projectDir, runtime, geometry, localModelBytes: async () => 0 });
const engine = new Engines(projectDir, openfoam, new CalculixEngine({ projectDir, runtime: findCalculix(home), timing: () => openfoam.timing(), machine: () => openfoam.machine() }));
const state = new ProjectState(projectDir, "v2512");
let reviews = 0;
let meshChoices = 0;
let lastMeshReport: MeshOptionsReport | undefined;
const ui: AppUi = {
	async reviewSpec(_spec, summary) {
		reviews++;
		assert.ok(summary.length > 0);
		return { confirmed: true };
	},
	async showView() {},
	async chooseMesh(report) {
		meshChoices++;
		lastMeshReport = report;
		// The coarse prism option: 3 cells across the narrowest gap. Coarser meshes (0.4–0.5 mm, about
		// 2 cells) undershoot the inlet temperature near the jet, and the checks rightly fail them.
		const coarse = report.options.find((o) => o.id === "extruded-coarse")!;
		return { custom: { scheme: "extruded", cellSizeMm: coarse.cellSizeMm!, layers: 8 } };
	},
};
const studies = new StudyRunner(engine, projectDir);
const tools = new Map(createThermalTools({ engine, ui, state, studies }).map((t) => [t.name, t]));

async function call(name: string, params: Record<string, unknown>) {
	const blocked = state.gate(name, params);
	if (blocked) return { blocked };
	const tool = tools.get(name)!;
	const result = await tool.execute(`call-${name}`, params as never, undefined, undefined, undefined as never);
	return { text: result.content.map((c) => ("text" in c ? c.text : "")).join(""), details: result.details as never };
}

// The agent builds the spec value by value, as a model would.
const spec = JSON.parse(readFileSync(join(import.meta.dirname, "..", "tutorials", "01-tim-stack", "spec.json"), "utf8"));
const { schemaVersion: _v, runtime: _r, assumptions: _a, ...values } = spec;
const changes = Object.entries(values).map(([key, value]) => ({ path: `/${key}`, value, source: "user", rationale: "From the tutorial." }));
const update = await call("update_spec", { changes });
assert.match(update.text ?? "", /complete and consistent/);
console.log("ok  spec built through update_spec");

const early = await call("generate_case", {});
assert.match(early.blocked ?? "", /review_spec/);
console.log("ok  generate_case blocked before the user confirms");

await call("review_spec", { summary: "100 W through chip, TIM and spreader; top at 40 °C." });
assert.equal(reviews, 1);
assert.match((await call("run_solver", { action: "start" })).blocked ?? "", /mesh_case/);
console.log("ok  run_solver blocked before meshing");

assert.ok((await call("estimate_resources", {})).text);
assert.match((await call("generate_case", {})).text ?? "", /Case written/);
const mesh = await call("mesh_case", {});
assert.match(mesh.text ?? "", /"checkMeshPassed": true/);
const start = await call("run_solver", { action: "start" });
assert.equal(start.blocked, undefined, String(start.blocked));
const runId = (start.details as { runId: string }).runId;
console.log(`ok  ${runId} started after confirm → estimate → generate → mesh`);

let status: { state: string; iteration: number };
do {
	await new Promise((r) => setTimeout(r, 1000));
	status = (await call("run_solver", { action: "status", runId })).details as never;
} while (status.state === "running");
assert.equal(status.state, "converged");
console.log(`ok  converged after ${status.iteration} iterations`);

const verify = await call("verify_results", { runId });
assert.doesNotMatch(verify.text ?? "", /FAIL/);
console.log(verify.text!.split("\n").map((l) => `    ${l}`).join("\n"));
const metrics = await call("compute_metrics", { runId, metrics: ["maxTemperature", "thermalResistance"] });
console.log(metrics.text!.split("\n").map((l) => `    ${l}`).join("\n"));

const explained = await call("explain_case_file", { path: "0/chip/T" });
assert.match(explained.text ?? "", /chip_to_tim: coupled to 'tim'/);
console.log("ok  explain_case_file annotates the generated file");

state.applyChanges([{ path: "/boundaries/0/condition/wPerM2", value: 300000, source: "user", rationale: "More power." }]);
assert.match((await call("mesh_case", {})).blocked ?? "", /generate_case/);
console.log("ok  editing the spec closes the gates again");

// STEP files: the agent's first look at a CAD assembly.
if (geometry) {
	mkdirSync(join(projectDir, "cad"), { recursive: true });
	execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
	const outside = await call("inspect_geometry", { file: "../secret.step" });
	assert.match(outside.blocked ?? "", /inside the project/);
	const report = await call("inspect_geometry", { file: "cad/heatsink-air.step" });
	assert.match(report.text ?? "", /"cadName": "HEATSINK_AL"/);
	assert.match(report.text ?? "", /"mesher": "rectilinear"/);
	console.log("ok  inspect_geometry reads the STEP assembly and refuses paths outside the project");
}

// A pin-fin cold plate: the mesh choice gates the review, and a study compares two flow rates.
if (geometry) {
	const cold = JSON.parse(readFileSync(join(import.meta.dirname, "..", "examples", "cold-plate.spec.json"), "utf8"));
	cold.title = "Agent-flow cold plate";
	cold.geometry = { kind: "cad", file: "cad/pinfin-coldplate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid", material: "copper" }] };
	cold.fluidDomain = { kind: "coverPlate", material: "water", outline: { kind: "auto", marginMm: 3 }, ports: [{ id: "inletPort", xMm: 6.4, yMm: 12, diameterMm: 2.6 }, { id: "outletPort", xMm: 33.6, yMm: 12, diameterMm: 2.6 }] };
	cold.heatSources = [];
	cold.interfaces = [];
	cold.boundaries[0].condition.flow.litersPerMin = 0.1;
	cold.boundaries[2] = { id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 20000 } };
	cold.mesh = { mesher: "auto", resolution: "coarse", maxCells: 2000000, boundaryLayers: false };
	cold.outputs.probes = [];
	for (const k of ["silicon", "bnSilicone"]) delete cold.materials[k];
	delete cold.sweep;
	state.draft = { ...state.draft, assumptions: [] };
	const { schemaVersion: _sv, runtime: _rt, assumptions: _as, ...coldValues } = cold;
	await call("update_spec", { changes: Object.entries(coldValues).map(([key, value]) => ({ path: `/${key}`, value, source: "user", rationale: "Test." })) });
	assert.match((await call("get_spec", {})).text ?? "", /complete and consistent/);
	assert.match((await call("review_spec", { summary: "x" })).blocked ?? "", /choose_mesh/);
	console.log("ok  review_spec waits for the user's mesh choice");

	const choice = await call("choose_mesh", { summary: "Finer meshes resolve the gaps between pins better but take longer." });
	assert.match(choice.text ?? "", /custom extruded mesh with 0.254 mm cells and 8 layers/);
	assert.ok(lastMeshReport!.options.some((o) => o.scheme === "extruded" && o.available));
	assert.equal((state.draft.mesh as { cellSizeMm: number }).cellSizeMm, 0.254);
	assert.equal(state.gate("review_spec", {}), undefined);
	console.log(`ok  choose_mesh showed ${lastMeshReport!.options.length} options and applied the user's custom choice`);

	await call("review_spec", { summary: "Pin-fin plate, 20 kW/m² from below, water." });
	const started = await call("start_study", {
		title: "Flow rates",
		summary: "The same plate at 0.1 and 0.15 L/min (port jets stay steady: Re below 1500).",
		variants: [
			{ label: "0.1 L/min", changes: [] },
			{ label: "0.15 L/min", changes: [{ path: "/boundaries/0/condition/flow/litersPerMin", value: 0.15 }] },
		],
	});
	const id = (started.details as unknown as { study: Study }).study.id;
	const study = await studies.wait(id);
	const table = (await call("study_status", { studyId: id })).text!;
	console.log(table.split("\n").map((l) => `    ${l}`).join("\n"));
	assert.equal(study.state, "finished");
	assert.ok(study.variants.every((v) => v.verified), "every variant verified");
	const [slow, fast] = study.variants.map((v) => v.summary!);
	// Same heat, 1.5× the mass flow: the coolant rise falls to 2/3 (energy balance), Δp rises, the plate cools.
	assert.ok(Math.abs(fast.coolantRiseK! / slow.coolantRiseK! - 2 / 3) < 0.02 && fast.pressureDropPa! > slow.pressureDropPa! && fast.avgSurfaceC! < slow.avgSurfaceC!);
	console.log("ok  study: 1.5× the flow cuts the coolant rise to 2/3, raises the pressure drop and cools the plate");
}

// A lid stack with warpage: the same tools, solved by CalculiX through the engine router.
if (findCalculix(home)) {
	const fresh = new ProjectState(projectDir, "v2512");
	const lidTools = new Map(createThermalTools({ engine, ui, state: fresh, studies }).map((t) => [t.name, t]));
	const lcall = async (name: string, params: Record<string, unknown>) => {
		const blocked = fresh.gate(name, params);
		if (blocked) return { blocked };
		const result = await lidTools.get(name)!.execute(`call-${name}`, params as never, undefined, undefined, undefined as never);
		return { text: result.content.map((c) => ("text" in c ? c.text : "")).join(""), details: result.details as never };
	};
	const looked = await lcall("lookup_material", { query: "copper" });
	assert.match(looked.text ?? "", /"youngsModulusGPa":117/);
	const spec = JSON.parse(readFileSync(join(import.meta.dirname, "..", "tutorials", "03-lid-warpage", "spec.json"), "utf8"));
	spec.mesh.resolution = "coarse";
	const { schemaVersion: _s, runtime: _r, assumptions: _a, ...vals } = spec;
	await lcall("update_spec", { changes: Object.entries(vals).map(([k, v]) => ({ path: `/${k}`, value: v, source: "user", rationale: "Test." })) });
	assert.equal(fresh.gate("review_spec", {}), undefined, "parametric shapes need no mesh choice");
	await lcall("review_spec", { summary: "Lidded die in still air." });
	const est = await lcall("estimate_resources", {});
	assert.match(est.text ?? "", /CalculiX/);
	await lcall("generate_case", {});
	assert.match((await lcall("mesh_case", {})).text ?? "", /"checkMeshPassed": true/);
	const started = await lcall("run_solver", { action: "start" });
	const runId = (started.details as unknown as { runId: string }).runId;
	await engine.waitForRun(runId);
	const verified = await lcall("verify_results", { runId });
	assert.doesNotMatch(verified.text ?? "", /FAIL/);
	const metrics = await lcall("compute_metrics", { runId, metrics: ["warpage", "timResistance", "bondLineThickness", "vonMisesStress", "interfaceStress"] });
	assert.match(metrics.text ?? "", /warpage: [\d.]+ µm/);
	console.log("ok  lid stack through the tools: CalculiX ran, verified, warpage/TIM/BLT/stress reported");

	const study = await lcall("start_study", {
		title: "TIM gap",
		summary: "25 and 100 µm gaps.",
		variants: [
			{ label: "25 µm", changes: [{ path: "/geometry/tim/gapMm", value: 0.025 }] },
			{ label: "100 µm", changes: [{ path: "/geometry/tim/gapMm", value: 0.1 }] },
		],
	});
	const done = await studies.wait((study.details as unknown as { study: Study }).study.id);
	const [thin, thick] = done.variants.map((v) => v.summary!);
	assert.ok(done.variants.every((v) => v.verified), JSON.stringify(done.variants.map((v) => v.failedChecks)));
	assert.ok(Math.abs((thick.rTimKmm2W! - thin.rTimKmm2W!) - 7.5) < 0.4, `${thin.rTimKmm2W} → ${thick.rTimKmm2W}`);
	console.log(`ok  gap study through the tools: R_TIM ${thin.rTimKmm2W} → ${thick.rTimKmm2W} K·mm²/W, BLT ${thin.bltMeanUm} → ${thick.bltMeanUm} µm, warpage ${thin.warpageUm} / ${thick.warpageUm} µm`);
}
