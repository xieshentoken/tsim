/**
 * Offline checks, no LLM and no OpenFOAM needed:
 *   - the example specs pass schema + semantic validation
 *   - common mistakes are caught with readable messages
 *   - the run gates open only for a confirmed, unchanged spec
 *   - case generation writes the OpenFOAM settings that were verified against real runs
 *
 * Run: npm run check   (Node 24 runs the TypeScript directly)
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadTutorials, tutorialPrompt } from "../src/app/main/resources.ts";
import { validateSpec } from "../src/spec/validate.ts";
import type { SimulationSpec as SimulationSpecT } from "../src/spec/schema.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { dictionary } from "../src/engine/foam/dict.ts";
import { UnsupportedError } from "../src/engine/templates/blockmesh.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import { cadNameMatches, mapBodies, rectilinearPlan, type CadBody } from "../src/engine/cad/plan.ts";
import { extrudedEstimate, memoryGB, recommendedCores, runtimeMinutes } from "../src/engine/estimate.ts";
import { flowRegime } from "../src/engine/regime.ts";
import { hexMeshFor } from "../src/engine/calculix/mesh.ts";
import { mapTemperatures, mappingCheck } from "../src/engine/calculix/mapping.ts";
import { decodeFeMesh, encodeFeMesh, feMeshFromFoam, partVolumes } from "../src/engine/calculix/femesh.ts";
import { buildFeDeck, flatness } from "../src/engine/calculix/cad.ts";
import { loadSteps } from "../src/engine/calculix/history.ts";
import { creepLines, materialLines, plasticLines } from "../src/engine/calculix/materials.ts";
import { stepEnds, stepLines } from "../src/engine/calculix/history.ts";
import { readDat } from "../src/engine/calculix/results.ts";
import { conductionRise, interpolate, kPolynomial, secantCte } from "../src/spec/tables.ts";
import { lidLayout } from "../src/spec/lidstack.ts";
import { faceGroupsOf } from "../src/spec/bodies.ts";
import { writeFileSync, mkdirSync } from "node:fs";
import { meshPlan } from "../src/engine/templates/blockmesh.ts";
import type { LegacyVtk } from "../src/engine/surfaces.ts";
import { buildDeck, partVolumeMm3 } from "../src/engine/calculix/deck.ts";
import { timoshenkoCurvature } from "../src/engine/calculix/analysis.ts";
import { solverFor } from "../src/engine/solver.ts";
import { LIBRARY, lookupMaterial } from "../src/spec/library.ts";
import { fluidProps } from "../src/engine/templates/materials.ts";
import { setPatchTypes } from "../src/engine/foam/boundary.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { providerSafeSchema } from "../src/agent/tool-schema.ts";
import { foundationChecks } from "./checks/foundation.ts";
import { workflowChecks } from "./checks/workflow.ts";
import { reportChecks } from "./checks/report.ts";
import { sensorChecks } from "./checks/sensors.ts";
import { anisotropyChecks } from "./checks/anisotropy.ts";
import { faceGroupChecks } from "./checks/face-groups.ts";
import { channelChecks } from "./checks/channels.ts";
import { mappingChecks } from "./checks/mapping.ts";
import { meshStudyChecks } from "./checks/mesh-study.ts";
import { phase4Checks } from "./checks/phase4.ts";
import { transientChecks } from "./checks/transient.ts";
import { simplifyChecks } from "./checks/simplify.ts";
import { judgementChecks } from "./checks/judgement.ts";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { openfoamPathProblem } from "../src/platform/home.ts";
import { bankFriction, bankNusselt, handCheck, quickEstimate, quickText, spreading, type QuickEstimate, type QuickResult } from "../src/engine/quick.ts";
import type { LayerResult } from "../src/engine/cad/worker.ts";
import { materialFromInputs, parseMaterialTable } from "../src/spec/material-data.ts";
import { materialIssues } from "../src/spec/material-check.ts";
import { UserLibrary } from "../src/spec/user-library.ts";
import { materialVariants } from "../src/engine/compare.ts";
import { evaluateGoals, estimatedValues, goalsText } from "../src/engine/goals.ts";
import { calibrated, changesAt, design, estimator, latinHypercube, planner, rng, setUp, variablesFrom } from "../src/engine/optimize.ts";
import { StudyRunner, applyVariant, type Study } from "../src/engine/study.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const examplesDir = join(import.meta.dirname, "fixtures", "examples");
const tutorialsDir = join(import.meta.dirname, "..", "tutorials");
const load = (name: string) => JSON.parse(readFileSync(join(examplesDir, name), "utf8"));
const tutorial = (name: string) => JSON.parse(readFileSync(join(tutorialsDir, name, "spec.json"), "utf8"));
let passed = 0;
const failures: Array<{ name: string; error: unknown }> = [];
const pending: Array<Promise<void>> = [];
/** Runs one check; a failure is reported and the run goes on, so one break shows every other. */
const check = (name: string, fn: () => void | Promise<void>) => {
	const done = () => {
		passed++;
		console.log(`ok  ${name}`);
	};
	const failed = (error: unknown) => {
		failures.push({ name, error });
		console.log(`FAIL ${name}\n     ${String((error as Error)?.message ?? error).split("\n").slice(0, 6).join("\n     ")}`);
	};
	try {
		const r = fn();
		if (r instanceof Promise) pending.push(r.then(done, failed));
		else done();
	} catch (e) {
		failed(e);
	}
};

for (const file of readdirSync(examplesDir).filter((f) => f.endsWith(".spec.json"))) {
	check(`example ${file} is valid`, () => {
		const issues = validateSpec(load(file));
		assert.deepEqual(issues.filter((i) => i.level === "error"), [], JSON.stringify(issues, null, 2));
	});
}

for (const { id: name, reference, ...guide } of loadTutorials(tutorialsDir)) {
	if (reference) {
		check(`tutorial ${name} opens as a reference guide`, () => {
			assert.throws(() => tutorialPrompt({ ...guide, id: name, reference }), /current task/);
		});
		continue;
	}
	check(`tutorial ${name} is valid with no warnings`, () => {
		assert.deepEqual(validateSpec(tutorial(name)), []);
	});
}

check("STL without confirmed units is rejected", () => {
	const spec = load("heat-sink-forced-air.spec.json");
	spec.geometry.unitsConfirmedByUser = false;
	assert.ok(validateSpec(spec).some((i) => i.path === "/geometry/unitsConfirmedByUser"));
});

check("natural convection without gravity is rejected", () => {
	const spec = load("heat-sink-forced-air.spec.json");
	spec.boundaries = spec.boundaries.filter((b: { id: string }) => b.id !== "inlet" && b.id !== "outlet");
	spec.boundaries.push({ id: "open", where: { kind: "domainFace", face: "zMax" }, condition: { kind: "opening", ambientTemperatureC: 25 } });
	spec.physics.gravity = { kind: "off" };
	assert.ok(validateSpec(spec).some((i) => i.path === "/physics/gravity"));
});

check("solid body with a fluid material is rejected", () => {
	const spec = load("cold-plate.spec.json");
	spec.geometry.bodies[0].material = "water";
	assert.ok(validateSpec(spec).some((i) => i.message.includes("is a solid but material 'water' is a fluid")));
});

check("schema errors point at the bad field", () => {
	const spec = load("cold-plate.spec.json");
	spec.heatSources[0].powerW = -5;
	assert.ok(validateSpec(spec).some((i) => i.path === "/heatSources/0/powerW"));
});

check("sweep path must exist", () => {
	const spec = load("cold-plate.spec.json");
	spec.sweep.parameters[0].path = "/materials/bnSilicone/conductivity/kz";
	assert.ok(validateSpec(spec).some((i) => i.path === "/sweep/parameters/0/path"));
});

check("gates open only for a confirmed, unchanged spec", () => {
	const state = new ProjectState("/tmp/project", "v2512");
	state.draft = load("cold-plate.spec.json");
	assert.match(state.gate("generate_case", {}) ?? "", /review_spec/);

	state.markConfirmed();
	assert.equal(state.gate("generate_case", {}), undefined);
	assert.match(state.gate("mesh_case", {}) ?? "", /generate_case/);

	state.markCaseGenerated("/tmp/project/case");
	state.markMeshed();
	assert.match(state.gate("run_solver", { action: "start" }) ?? "", /estimate_resources/);
	state.recordEstimate({ cells: 2e6, memoryGB: 4, runtimeMinutes: [20, 40], cores: 4, timingSource: "test", fitsBudget: true, conflicts: ["Unload local model qwen3-32b (19 GB)"], notes: [] });
	assert.match(state.gate("run_solver", { action: "start" }) ?? "", /Unload local model/);
	state.recordEstimate({ cells: 2e6, memoryGB: 4, runtimeMinutes: [20, 40], cores: 4, timingSource: "test", fitsBudget: true, conflicts: [], notes: [] });
	assert.equal(state.gate("run_solver", { action: "start" }), undefined);

	state.applyChanges([{ path: "/heatSources/0/powerW", value: 200, source: "user", rationale: "User changed the power." }]);
	assert.match(state.gate("generate_case", {}) ?? "", /review_spec/);
	assert.match(state.gate("run_solver", { action: "start" }) ?? "", /mesh_case/);
	assert.equal(state.gate("run_solver", { action: "status", runId: "r1" }), undefined);
});

check("update_spec keeps the assumption list in sync", () => {
	const state = new ProjectState("/tmp/project", "v2512");
	state.draft = load("cold-plate.spec.json");
	const paths = () => (state.draft.assumptions as Array<{ path: string }>).map((a) => a.path);

	state.applyChanges([{ path: "/physics/flowRegime", value: "laminar", source: "user", rationale: "User said laminar." }]);
	assert.ok(!paths().includes("/physics/flowRegime"));

	state.applyChanges([{ path: "/mesh/resolution", value: "fine", source: "inferred", rationale: "Thin TIM needs finer cells." }]);
	assert.ok(paths().includes("/mesh/resolution"));

	assert.throws(() => state.applyChanges([{ path: "/assumptions/0", value: {}, source: "user", rationale: "x" }]), /managed by the app/);
});

check("update_spec creates new entries", () => {
	const state = new ProjectState("/tmp/project", "v2512");
	state.applyChanges([
		{ path: "/materials/water", value: { kind: "fluid", name: "Water", preset: "water" }, source: "default", rationale: "Coolant." },
		{ path: "/heatSources/0", value: { id: "chip", body: "chip", powerW: 100 }, source: "user", rationale: "Stated." },
	]);
	assert.equal((state.draft.materials as Record<string, { preset: string }>).water.preset, "water");
	assert.equal((state.draft.heatSources as Array<{ powerW: number }>)[0].powerW, 100);
});

check("file tools cannot leave their folders", () => {
	const state = new ProjectState("/tmp/project", "v2512");
	assert.equal(state.gate("inspect_geometry", { file: "cad/part.step" }), undefined);
	assert.ok(state.gate("inspect_geometry", { file: "../../etc/passwd" }));
	assert.ok(state.gate("inspect_geometry", { file: "/Users/me/secret.step" }));
});

check("parametric shapes accept only their own face names", () => {
	const spec = tutorial("01-tim-stack");
	spec.boundaries[1].where = { kind: "faceGroup", id: "lid" };
	const issue = validateSpec(spec).find((i) => i.path === "/boundaries/1/where");
	assert.match(issue?.message ?? "", /Faces: bottom, top, sides/);
});

check("unset faces are reported as insulated", () => {
	const spec = tutorial("01-tim-stack");
	spec.boundaries = spec.boundaries.filter((b: { id: string }) => b.id !== "insulated");
	assert.ok(validateSpec(spec).some((i) => i.level === "warning" && i.message.includes("sides")));
});

check("heat with no way out is rejected for steady runs", () => {
	const spec = tutorial("01-tim-stack");
	spec.boundaries[1].condition = { kind: "adiabatic" };
	assert.ok(validateSpec(spec).some((i) => i.message.includes("no way out")));
});

check("dictionary writer keeps keys verbatim and quotes nothing itself", () => {
	const text = dictionary("system", "fvSchemes", { divSchemes: { "div(phi,U)": "bounded Gauss upwind", '"(U|h)"': "x" }, list: [1, 2.5e-7, "a"] });
	assert.match(text, /^\s+div\(phi,U\)\s+bounded Gauss upwind;$/m);
	assert.match(text, /^\s+"\(U\|h\)"\s+x;$/m);
	assert.match(text, /^list\s+\(1 2\.5e-7 a\);$/m);
});

check("stack case: regions, contact layers on both sides, heat flux", () => {
	const { files, plan } = buildCase(tutorial("01-tim-stack"));
	assert.deepEqual(plan.interfaces, [["chip", "tim"], ["tim", "spreader"]]);
	assert.match(files["constant/regionProperties"], /regions\s+\(fluid \(\) solid \(chip tim spreader\)\);/);
	for (const [file, patch] of [["0.orig/chip/T", "chip_to_tim"], ["0.orig/tim/T", "tim_to_chip"]]) {
		const block = files[file].slice(files[file].indexOf(patch));
		// The superseded BaffleMixed condition converged to a wrong answer (11.7 K off) in testing.
		assert.match(block, /compressible::turbulentTemperatureRadCoupledMixed/);
		assert.match(block, /thicknessLayers\s+\(0\.000005\)/);
	}
	assert.match(files["0.orig/chip/T"], /externalWallHeatFluxTemperature[\s\S]*q\s+uniform 250000/);
	assert.match(files["0.orig/spreader/T"], /top\s*\{\s*type\s+fixedValue;\s*value\s+uniform 313\.15;/);
});

check("plate case: 2D, free-stream top, inflow velocity, bounded energy scheme", () => {
	const { files, plan } = buildCase(tutorial("02-heated-plate"));
	assert.equal(plan.patchTypes.frontAndBack, "empty");
	assert.equal(plan.patchTypes.channelTop, "symmetry");
	assert.match(files["0.orig/air/U"], /surfaceNormalFixedValue;\s*refValue\s+uniform -1;/);
	assert.match(files["system/air/fvSchemes"], /div\(phi,h\)\s+bounded Gauss limitedLinear 1;/);
	assert.match(files["constant/air/thermophysicalProperties"], /perfectGas/);
});

check("features the engine cannot simulate yet fail clearly", () => {
	// Transient runs are supported since phase 4 (checks/transient.ts); with warpage they are not.
	const transient = tutorial("01-tim-stack");
	transient.physics.time = { kind: "transient", endTimeS: 10, writeEveryS: 1 };
	assert.match(buildCase(transient).files["system/controlDict"], /application\s+chtMultiRegionFoam;/);
	const lid = tutorial("03-lid-warpage");
	lid.physics.time = { kind: "transient", endTimeS: 10, writeEveryS: 1 };
	assert.throws(() => buildCase(lid), UnsupportedError);
	const spec = tutorial("01-tim-stack");
	spec.materials.bnTim.conductivity = { kind: "orthotropic", inPlaneWPerMK: 10, throughPlaneWPerMK: 3, throughPlaneAxis: [0, 0, 1] };
	assert.match(buildCase(spec).files["constant/tim/thermophysicalProperties"], /constAnIso/); // supported since phase 2
});

check("box grid: bodies, interfaces and selector patches from a STEP grid", () => {
	// A 10 x 10 x 1 mm chip centred on a 30 x 30 x 2 mm plate; the grid planes run through every face.
	const mm = (v: number) => v / 1000;
	const grid = { x: [0, 10, 20, 30].map(mm), y: [0, 10, 20, 30].map(mm), z: [0, 2, 3].map(mm), owner: [] as number[] };
	for (let k = 0; k < 2; k++) for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) grid.owner.push(k === 0 ? 0 : i === 1 && j === 1 ? 1 : -1);
	const body = (id: string, index: number, maxZ: number): CadBody => ({
		id, indices: [index], role: "solid", material: "copper",
		cad: { cadName: id.toUpperCase(), volumeMm3: 1, minMm: [0, 0, 0], maxMm: [30, 30, maxZ], thinnestMm: 1, boxShaped: true },
	});
	const spec = load("cold-plate.spec.json");
	spec.geometry.bodies = [{ id: "plate", cadName: "PLATE", role: "solid", material: "copper" }, { id: "chip", cadName: "CHIP", role: "solid", material: "copper" }];
	spec.boundaries = [
		{ id: "heater", where: { kind: "bodyFace", body: "chip", side: "zMax" }, condition: { kind: "heatFlux", wPerM2: 1e4 } },
		{ id: "cold", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 30 } },
	];
	const plan = rectilinearPlan(spec, [body("plate", 0, 2), body("chip", 1, 3)], grid);
	assert.deepEqual(plan.interfaces, [["chip", "plate"]]);
	const byName = Object.fromEntries(plan.regions.map((r) => [r.name, r]));
	assert.deepEqual(byName.chip.patches.sort(), ["exterior", "heater"]);
	assert.deepEqual(byName.plate.patches.sort(), ["cold", "exterior"]);
	assert.equal(plan.patchTypes.heater, "wall");
	// The plate's top face around the chip is outer surface, not part of "cold".
	assert.match(plan.blockMeshDict!, /exterior\s*\{\s*type\s+wall;/);
	assert.equal(plan.cells, byName.plate.cells + byName.chip.cells);
});

check("gmshToFoam patches get their wall and symmetry types", () => {
	const boundary = "2\n(\n    hot\n    {\n        type            patch;\n        physicalType    patch;\n        nFaces          4;\n    }\n    side\n    {\n        type            patch;\n    }\n)\n";
	const out = setPatchTypes(boundary, { hot: "wall", side: "symmetry" });
	assert.match(out, /hot\s*\{\s*type\s+wall;\s*physicalType\s+wall;/);
	assert.match(out, /side\s*\{\s*type\s+symmetry;/);
});

check("tool schemas avoid tuple items, which DeepSeek rejects for the whole tool list", () => {
	const tools = createThermalTools({ engine: {} as never, ui: {} as never, state: new ProjectState("/tmp/p", "v2512") });
	const tupleAt: string[] = [];
	const walk = (node: unknown, path: string) => {
		if (!node || typeof node !== "object") return;
		const n = node as Record<string, unknown>;
		if (Array.isArray(n.items) || n.prefixItems) tupleAt.push(path);
		for (const [k, v] of Object.entries(n)) walk(v, `${path}/${k}`);
	};
	for (const t of tools) walk(JSON.parse(JSON.stringify(t.parameters)), t.name);
	assert.deepEqual(tupleAt, []);
});

check("provider-safe tool schemas: tuples become length-bounded arrays that accept and reject the same arguments", () => {
	const original = Type.Object({
		boundsMm: Type.Object({ min: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]), max: Type.Tuple([Type.Number(), Type.Number(), Type.Number()]) }),
		pair: Type.Tuple([Type.Integer({ minimum: 0 }), Type.Integer({ minimum: 0 })]),
		mixed: Type.Optional(Type.Tuple([Type.String(), Type.Number()])),
	});
	const safe = providerSafeSchema(original);
	const json = JSON.stringify(safe);
	assert.ok(!/"items":\[/.test(json) && !/prefixItems/.test(json), json);
	const ok = (schema: unknown, args: unknown) => {
		try {
			validateToolArguments({ name: "t", description: "", parameters: schema } as never, { type: "toolCall", id: "1", name: "t", arguments: args } as never);
			return true;
		} catch {
			return false;
		}
	};
	const cases: unknown[] = [
		{ boundsMm: { min: [0, 0, 0], max: [1, 2, 3] }, pair: [0, 4] },
		{ boundsMm: { min: [0, 0], max: [1, 2, 3] }, pair: [0, 4] },
		{ boundsMm: { min: [0, 0, 0, 0], max: [1, 2, 3] }, pair: [0, 4] },
		{ boundsMm: { min: [0, 0, "x"], max: [1, 2, 3] }, pair: [0, 4] },
		{ boundsMm: { min: [0, 0, 0], max: [1, 2, 3] }, pair: [0, -1] },
		{ boundsMm: { min: [0, 0, 0], max: [1, 2, 3] }, pair: [0, 4], mixed: ["a", 1] },
	];
	for (const c of cases) assert.equal(ok(safe, c), ok(original, c), JSON.stringify(c));
	assert.deepEqual(cases.map((c) => ok(safe, c)), [true, false, false, false, false, true]);
	// Mixed-type tuples are bounded but positionally looser: ["a", 1] and [1, "a"] both pass.
	assert.equal(ok(safe, { ...(cases[0] as object), mixed: [1, "a"] }), true);
});

check("React effects never return a value (a Promise there blanked the window on macOS)", () => {
	const dir = join(import.meta.dirname, "..", "src", "app", "renderer");
	const bad: string[] = [];
	for (const f of readdirSync(dir).filter((x) => x.endsWith(".tsx"))) {
		readFileSync(join(dir, f), "utf8").split("\n").forEach((line, i) => {
			// Allowed: useEffect(() => { ... }) and useEffect(function ...). Not: useEffect(fn) or useEffect(() => expr).
			if (/useEffect\(\s*(\(\)\s*=>\s*[^{\s]|[A-Za-z_$][\w$]*\s*[,)])/.test(line)) bad.push(`${f}:${i + 1}`);
		});
	}
	assert.deepEqual(bad, []);
});

check("case paths with spaces or quotes are refused before OpenFOAM sees them", () => {
	for (const p of ["/Users/a/Claude Code/projects", "/x/it's", '/x/say"hi"', "/x/tab\there"]) assert.ok(openfoamPathProblem(p), p);
	for (const p of ["/Users/a/ThermalSim/projects", "/x/ünïcode", "/x/semi;colon"]) assert.equal(openfoamPathProblem(p), undefined, p);
});

check("'*' patterns map many CAD bodies to one region, first match wins", () => {
	assert.ok(cadNameMatches("pin*", "pin12") && !cadNameMatches("pin*", "base") && cadNameMatches("*", "anything") && cadNameMatches("a.b", "a.b") && !cadNameMatches("a.b", "axb"));
	const body = (index: number, cadName: string, z0: number, z1: number) => ({ index, cadName, volumeMm3: 1, minMm: [0, 0, z0] as [number, number, number], maxMm: [1, 1, z1] as [number, number, number], thinnestMm: 1, boxShaped: false });
	const inspected = { lengthUnit: "mm" as const, bodies: [body(0, "body1", 0, 4), body(1, "body2", 4, 10), body(2, "body3", 4, 10)], overlaps: [] };
	const g = { kind: "cad" as const, file: "x.step", format: "step" as const, units: "mm" as const, unitsConfirmedByUser: true, bodies: [
		{ id: "base", cadName: "body1", role: "solid" as const, material: "al" },
		{ id: "pins", cadName: "*", role: "solid" as const, material: "al" },
	] };
	const mapped = mapBodies(g, inspected);
	assert.deepEqual(mapped.map((b) => [b.id, b.indices]), [["base", [0]], ["pins", [1, 2]]]);
	assert.deepEqual(mapped[1].cad.minMm, [0, 0, 4]);
	assert.throws(() => mapBodies({ ...g, bodies: [g.bodies[0]] }, inspected), /does not mention: body2, body3/);
});

check("cover plate: ports need conditions; review waits for the user's mesh choice", () => {
	const spec = load("cold-plate.spec.json");
	assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
	spec.boundaries[1].where = { kind: "domainFace", face: "zMin" };
	const msgs = validateSpec(spec).map((i) => i.message).join(" | ");
	assert.match(msgs, /Port 'outletPort' has no condition/);
	assert.match(msgs, /zMin face is the base's top surface/);

	const state = new ProjectState("/tmp/project", "v2512");
	state.draft = load("cold-plate.spec.json");
	assert.match(state.gate("review_spec", {}) ?? "", /choose_mesh/);
	state.markMeshChosen();
	assert.equal(state.gate("review_spec", {}), undefined);
	// Moving a port keeps the choice; a different cell size needs a new one.
	state.applyChanges([{ path: "/fluidDomain/ports/0/xMm", value: -25, source: "user", rationale: "Port moved." }]);
	assert.equal(state.gate("review_spec", {}), undefined);
	state.applyChanges([{ path: "/mesh/cellSizeMm", value: 0.2, source: "user", rationale: "Finer." }]);
	assert.match(state.gate("review_spec", {}) ?? "", /choose_mesh/);
});

check("coolant presets: glycol mixtures are denser, more viscous and hold less heat than water", () => {
	const water = fluidProps({ kind: "fluid", name: "w", preset: "water" });
	const eg50 = fluidProps({ kind: "fluid", name: "eg", preset: "ethyleneGlycol50" });
	const pg50 = fluidProps({ kind: "fluid", name: "pg", preset: "propyleneGlycol50" });
	for (const g of [eg50, pg50]) assert.ok(g.rho > water.rho && g.mu > 3 * water.mu && g.cp < water.cp && g.k < water.k);
	const spec = load("cold-plate.spec.json");
	spec.boundaries[0].condition.temperatureC = 60;
	spec.materials.water.preset = "ethyleneGlycol50";
	assert.ok(validateSpec(spec).some((i) => i.level === "warning" && /at 25 °C, but the inlet is at 60 °C/.test(i.message)));
});

check("estimates: extruded cells scale with 1/h², quads about halve them, time follows cores", () => {
	const model = { counts: [{ size: 1e-3, fluidTriangles: 1000, pinTriangles: 200 }, { size: 1e-3, fluidTriangles: 520, pinTriangles: 100, quads: true }], baseVolume: 1e-6, baseThickness: 4e-3 };
	const a = extrudedEstimate(model, 1e-3, 10);
	const b = extrudedEstimate(model, 0.5e-3, 10);
	assert.equal(a.coolant, 10_000);
	assert.equal(b.coolant, 40_000);
	// Quads scale by their measured ratio to triangles at the same size: 620/1200 of the faces.
	assert.equal(extrudedEstimate(model, 1e-3, 10, true).coolant, 5170);
	assert.equal(extrudedEstimate(model, 0.5e-3, 10, true).coolant, 20_670);
	const timing = { fluid: 1e-6, solid: 1e-7, speedup: [1, 1.8, 2.6, 3.4], source: "test" };
	const serial = runtimeMinutes({ fluid: 1e6, solid: 1e6 }, timing, 1);
	const four = runtimeMinutes({ fluid: 1e6, solid: 1e6 }, timing, 4);
	assert.ok(Math.abs(serial[0] / four[0] - 3.4) < 0.1);
	assert.equal(recommendedCores(50_000, 8), 1);
	assert.equal(recommendedCores(5e6, 8), 8);
	assert.ok(memoryGB(5e6, 8) > 10 && memoryGB(5e6, 8) < 12);
});

check("flow regime 'auto' is decided from the Reynolds number and selects k-ω SST when turbulent", () => {
	const spec = load("cold-plate.spec.json");
	const layer = { floorZ: 0.004, coverZ: 0.01, height: 0.006, pins: 1000, pinArea: 4e-3, cavityArea: 1.05e-2, minGap: 1e-3, fluidVolume: 4e-5, baseVolume: 7e-5,
		outline: { min: [0, 0] as [number, number], max: [0.17, 0.067] as [number, number] }, pinFootprint: { min: [0, 0] as [number, number], max: [0, 0] as [number, number] },
		pinRegions: ["coldPlate"], baseRegions: ["coldPlate"], prismatic: true, problems: [], notes: [], counts: [] };
	spec.boundaries[0].condition.flow.litersPerMin = 0.3;
	const slow = flowRegime(spec, layer);
	assert.equal(slow.regime, "laminar");
	assert.equal(slow.turbulenceModel, false);
	assert.match(slow.notes.join(" "), /Laminar flow: Re ≈ \d+ in port/);
	// 1 L/min through Ø6 mm: a turbulent jet (Re ≈ 4000) although the pin gaps stay laminar.
	spec.boundaries[0].condition.flow.litersPerMin = 1;
	const jet = flowRegime(spec, layer);
	assert.equal(jet.turbulenceModel, true);
	assert.ok(jet.inlet && Math.abs(jet.inlet.lengthScale - 0.07 * 0.006) < 1e-9);
	assert.match(jet.notes.join(" "), /k-ω SST/);
	spec.physics.flowRegime = "laminar";
	const forced = flowRegime(spec, layer);
	assert.equal(forced.turbulenceModel, false);
	assert.match(forced.notes.join(" "), /point to turbulence/);
	spec.physics.flowRegime = "auto";
	spec.boundaries[0].condition.flow.litersPerMin = 30;
	assert.equal(flowRegime(spec, layer).regime, "turbulent");
	assert.equal(flowRegime(spec, layer).refusal, undefined);
});

check("turbulent cases get k-ω SST, wall functions on walls and interfaces, inlet turbulence and y+", () => {
	const spec = tutorial("02-heated-plate");
	spec.physics.flowRegime = "turbulent";
	const { files, monitors } = buildCase(spec, undefined, { turbulence: { inlet: { velocity: 30, lengthScale: 0.028 } } });
	assert.match(files["constant/air/turbulenceProperties"], /simulationType\s+RAS;[\s\S]*RASModel\s+kOmegaSST;/);
	assert.match(files["0.orig/air/k"], /inlet\s*\{\s*type\s+turbulentIntensityKineticEnergyInlet;\s*intensity\s+0.05;/);
	assert.match(files["0.orig/air/omega"], /turbulentMixingLengthFrequencyInlet;\s*mixingLength\s+0.028;/);
	assert.match(files["0.orig/air/nut"], /air_to_plate\s*\{\s*type\s+nutUSpaldingWallFunction;/);
	assert.match(files["0.orig/air/alphat"], /air_to_plate\s*\{\s*type\s+compressible::alphatJayatillekeWallFunction;\s*Prt\s+0.85;/);
	assert.match(files["0.orig/air/k"], /frontAndBack\s*\{\s*type\s+empty;/);
	assert.match(files["system/air/fvSchemes"], /wallDist\s*\{\s*method\s+meshWave;/);
	assert.match(files["system/air/fvSolution"], /"\(U\|h\|k\|omega\)"/);
	assert.equal(monitors.yPlus?.[0]?.region, "air");
	// k = 1.5 (I U)² = 1.5 (0.05 · 30)² = 3.375 m²/s²
	assert.match(files["0.orig/air/k"], /internalField\s+uniform 3.375;/);
	assert.match(buildCase(tutorial("02-heated-plate")).files["constant/air/turbulenceProperties"], /simulationType\s+laminar;/);
});

function lidSpec() {
	const lib = (id: string) => structuredClone(LIBRARY.find((e) => e.id === id)!.material);
	const air = { kind: "convective" as const, hWPerM2K: 10, ambientTemperatureC: 25 };
	return {
		schemaVersion: "0.1" as const, title: "lid", scale: "device" as const, runtime: { distribution: "esi" as const, version: "v2512" },
		geometry: { kind: "lidStack" as const, die: { id: "die", material: "si", xMm: 10, yMm: 10, thicknessMm: 0.5 }, tim: { id: "tim", material: "grease", gapMm: 0.05 },
			lid: { id: "lid", material: "cu", xMm: 30, yMm: 30, thicknessMm: 2, insert: { id: "insert", material: "cud", xMm: 10, yMm: 10 } } },
		materials: { si: lib("silicon"), grease: lib("thermalGrease"), cu: lib("copper"), cud: lib("cuDiamond") } as Record<string, ReturnType<typeof lib>>,
		heatSources: [{ id: "chip", body: "die", powerW: 1 }],
		boundaries: ["dieBottom", "dieSides", "timSides", "lidTop", "lidSides", "lidBottom"].map((id) => ({ id: `air_${id}`, where: { kind: "faceGroup" as const, id }, condition: air })),
		interfaces: [],
		physics: { time: { kind: "steady" as const }, flowRegime: "auto" as const, gravity: { kind: "off" as const }, radiation: "none" as const, initialTemperatureC: 25 },
		mesh: { mesher: "auto" as const, resolution: "coarse" as const, maxCells: 1e6, boundaryLayers: false },
		mechanics: { referenceTemperatureC: 25, support: { kind: "free" as const } },
		outputs: { metrics: ["maxTemperature" as const], probes: [] },
		assumptions: [],
	};
}

// Reference runs for the hand estimate (OpenFOAM/CalculiX on the dev VM, 2026-10-22 to 10-28).
const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
const estimated = (e: QuickResult, key: string) => {
	assert.ok(e.applicable, e.applicable ? "" : e.reason);
	const v = (e as QuickEstimate).values.find((x) => x.key === key);
	assert.ok(v, `no ${key}`);
	return v;
};
const within = (e: QuickResult, key: string, run: number, label: string) => {
	const v = estimated(e, key);
	assert.ok(run >= v.low && run <= v.high, `${label}: run ${run}, estimate ${v.value} (${v.low}–${v.high})`);
	return v.value;
};

function synthColdPlate(wPerM2: number, litersPerMin: number) {
	return {
		...lidSpec(),
		title: "synthetic cold plate",
		geometry: { kind: "cad" as const, file: "cad/pinfin-coldplate.step", format: "step" as const, units: "mm" as const, unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", role: "solid" as const, material: "al" }] },
		fluidDomain: { kind: "coverPlate" as const, material: "coolant", outline: { kind: "auto" as const, marginMm: 3 }, ports: [{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 }, { id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 }] },
		materials: { al: { kind: "solid", name: "Al 6063", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "al6063" } }, coolant: { kind: "fluid", name: "Water", preset: "water" } },
		heatSources: [],
		boundaries: [
			{ id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2 } },
			{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin } } },
			{ id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } },
		],
		mechanics: undefined,
	} as never;
}

check("hand estimate: correlations at their textbook limits", () => {
	// No spreading when source and plate are the same size: only the plate's 1D resistance remains.
	const same = spreading(1e-4, 1e-4, 2e-3, 400, 1e3);
	assert.ok(same.mean < 1e-12 && Math.abs(same.oneD - 2e-3 / (400 * 1e-4)) < 1e-12, JSON.stringify(same));
	// A small source on a well-cooled plate spreads less well than on a poorly cooled one.
	assert.ok(spreading(1e-6, 1e-4, 1e-3, 200, 1e5).centre > spreading(1e-6, 1e-4, 1e-3, 200, 10).mean);
	// Tube banks: more rows and faster flow transfer more heat; denser banks cost more pressure per row.
	assert.ok(bankNusselt(2, 2, 0.6, 1000, 0.7, 10, true) > bankNusselt(2, 2, 0.6, 100, 0.7, 10, true));
	assert.ok(bankNusselt(2, 2, 0.6, 1000, 0.7, 10, true) > bankNusselt(2, 2, 0.6, 1000, 0.7, 2, true));
	assert.ok(bankFriction(1.5, 1.5, 1e4, true) > bankFriction(3, 3, 1e4, true));
	// Laminar banks: ξ·Re levels off to the laminar constant.
	assert.ok(Math.abs((bankFriction(2, 2, 0.01, true) * 0.01) / (bankFriction(2, 2, 0.001, true) * 0.001) - 1) < 0.01);
});

check("hand estimate: layer stack exact, parametric shapes and lid stacks against their runs", () => {
	const t1 = quickEstimate(tutorial("01-tim-stack"));
	within(t1, "heatedAvgC", 56.538, "tutorial 1 heated face (exact 1D)");
	assert.ok(Math.abs(estimated(t1, "heatedAvgC").value - 56.538) < 0.01);
	within(quickEstimate(tutorial("02-heated-plate")), "heatedAvgC", 41.132, "tutorial 2 plate bottom");
	// Lid stack, h = 10 on every face (CalculiX): Tj 73.707 °C, R_jc 0.0727 K/W.
	const h10 = quickEstimate(lidSpec() as never);
	within(h10, "junctionC", 73.707, "lid stack h = 10");
	within(h10, "rJcKW", 0.0727, "lid stack R_jc");
	within(h10, "rTimKmm2W", 5.003, "lid stack TIM");
	// The same stack in a closed box of air at 25 °C (OpenFOAM, medium): Tj 89.0 °C, h_eff 7.60; black cover with radiation (coarse): 62.1 °C.
	const box = { ...lidSpec(), fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 30, xMax: 30, yMin: 30, yMax: 30, zMin: 25, zMax: 50 } }, boundaries: (["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const).map((face) => ({ id: `wall_${face}`, where: { kind: "domainFace", face }, condition: { kind: "fixedTemperature", temperatureC: 25 } })), physics: { ...lidSpec().physics, gravity: { kind: "on", directionDown: [0, 0, -1] } } } as never as ReturnType<typeof lidSpec>;
	box.materials.air = { kind: "fluid", name: "Air", preset: "air" } as never;
	within(quickEstimate(box as never), "junctionC", 89.018, "still air");
	within(quickEstimate(box as never), "hEffWm2K", 7.603, "still air h_eff");
	const black = structuredClone(box);
	black.physics.radiation = "fvDOM" as never;
	for (const id of ["cu", "cud"]) (black.materials[id] as { emissivity?: number }).emissivity = 0.9;
	within(quickEstimate(black as never), "junctionC", 62.11, "still air + radiation");
	// Without a network it says why.
	const cad = quickEstimate({ ...lidSpec(), geometry: { kind: "cad", file: "x.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [] } } as never);
	assert.ok(!cad.applicable && /pin-fin cold plates/.test(cad.reason));
	// k(T): each layer rises until ∫k dT = q·t from its cold face, in °C (contacts and the copper below it first).
	const t = tutorial("01-tim-stack");
	const tim = t.materials[t.geometry.layers[1].material];
	tim.conductivity = { kind: "isotropicTable", wPerMK: [{ temperatureC: 0, value: 2 }, { temperatureC: 200, value: 6 }] };
	const q = 250000;
	const timCold = 40 + 2 * q * 5e-6 + (q * 2e-3) / t.materials[t.geometry.layers[2].material].conductivity.wPerMK;
	const withTable = quickEstimate(t);
	estimated(withTable, "heatedAvgC");
	const timRise = (withTable as QuickEstimate).network.find((n) => n.name.startsWith("tim"))!.deltaK!;
	assert.ok(Math.abs(timRise - conductionRise(tim.conductivity, 0.2e-3, q, timCold)) < 1e-9, `TIM rise ${timRise}`);
});

check("hand estimate: synthetic pin-fin cold plate against its three runs; the run check passes or notes", () => {
	const layer = fixture("synthetic-pinfin-layer.json") as LayerResult;
	const slow = quickEstimate(synthColdPlate(2e4, 0.1), { layer });
	within(slow, "heatedAvgC", 33.554, "0.1 L/min, 2 W/cm², average");
	within(slow, "heatedMaxC", 35.972, "0.1 L/min, 2 W/cm², maximum");
	within(slow, "pressureDropPa", 256.4, "0.1 L/min Δp");
	assert.ok(Math.abs(estimated(slow, "coolantRiseK").value / 2.746 - 1) < 0.01, "coolant rise = Q/(ṁ·cp)");
	const hot = quickEstimate(synthColdPlate(2e5, 0.1), { layer });
	within(hot, "heatedAvgC", 104.15, "0.1 L/min, 20 W/cm², average");
	within(hot, "heatedMaxC", 129.45, "0.1 L/min, 20 W/cm², maximum");
	const jet = quickEstimate(synthColdPlate(2e5, 1), { layer });
	within(jet, "heatedAvgC", 58.823, "1 L/min jet, average");
	within(jet, "pressureDropPa", 24540, "1 L/min jet Δp");
	assert.match(quickText(jet), /turbulent/);
	// The jet's run has a hotter far corner than the network: the check notes it and names the jet.
	const runOf = (avg: number, max: number, dp: number) => [
		{ metric: "heatedSurfaceTemperature", value: max, unit: "°C", where: "maximum on 'heater'" },
		{ metric: "heatedSurfaceTemperature", value: avg, unit: "°C", where: "average on 'heater'" },
		{ metric: "pressureDrop", value: dp, unit: "Pa" },
	];
	assert.equal(handCheck(slow, runOf(33.554, 35.972, 256.4))?.status, "pass");
	const noted = handCheck(jet, runOf(58.823, 78.682, 24540))!;
	assert.equal(noted.status, "warning");
	assert.match(noted.detail, /maximum.*jet/s);
	assert.equal(handCheck({ applicable: false, reason: "x" }, runOf(1, 1, 1)), undefined);
});

check("material tables: units, separators and decimal commas are read; mistakes are named", () => {
	const t = parseMaterialTable("T (K)\tk (W/mK)\tE (MPa)\tnu\tCTE (1/K)\n373.15\t5,6\t1200\t0.4\t7.0e-5\n298.15\t5,2\t2000\t0.4\t6.5e-5");
	assert.deepEqual(t.errors, []);
	assert.deepEqual(t.conductivity, [{ temperatureC: 25, value: 5.2 }, { temperatureC: 100, value: 5.6 }], "kelvin → °C, sorted, decimal comma");
	assert.deepEqual(t.mechanical?.map((r) => [r.youngsModulusGPa, r.ctePpmPerK, r.poissonRatio]), [[2, 65, 0.4], [1.2, 70, 0.4]], "MPa → GPa, 1/K → ppm/K");
	const semi = parseMaterialTable("Temperature [°C];Thermal conductivity [W/mK];cp [J/gK]\n25;10,5;0,9\n100;11;0,95");
	assert.equal(semi.conductivity?.[0].value, 10.5);
	assert.equal(semi.specificHeatJPerKgK, 900, "cp in J/(g·K) converted, the value nearest 25 °C");
	assert.match(parseMaterialTable("k (W/mK)\n5").errors.join(" "), /header row and at least one row|temperature column/);
	assert.match(parseMaterialTable("T (°C), E (GPa)\n25, 2\n100, 1").errors.join(" "), /E and CTE/);
	assert.match(parseMaterialTable("T, k\n25, abc\n50, 3").errors.join(" "), /"abc" is not a number/);
	// From fields: a table's k(T) wins over a single value; its row nearest 25 °C fills E, ν, CTE.
	const m = materialFromInputs({ name: "Gap filler", conductivityWPerMK: 3, densityKgPerM3: 3000, specificHeatJPerKgK: 900, table: "T (°C), k (W/mK), E (GPa), nu, CTE (ppm/K)\n25, 5.2, 2, 0.4, 65\n125, 5.6, 1.2, 0.4, 70", method: "LFA" });
	assert.equal(m.material?.conductivity.kind, "isotropicTable");
	assert.deepEqual([m.material?.mechanical?.youngsModulusGPa, m.material?.mechanical?.poissonRatio, m.material?.mechanical?.temperatureTable?.length], [2, 0.4, 2]);
	assert.match(materialFromInputs({ name: "x", densityKgPerM3: 1, table: "T (°C), E (GPa), CTE (ppm/K)\n25, 2, 65\n125, 1.2, 70", method: "x" }).errors.join(" "), /ν|specific heat/);
});

check("material values: unit slips are errors or warnings, plausible values pass", () => {
	const base = { kind: "solid" as const, name: "TIM", densityKgPerM3: 2500, specificHeatJPerKgK: 1000, conductivity: { kind: "isotropic" as const, wPerMK: 5 }, source: { kind: "measured" as const, method: "LFA" } };
	assert.deepEqual(materialIssues(base), []);
	const level = (m: object, field: RegExp) => materialIssues(m as never).find((i) => field.test(i.field))?.level;
	assert.equal(level({ ...base, specificHeatJPerKgK: 0.9 }, /specificHeat/), "error", "cp in J/(g·K)");
	assert.equal(level({ ...base, densityKgPerM3: 2.5 }, /density/), "error", "density in g/cm³");
	assert.equal(level({ ...base, densityKgPerM3: 200 }, /specificHeat/), "warning", "ρ·cp far outside solids");
	assert.equal(level({ ...base, mechanical: { youngsModulusGPa: 2000, poissonRatio: 0.3, ctePpmPerK: 20 } }, /youngs/), "error", "E in MPa");
	assert.equal(level({ ...base, mechanical: { youngsModulusGPa: 2, poissonRatio: 0.3, ctePpmPerK: 1.7e-5 } }, /cte/i), "error", "CTE in 1/K");
	assert.equal(level({ ...base, conductivity: { kind: "isotropicTable", wPerMK: [{ temperatureC: 100, value: 5 }, { temperatureC: 25, value: 4 }] } }, /conductivity/), "error", "temperatures not increasing");
	assert.equal(level({ ...base, conductivity: { kind: "isotropicTable", wPerMK: [{ temperatureC: 298, value: 5 }, { temperatureC: 373, value: 4 }] } }, /conductivity/), "warning", "a table that looks like kelvin");
	assert.equal(level({ ...base, conductivity: { kind: "isotropic", wPerMK: 9000 } }, /conductivity/), "error");
});

check("user material library: save with provenance, warnings once, user entries first, ids kept apart", () => {
	const dir = mkdtempSync(join(tmpdir(), "materials-"));
	try {
		const lib = new UserLibrary(join(dir, "materials.json"));
		const tim = { kind: "solid" as const, name: "BN grease batch 7", densityKgPerM3: 2600, specificHeatJPerKgK: 950, conductivity: { kind: "isotropic" as const, wPerMK: 7.5 }, source: { kind: "measured" as const, method: "" } };
		const entry = { id: "bnGreaseBatch7", names: ["bn grease", "batch 7"], material: tim, provenance: { method: "laser flash + DSC", sample: "B7-2", measuredOn: "2026-09-14", temperatureRangeC: [25, 125] as [number, number] } };
		const saved = lib.save(entry);
		assert.ok(saved.saved, JSON.stringify(saved.issues));
		assert.deepEqual(saved.entry?.material.source, { kind: "measured", method: "laser flash + DSC", note: "your library 'bnGreaseBatch7', sample B7-2, measured 2026-09-14, 25–125 °C" });
		// A warning blocks until accepted; an error always.
		const odd = { ...entry, id: "lightFoam", material: { ...tim, name: "Foam", densityKgPerM3: 100 } };
		assert.equal(lib.save(odd).saved, false);
		assert.equal(lib.save(odd, true).saved, true);
		assert.equal(lib.save({ ...entry, id: "copper" }, true).saved, false, "a built-in id");
		assert.equal(lib.save({ ...entry, id: "x2", provenance: { method: " " } }, true).saved, false, "no source");
		const hits = lib.search("grease");
		assert.equal(hits[0].origin, "user");
		assert.equal(hits[0].id, "bnGreaseBatch7");
		assert.ok(hits.some((h) => h.origin === "builtin" && h.id === "thermalGrease"), "typical values follow");
		assert.equal(lib.search("batch 7")[0]?.id, "bnGreaseBatch7", "found by another name");
		assert.equal(lib.resolve("thermalGrease")?.origin, "builtin");
		// Reopened from disk; replacing keeps the creation date.
		const again = new UserLibrary(join(dir, "materials.json"));
		const first = again.get("bnGreaseBatch7")!;
		again.save({ ...entry, material: { ...tim, conductivity: { kind: "isotropic", wPerMK: 8 } } });
		assert.equal(again.get("bnGreaseBatch7")!.createdAt, first.createdAt);
		assert.equal(((again.get("bnGreaseBatch7")!.material as { conductivity: { wPerMK: number } }).conductivity).wPerMK, 8);
		assert.ok(again.remove("lightFoam") && !again.get("lightFoam"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("material comparison: baseline first, candidates in the slot, emissivity kept, sensitivity exact in 1D", () => {
	const spec = tutorial("01-tim-stack");
	const grease = { id: "thermalGrease", origin: "builtin" as const, material: LIBRARY.find((e) => e.id === "thermalGrease")!.material, note: "" };
	const cmp = materialVariants(spec, "bnTim", [grease]);
	assert.deepEqual(cmp.variants.map((v) => v.label), ["baseline: BN-filled TIM", "Thermal grease"]);
	assert.deepEqual(cmp.variants[0].changes, []);
	assert.equal(cmp.variants[1].changes[0].path, "/materials/bnTim");
	assert.equal((cmp.variants[1].changes[0].value as { emissivity?: number }).emissivity, grease.material.emissivity, "no emissivity in the baseline: the candidate's own stays");
	const black = { ...lidSpec(), physics: { ...lidSpec().physics, radiation: "fvDOM" as const } } as never as ReturnType<typeof lidSpec>;
	(black.materials.cu as { emissivity?: number }).emissivity = 0.9;
	const alsic = { id: "alSiC", origin: "builtin" as const, material: LIBRARY.find((e) => e.id === "alSiC")!.material, note: "" };
	const lid = materialVariants(black as never, "cu", [alsic]);
	assert.equal((lid.variants[1].changes[0].value as { emissivity: number }).emissivity, 0.9, "the finish stays");
	assert.match(lid.notes.join(" "), /keeps the baseline's emissivity/);
	assert.throws(() => materialVariants(spec, "nope", [grease]), /no material 'nope'/);
	const noMech = { ...grease, material: { ...grease.material, mechanical: undefined } };
	assert.throws(() => materialVariants(lidSpec() as never, "grease", [noMech]), /mechanical properties/);
	// 1D stack: doubling the TIM's k halves its rise, halving it doubles it.
	const e = quickEstimate(spec) as QuickEstimate;
	const timRise = e.network.find((n) => n.name.startsWith("tim"))!.deltaK!;
	const s = e.sensitivity!.find((x) => x.material === "bnTim")!;
	assert.ok(Math.abs(s.doubled + timRise / 2) < 1e-9 && Math.abs(s.halved - timRise) < 1e-9, JSON.stringify(s));
	assert.equal(e.sensitivity![0].material, "bnTim", "the TIM matters most");
});

check("compare_materials: hand-estimate ranking without a run; running needs the confirmed spec", async () => {
	const dir = mkdtempSync(join(tmpdir(), "compare-"));
	try {
		const materials = new UserLibrary(join(dir, "materials.json"));
		materials.save({ id: "myTim", names: [], material: { kind: "solid", name: "My TIM", densityKgPerM3: 2600, specificHeatJPerKgK: 950, conductivity: { kind: "isotropic", wPerMK: 12 }, source: { kind: "measured", method: "" } }, provenance: { method: "LFA" } });
		const state = new ProjectState("/tmp/project", "v2512");
		state.draft = tutorial("01-tim-stack");
		const engine = { quickEstimate: async (spec: never) => quickEstimate(spec) } as never;
		const tools = new Map(createThermalTools({ engine, ui: {} as never, state, materials }).map((t) => [t.name, t]));
		assert.match(state.gate("compare_materials", { run: true }) ?? "", /review_spec/);
		assert.equal(state.gate("compare_materials", { run: false }), undefined);
		const r = await tools.get("compare_materials")!.execute("1", { slot: "bnTim", candidates: ["myTim", "thermalGrease"], run: false } as never, undefined, undefined, undefined as never);
		const text = (r.content[0] as { text: string }).text;
		// k 12 beats the baseline's, grease (k 10) too: both lower, the user's first.
		const lines = text.split("\n").filter((l) => l.startsWith("- "));
		assert.match(lines[0], /^- baseline/);
		assert.match(lines[1], /^- My TIM: .* −\d/);
		assert.match(lines[2], /^- Thermal grease/);
		assert.match(text, /from the user's library/);
		const found = await tools.get("lookup_material")!.execute("2", { query: "tim" } as never, undefined, undefined, undefined as never);
		assert.match((found.content[0] as { text: string }).text, /^\[your library\] myTim/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("goals: limits judged with margins, unknown values left open, setups that cannot report them refused", () => {
	const goals = { objective: { quantity: "maxSurfaceC" as const, sense: "minimize" as const }, limits: [{ quantity: "pressureDropPa" as const, max: 200 }, { quantity: "spreadK" as const, max: 5 }] };
	const e = evaluateGoals(goals, { maxSurfaceC: 34.4, pressureDropPa: 190, spreadK: 6 });
	assert.deepEqual(e.limits.map((l) => [l.ok, l.margin]), [[true, 10], [false, -1]]);
	assert.equal(e.feasible, false);
	assert.equal(evaluateGoals(goals, { maxSurfaceC: 34, pressureDropPa: 190 }).feasible, undefined, "spread unknown");
	assert.equal(goalsText(goals), "minimise heated surface max (°C); pressure drop ≤ 200 Pa, surface spread ≤ 5 K");
	const stack = tutorial("01-tim-stack");
	stack.goals = { objective: { quantity: "maxTemperatureC", sense: "minimize" }, limits: [{ quantity: "pressureDropPa", max: 100 }, { quantity: "warpageUm" }] };
	const msgs = validateSpec(stack).filter((i) => i.level === "error").map((i) => i.message).join(" | ");
	assert.match(msgs, /pressure drop needs a coolant inlet/);
	assert.match(msgs, /warpage needs a mechanics block/);
	assert.match(msgs, /needs max or min/);
});

check("optimisation designs: full grid when small, else a seeded Latin hypercube; values snap to steps and lists", () => {
	const spec = synthColdPlate(2e4, 0.1) as never as SimulationSpecT;
	const vars = variablesFrom(spec, [
		{ name: "flow L/min", paths: ["/boundaries/1/condition/flow/litersPerMin"], min: 0.05, max: 0.3, step: 0.05 },
		{ name: "coolant", paths: ["/materials/coolant/preset"], values: ["water", "ethyleneGlycol30"] },
	], () => undefined);
	const grid = design(vars, 1000);
	assert.equal(grid.length, 6 * 2);
	assert.deepEqual([...new Set(grid.map((u) => changesAt(vars, u)[0].value))].sort(), [0.05, 0.1, 0.15, 0.2, 0.25, 0.3]);
	assert.deepEqual([...new Set(grid.map((u) => changesAt(vars, u)[1].value))].sort(), ["ethyleneGlycol30", "water"]);
	const lhs = latinHypercube(50, 3, rng(7));
	for (let k = 0; k < 3; k++) assert.deepEqual(lhs.map((u) => Math.floor(u[k] * 50)).sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i), "each stratum once");
	assert.deepEqual(latinHypercube(5, 2, rng(7)), latinHypercube(5, 2, rng(7)), "reproducible");
	assert.throws(() => variablesFrom(spec, [{ name: "x", paths: ["/mesh/cellSizeMm"], min: 0.2, max: 0.4 }], () => undefined), /cannot change/);
	assert.throws(() => variablesFrom(spec, [{ name: "x", paths: ["/nope"], min: 0, max: 1 }], () => undefined), /no \/nope/);
	// The calibrated model: a scale on the rise from the runs, exact at every run.
	const runs = [{ u: [0.2], value: { maxSurfaceC: 25 + 1.2 * 10 }, est: { maxSurfaceC: 35 }, ref: 25 }, { u: [0.8], value: { maxSurfaceC: 25 + 1.2 * 6 + 0.1 }, est: { maxSurfaceC: 31 }, ref: 25 }];
	const m = calibrated(runs, "maxSurfaceC");
	assert.ok(Math.abs(m.scale! - 1.2) < 0.01, `scale ${m.scale}`);
	assert.ok(Math.abs(m.predict({ u: [0.8], est: { maxSurfaceC: 31 }, ref: 25 })! - 32.3) < 1e-9, "exact at a run");
});

check("optimiser on the synthetic plate: finds the limit-bound optimum of a distorted truth in a few runs, through the adaptive study", async () => {
	const layer = fixture("synthetic-pinfin-layer.json") as LayerResult;
	const ctx = { layer };
	const spec = { ...(synthColdPlate(2e4, 0.1) as object), goals: { objective: { quantity: "maxSurfaceC", sense: "minimize" }, limits: [{ quantity: "pressureDropPa", max: 200 }] } } as never as SimulationSpecT;
	const vars = variablesFrom(spec, [
		{ name: "flow L/min", paths: ["/boundaries/1/condition/flow/litersPerMin"], min: 0.05, max: 0.3 },
		{ name: "port Ø mm", paths: ["/fluidDomain/ports/0/diameterMm", "/fluidDomain/ports/1/diameterMm"], min: 1.5, max: 2.8 },
		{ name: "inlet x mm", paths: ["/fluidDomain/ports/0/xMm"], min: 6.5, max: 12 },
	], () => undefined);
	// "The solver": the network 15 % hotter in its rise, Δp 10 % lower, and a port-position effect it cannot see.
	const truth = (s: SimulationSpecT) => {
		const v = estimatedValues(quickEstimate(s, { layer, sensitivity: false }));
		return { max: 25 + 1.15 * (v.maxSurfaceC! - 25) + (0.04 * (s.fluidDomain as { ports: Array<{ xMm: number }> }).ports[0].xMm - 0.36) ** 2 * 10, dp: 0.9 * v.pressureDropPa! };
	};
	let opt = Infinity;
	for (let a = 0; a <= 50; a++) for (let b = 0; b <= 13; b++) for (let c = 0; c <= 11; c++) {
		const t = truth(applyVariant(spec, { label: "g", changes: changesAt(vars, [a / 50, b / 13, c / 11]) }));
		if (t.dp <= 200) opt = Math.min(opt, t.max);
	}
	const setup = setUp(spec, spec.goals!, vars, ctx, 1000);
	assert.deepEqual(setup.unseen, ["inlet x mm"]);
	const dir = mkdtempSync(join(tmpdir(), "optimize-"));
	const cases = new Map<string, SimulationSpecT>();
	const engine = {
		generateCase: async (s: SimulationSpecT) => {
			const caseDir = join(dir, `case${cases.size}`);
			cases.set(caseDir, s);
			return { caseDir, files: [] };
		},
		mesh: async () => ({ cells: 1, regions: [], checkMeshPassed: true, problems: [] }),
		startRun: async (dir: string) => dir,
		waitForRun: async (id: string) => ({ runId: id, state: "converged", iteration: 100, residuals: {}, logTail: [] }),
		verify: async () => [{ name: "Converged", status: "pass", detail: "" }],
		metrics: async (id: string) => {
			const t = truth(cases.get(id)!);
			return [{ metric: "heatedSurfaceTemperature", value: t.max, unit: "°C", where: "maximum on 'heater'" }, { metric: "pressureDrop", value: t.dp, unit: "Pa" }];
		},
	};
	try {
		const runner = new StudyRunner(engine as never, dir);
		const info = { variables: [], budgetRuns: 7, screened: setup.screened.length, feasibleScreened: 0, status: "" } as never as Parameters<typeof planner>[2];
		const started = runner.startAdaptive("plate", spec, planner(spec.goals!, setup, info, { budgetRuns: 7, estimate: estimator(spec, setup, ctx) }), { goals: spec.goals, optimization: info });
		const done = await runner.wait(started.id);
		assert.equal(done.state, "finished");
		assert.match(done.variants[0].label, /^baseline/);
		assert.ok(done.variants.length <= 7 && done.variants.every((v) => v.reason), "within budget, every pick explained");
		const ok = done.variants.filter((v) => evaluateGoals(spec.goals!, v.summary as never).feasible);
		const best = Math.min(...ok.map((v) => v.summary!.maxSurfaceC!));
		assert.ok(best <= opt + 0.05, `best run ${best.toFixed(3)} °C vs the true optimum ${opt.toFixed(3)} °C`);
		assert.ok(info.ended, "says why it ended");
		assert.equal(runner.get(started.id).variants.length, done.variants.length, "saved");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("optimiser after a near miss (real runs): it goes on between the best run and the one just over the limit", async () => {
	// Four OpenFOAM runs on the synthetic plate (2026-10-29): the fourth landed at 200.4 Pa against a
	// 200 Pa limit. With candidates kept 0.02 away from every run the search stopped there, although
	// 0.152 L/min was later run at 34.27 °C and 189.6 Pa.
	const history = fixture("optimize-near-miss.json") as { goals: SimulationSpecT["goals"]; variants: Study["variants"] };
	const layer = fixture("synthetic-pinfin-layer.json") as LayerResult;
	const spec = { ...(synthColdPlate(2e4, 0.1) as object), goals: history.goals } as never as SimulationSpecT;
	const vars = variablesFrom(spec, [
		{ name: "flow L/min", paths: ["/boundaries/1/condition/flow/litersPerMin"], min: 0.05, max: 0.3 },
		{ name: "port Ø mm", paths: ["/fluidDomain/ports/0/diameterMm", "/fluidDomain/ports/1/diameterMm"], min: 1.5, max: 2.8, step: 0.05 },
	], () => undefined);
	const setup = setUp(spec, history.goals!, vars, { layer }, 1000);
	const info = { status: "" } as never as Parameters<typeof planner>[2];
	const next = await planner(history.goals!, setup, info, { budgetRuns: 6, estimate: estimator(spec, setup, { layer }) })({ id: "s", title: "t", createdAt: "", state: "running", variants: history.variants });
	assert.ok(next, `stopped: ${(info as { ended?: string }).ended}`);
	const q = next.point!["flow L/min"] as number;
	assert.ok(q > 0.1437 && q < 0.156, `the next flow ${q} lies between the best run and the near miss`);
	assert.ok(next.predicted!.pressureDropPa! < 200 && next.predicted!.maxSurfaceC! < 34.434, JSON.stringify(next.predicted));
});

check("optimize tool: needs goals and a confirmed spec", async () => {
	const state = new ProjectState("/tmp/project", "v2512");
	state.draft = tutorial("01-tim-stack");
	assert.match(state.gate("optimize", {}) ?? "", /review_spec/);
	state.markConfirmed();
	assert.equal(state.gate("optimize", {}), undefined);
	const tools = new Map(createThermalTools({ engine: {} as never, ui: {} as never, state, studies: {} as never }).map((t) => [t.name, t]));
	await assert.rejects(tools.get("optimize")!.execute("1", { title: "x", variables: [{ name: "k", paths: ["/materials/bnTim/conductivity/wPerMK"], min: 1, max: 10 }] } as never, undefined, undefined, undefined as never), /no goals/);
});

check("lid stack: valid, routed to CalculiX, bad mechanics and geometry caught", () => {
	const spec = lidSpec();
	assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
	assert.equal(solverFor(spec), "calculix");
	assert.equal(solverFor(tutorial("01-tim-stack")), "openfoam");
	const noMech = lidSpec();
	delete (noMech.materials.cu as { mechanical?: unknown }).mechanical;
	assert.ok(validateSpec(noMech).some((i) => /needs mechanical properties/.test(i.message)));
	const small = lidSpec();
	small.geometry.lid.xMm = 5;
	assert.ok(validateSpec(small).some((i) => /at least as large as the die/.test(i.message)));
	assert.ok(lookupMaterial("stainless")[0].material.mechanical!.youngsModulusGPa === 193);
});

check("lid stack mesh: bonded parts on one grid, ≥ 2 elements through every layer, a centre node, named outer faces", () => {
	const spec = lidSpec();
	const mesh = hexMeshFor(spec);
	assert.ok(mesh.layers.every((l) => l.n >= 2), JSON.stringify(mesh.layers));
	assert.deepEqual([...new Set(mesh.exterior.map((x) => x.group))].sort(), ["dieBottom", "dieSides", "lidBottom", "lidSides", "lidTop", "timSides"]);
	assert.ok(Math.abs(partVolumeMm3(mesh, "die") - 50) < 1e-9 && Math.abs(partVolumeMm3(mesh, "lid") - (900 - 100) * 2) < 1e-6);
	const i0 = mesh.x.findIndex((v) => Math.abs(v) < 1e-12);
	assert.ok(i0 > 0 && mesh.nodeAt(2 * i0, 2 * i0, 2 * (mesh.z.length - 1)) > 0, "centre node on the cover top");
	// The cover's underside outside the die: 30×30 − 10×10 mm².
	const under = mesh.exterior.filter((x) => x.group === "lidBottom").reduce((a, x) => a + x.areaMm2, 0);
	assert.ok(Math.abs(under - 800) < 1e-6, String(under));
	const deck = buildDeck(spec, mesh);
	assert.match(deck.inp, /\*COUPLED TEMPERATURE-DISPLACEMENT, STEADY STATE/);
	assert.match(deck.inp, /\*EXPANSION, ZERO=25\.0*\n/);
	assert.match(deck.inp, /EDIE,BF,20000000\.0*\n/); // 1 W in 50 mm³
	assert.equal((deck.inp.match(/,F\d,25\.0*,10\.0*\n/g) ?? []).length, mesh.exterior.length);
	assert.deepEqual(Object.keys(deck.interfaces), ["die/tim", "tim/insert", "insert/lid"]);
	assert.match(deck.inp, /\*BOUNDARY\n\d+,1,3\n\d+,2,3\n\d+,3,3/);
});

check("Timoshenko: equal layers give κ = 3·Δα·ΔT / (2h)", () => {
	const k = timoshenkoCurvature(0.001, 0.001, 100, 100, 0.3, 0.3, 2e-6, 17e-6, 100);
	assert.ok(Math.abs(k / ((3 * 15e-6 * 100) / (2 * 0.002)) - 1) < 1e-12, String(k));
});

function lidInAir() {
	const spec = lidSpec() as ReturnType<typeof lidSpec> & { fluidDomain?: unknown };
	spec.materials.air = { kind: "fluid", name: "Air", preset: "air" } as never;
	spec.fluidDomain = { kind: "enclosure", material: "air", paddingMm: { xMin: 30, xMax: 30, yMin: 30, yMax: 30, zMin: 25, zMax: 50 } };
	spec.boundaries = (["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const).map((face) => ({ id: `wall_${face}`, where: { kind: "domainFace", face }, condition: { kind: "fixedTemperature", temperatureC: 25 } })) as never;
	spec.physics = { ...spec.physics, gravity: { kind: "on", directionDown: [0, 0, -1] } } as never;
	return spec as Parameters<typeof validateSpec>[0] & ReturnType<typeof lidSpec>;
}

check("lid stack in air: coupled (OpenFOAM then CalculiX), enclosure faces take the conditions", () => {
	const spec = lidInAir();
	assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
	assert.equal(solverFor(spec as never), "coupled");
	const face = lidInAir();
	face.boundaries[0] = { id: "top", where: { kind: "faceGroup", id: "lidTop" }, condition: { kind: "convective", hWPerM2K: 10, ambientTemperatureC: 25 } } as never;
	assert.ok(validateSpec(face).some((i) => /enclosure's faces/.test(i.message)));
	const calc = lidInAir();
	(calc.mechanics as { temperatures?: string }).temperatures = "calculix";
	assert.ok(validateSpec(calc).some((i) => i.path === "/mechanics/temperatures"));
	const open = lidInAir();
	open.boundaries = [];
	assert.ok(validateSpec(open).some((i) => /walls held at ambient/.test(i.message)));
});

check("lid stack for OpenFOAM: parts and air on one block grid, implicit coupling with one Cp", () => {
	const plan = meshPlan(lidInAir() as never);
	assert.deepEqual(plan.regions.map((r) => r.name), ["air", "die", "tim", "lid", "insert"]);
	assert.deepEqual(plan.regions[0].patches.sort(), ["wall_xMax", "wall_xMin", "wall_yMax", "wall_yMin", "wall_zMax", "wall_zMin"]);
	assert.ok(plan.regions.slice(1).every((r) => r.patches.length === 0), "every face of every part touches the air or another part");
	const pairs = plan.interfaces.map((p) => p.join("|")).sort();
	assert.deepEqual(pairs, ["air|die", "air|insert", "air|lid", "air|tim", "die|tim", "insert|lid", "insert|tim"]);
	const alone = meshPlan(lidSpec() as never);
	assert.deepEqual([...new Set(alone.regions.flatMap((r) => r.patches))].sort(), ["dieBottom", "dieSides", "lidBottom", "lidSides", "lidTop", "timSides"]);
	const files = buildCase(lidInAir() as never).files;
	assert.match(files["0.orig/die/T"], /useImplicit\s+true;/);
	assert.doesNotMatch(files["0.orig/air/T"], /useImplicit/);
	assert.match(files["0.orig/lid/T"], /lid_to_insert\n\s+\{\n\s+type\s+\S+;\n\s+useImplicit\s+true;/);
	assert.match(files["0.orig/lid/T"], /lid_to_air\n\s+\{\n\s+type\s+\S+;\n\s+Tnbr/);
	const cp = fluidProps({ kind: "fluid", name: "Air", preset: "air" } as never).cp;
	for (const part of ["die", "tim", "lid", "insert"]) assert.match(files[`constant/${part}/thermophysicalProperties`], new RegExp(`Cp\\s+${cp};`));
	assert.match(files["constant/g"], /\(0 0 -9\.81\)/);
});

/** One part's region as foamToVTK writes it: box cells on its own grid, temperature T(x, y, z) in K. */
function boxRegion(lo: number[], hi: number[], n: number[], T: (x: number, y: number, z: number) => number, hole?: { lo: number[]; hi: number[] }): LegacyVtk {
	const ax = [0, 1, 2].map((k) => Array.from({ length: n[k] + 1 }, (_, i) => lo[k] + ((hi[k] - lo[k]) * i) / n[k]));
	const id = (i: number, j: number, k: number) => (k * (n[1] + 1) + j) * (n[0] + 1) + i;
	const points: number[] = [];
	const pT: number[] = [];
	for (const z of ax[2]) for (const y of ax[1]) for (const x of ax[0]) (points.push(x / 1000, y / 1000, z / 1000), pT.push(T(x, y, z) + 273.15));
	const cells: number[][] = [];
	const cT: number[] = [];
	for (let k = 0; k < n[2]; k++)
		for (let j = 0; j < n[1]; j++)
			for (let i = 0; i < n[0]; i++) {
				const c = [(ax[0][i] + ax[0][i + 1]) / 2, (ax[1][j] + ax[1][j + 1]) / 2, (ax[2][k] + ax[2][k + 1]) / 2];
				if (hole && c.every((v, q) => v > hole.lo[q] && v < hole.hi[q])) continue;
				cells.push([id(i, j, k), id(i + 1, j, k), id(i + 1, j + 1, k), id(i, j + 1, k), id(i, j, k + 1), id(i + 1, j, k + 1), id(i + 1, j + 1, k + 1), id(i, j + 1, k + 1)]);
				cT.push(T(c[0], c[1], c[2]) + 273.15);
			}
	return { points: Float64Array.from(points), polygons: [], cells, cellTypes: cells.map(() => 12), pointData: { T: Float64Array.from(pT) }, cellData: { T: Float64Array.from(cT) } };
}

check("temperature mapping: a linear field crosses from OpenFOAM's grid to CalculiX's nodes exactly", () => {
	const spec = lidInAir();
	const mesh = hexMeshFor(spec as never);
	const T = (x: number, y: number, z: number) => 60 + 0.3 * x - 0.2 * y + 4 * z;
	const regions = new Map<string, LegacyVtk>([
		["die", boxRegion([-5, -5, 0], [5, 5, 0.5], [7, 7, 3], T)],
		["tim", boxRegion([-5, -5, 0.5], [5, 5, 0.55], [7, 7, 2], T)],
		["lid", boxRegion([-15, -15, 0.55], [15, 15, 2.55], [21, 21, 5], T, { lo: [-5, -5, 0], hi: [5, 5, 9] })],
		["insert", boxRegion([-5, -5, 0.55], [5, 5, 2.55], [7, 7, 5], T)],
	]);
	const { temperatures, report } = mapTemperatures(mesh, regions);
	let worst = 0;
	for (let n = 0; n < temperatures.length; n++) worst = Math.max(worst, Math.abs(temperatures[n] - T(mesh.nodes[3 * n], mesh.nodes[3 * n + 1], mesh.nodes[3 * n + 2])));
	assert.ok(worst < 1e-5, `largest node error ${worst} K`); // coordinates are snapped to 1 nm
	assert.equal(report.fallbackNodes, 0);
	for (const p of report.parts) assert.ok(Math.abs(p.mapped.mean - p.foam.mean) < 1e-5, JSON.stringify(p));
	assert.equal(mappingCheck(report, 25).status, "pass");
	const deck = buildDeck(spec as never, mesh, temperatures);
	assert.match(deck.inp, /\*STATIC\n1\.,1\.\n\*BOUNDARY\n/);
	assert.match(deck.inp, /\*INCLUDE, INPUT=temperatures\.inp/);
	assert.doesNotMatch(deck.inp, /\*FILM|\*DFLUX|COUPLED/);
	assert.equal(deck.temperaturesInp!.trim().split("\n").length, 1 + mesh.nodes.length / 3);
});

check("radiation (fvDOM): emissivities per surface, radiative flux only on air interfaces, implicit only between solids", () => {
	const spec = lidInAir();
	spec.physics = { ...spec.physics, radiation: "fvDOM" } as never;
	assert.ok(validateSpec(spec).some((i) => i.path === "/materials/grease/emissivity") === false, "library grease has an emissivity");
	(spec.materials.cud as { emissivity?: number }).emissivity = undefined;
	assert.ok(validateSpec(spec).some((i) => i.path === "/materials/cud/emissivity"));
	(spec.materials.cud as { emissivity?: number }).emissivity = 0.9;
	assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
	const files = buildCase(spec as never).files;
	assert.match(files["constant/air/radiationProperties"], /radiationModel\s+fvDOM;[\s\S]*nPhi\s+4;/);
	const brp = files["constant/air/boundaryRadiationProperties"];
	assert.match(brp, /air_to_insert\n\s*\{[\s\S]*?emissivity\s+0\.9;/);
	assert.match(brp, /air_to_lid\n\s*\{[\s\S]*?emissivity\s+0\.05;/);
	assert.match(files["0.orig/air/IDefault"], /greyDiffusiveRadiation/);
	assert.match(files["0.orig/lid/T"], /lid_to_air\n\s+\{[^}]*qrNbr\s+qr;/);
	assert.doesNotMatch(files["0.orig/lid/T"].split("lid_to_insert")[1].split("}")[0], /qr/);
	assert.match(files["0.orig/air/T"], /air_to_lid\n\s+\{[^}]*qr\s+qr;/);
	assert.match(files["system/controlDict"], /residuals_air\n\s+\{[^}]*fields\s+\(U p_rgh h\);/);
	const liquid = lidInAir();
	liquid.physics = { ...liquid.physics, radiation: "fvDOM" } as never;
	liquid.materials.air = { kind: "fluid", name: "Water", preset: "water" } as never;
	assert.ok(validateSpec(liquid).some((i) => /air only/.test(i.message)));
});

check("plasticity and power cycles: load steps, hardening, heat transfer first, then static steps", () => {
	const spec = lidSpec() as ReturnType<typeof lidSpec> & { mechanics: Record<string, unknown> };
	spec.mechanics = { referenceTemperatureC: 150, support: { kind: "free" }, plasticity: true, cycle: { roomTemperatureC: 25, cycles: 2 } };
	assert.deepEqual(validateSpec(spec).filter((i) => i.level === "error"), []);
	assert.deepEqual(loadSteps(spec as never).map((s) => `${s.kind}${s.temperatureC ?? ""}`), ["room25", "operating", "room25", "operating", "room25"]);
	// Copper: yield 70 MPa, Et 1 GPa → plastic slope H = E·Et/(E − Et) = 117·1/116 GPa.
	const cu = spec.materials.cu.mechanical!;
	assert.deepEqual(plasticLines(cu, spec as never), ["*PLASTIC", "70000000.00,0.", "1078620690.,1."]);
	const deck = buildDeck(spec as never, hexMeshFor(spec as never));
	assert.ok(deck.twoRun && deck.thermalInp);
	assert.match(deck.thermalInp!, /\*HEAT TRANSFER, STEADY STATE/);
	assert.equal((deck.inp.match(/^\*STATIC$/gm) ?? []).length, 5);
	assert.equal((deck.inp.match(/\*INCLUDE, INPUT=temperatures\.inp/g) ?? []).length, 2);
	assert.match(deck.inp, /\*INITIAL CONDITIONS, TYPE=TEMPERATURE\nNALL,150/);
	assert.doesNotMatch(deck.inp, /\*FILM|\*DFLUX/);
	assert.match(deck.inp, /\*EL PRINT, ELSET=ELID\nS,PEEQ/);
});

check("temperature tables: interpolation, exact 1D rise with k(T), OpenFOAM's polynomial, mean CTE", () => {
	const lin = [{ temperatureC: 0, value: 100 }, { temperatureC: 200, value: 140 }]; // k = 100 + 0.2·T
	assert.equal(interpolate(lin, 50), 110);
	assert.equal(interpolate(lin, 500), 140, "held constant beyond the table");
	// ∫ k dT = q·t with k = 100 + 0.2T from 40 °C: 100ΔT + 0.1((40+ΔT)² − 40²) = q·t → quadratic in ΔT.
	const qt = 1e5 * 0.01;
	const exact = (-(100 + 8) + Math.sqrt((100 + 8) ** 2 + 4 * 0.1 * qt)) / (2 * 0.1);
	const rise = conductionRise({ kind: "isotropicTable", wPerMK: lin }, 0.01, 1e5, 40);
	assert.ok(Math.abs(rise / exact - 1) < 1e-6, `${rise} vs ${exact}`);
	assert.ok(Math.abs(conductionRise({ kind: "isotropic", wPerMK: 100 }, 0.01, 1e5, 40) - 10) < 1e-12);
	const poly = kPolynomial("lin", lin);
	assert.ok(Math.abs(poly[0] + poly[1] * 373.15 - 120) < 1e-6 && poly.length === 8 && poly.slice(2).every((c) => Math.abs(c) < 1e-9), JSON.stringify(poly));
	assert.throws(() => kPolynomial("zigzag", [0, 1, 2, 3, 4, 5].map((i) => ({ temperatureC: 20 * i, value: i % 2 ? 100 : 50 }))), /not smooth enough/);
	// α(T) = 10 + 0.02·T ppm/K: mean from 25 °C to T is 10 + 0.01·(T + 25).
	const cte = [{ temperatureC: -50, value: 9 }, { temperatureC: 250, value: 15 }];
	assert.ok(Math.abs(secantCte(cte, 25, 125) - (10 + 0.01 * 150)) < 1e-9);
});

check("temperature-dependent CalculiX cards and Norton creep with ramps and dwells", () => {
	const spec = lidSpec() as ReturnType<typeof lidSpec> & { mechanics: Record<string, unknown> };
	spec.mechanics = { referenceTemperatureC: 25, support: { kind: "free" }, plasticity: true, cycle: { roomTemperatureC: 25, cycles: 1, rampMinutes: 5, hotDwellMinutes: 30, coldDwellMinutes: 20 } };
	const solder = {
		...spec.materials.cu,
		name: "solder",
		conductivity: { kind: "isotropicTable" as const, wPerMK: [{ temperatureC: 25, value: 58 }, { temperatureC: 125, value: 55 }] },
		mechanical: {
			youngsModulusGPa: 51, poissonRatio: 0.36, ctePpmPerK: 21.7, yieldStrengthMPa: 35, tangentModulusGPa: 1,
			temperatureTable: [{ temperatureC: 25, youngsModulusGPa: 51, ctePpmPerK: 21.7, yieldStrengthMPa: 35 }, { temperatureC: 125, youngsModulusGPa: 41, ctePpmPerK: 23.7, yieldStrengthMPa: 20 }],
			creep: { law: "norton" as const, aPerMPaNPerS: 1.3e-5, n: 6.4, activationEnergyKJPerMol: 54 },
		},
	};
	(spec.materials as Record<string, unknown>).cu = solder;
	const lines = materialLines(spec as never, solder as never, "M_S", { thermal: true, mechanical: true }).join("\n");
	assert.match(lines, /\*CONDUCTIVITY\n58\.0*,25\.0*\n55\.0*,125\.0*/);
	assert.match(lines, /\*ELASTIC\n5\.10*e\+10,0\.360*,25\.0*\n4\.10*e\+10,0\.360*,125\.0*/);
	// Mean CTE from 25 to 125 °C of 21.7 → 23.7 ppm/K (linear): 22.7.
	assert.match(lines, /\*EXPANSION, ZERO=25\.0*\n0\.0000217\d*,25\.0*\n0\.0000227\d*,125\.0*/);
	assert.match(lines, /\*PLASTIC\n35000000\.0*,0\.,25\.0*\n\S+,1\.,25\.0*\n20000000\.0*,0\.,125\.0*/);
	const creep = creepLines(solder.mechanical as never, spec as never);
	assert.equal(creep[0], "*CREEP, LAW=NORTON");
	const at100 = creep.find((l) => l.endsWith(",100.0000000"))!.split(",").map(Number);
	const expected = 1.3e-5 * 1e-6 ** 6.4 * Math.exp(-54e3 / (8.314462618 * 373.15));
	assert.ok(Math.abs(at100[0] / expected - 1) < 1e-8 && at100[1] === 6.4 && at100[2] === 0, String(at100));
	const steps = loadSteps(spec as never);
	assert.deepEqual(steps.map((s) => `${s.kind}/${s.phase}/${s.durationS}`), ["operating/ramp/300", "operating/dwell/1800", "room/ramp/300", "room/dwell/1200"]);
	assert.deepEqual(stepEnds(steps), [300, 2100, 2400, 3600]);
	const deck = stepLines(spec as never, ["1,1,3"], ["ECU"]).join("\n");
	assert.equal((deck.match(/^\*VISCO, CETOL=1\.e-4$/gm) ?? []).length, 4);
	assert.match(deck, /\*VISCO, CETOL=1\.e-4\n18\.0*,1800\.0*,0\.0018\d*,450\.0*/);
	// Without a cycle the creep data is ignored (it needs time).
	const still = { ...spec, mechanics: { referenceTemperatureC: 25, support: { kind: "free" } } };
	assert.deepEqual(creepLines(solder.mechanical as never, still as never), []);
	assert.ok(validateSpec(still as never).some((i) => /creep data, which needs time/.test(i.message)));
	// Results at the end of each step, at real times: 300 s (ramp) and 2100 s (dwell end); increments skipped.
	const dir = join(import.meta.dirname, "..", ".scratch");
	mkdirSync(dir, { recursive: true });
	const block = (t: number, v: number) => ` stresses (elem, integ.pnt.,sxx,syy,szz,sxy,sxz,syz) for set ECU and time  ${t.toExponential(7).replace("e+", "E+0")}\n\n         1   1  ${v.toExponential(6)}  0.000000E+00  0.000000E+00  0.000000E+00  0.000000E+00  0.000000E+00\n`;
	writeFileSync(join(dir, "check-steps.dat"), [block(150, 1), block(300, 2), block(1200, 3), block(2100, 4)].join("\n"));
	const dat = readDat(join(dir, "check-steps.dat"), [300, 2100, 2400, 3600]);
	assert.deepEqual([...dat.steps!.keys()], [1, 2]);
	assert.equal(dat.steps!.get(2)!.stress.get("ECU")!.get(1)![0][0], 4);
});

function packageSpec() {
	const spec = lidSpec() as ReturnType<typeof lidSpec> & { geometry: Record<string, unknown> };
	const lib = (id: string) => structuredClone(LIBRARY.find((e) => e.id === id)!.material);
	Object.assign(spec.materials, { sub: lib("organicSubstrate"), uf: lib("underfill"), adh: lib("lidAdhesive") });
	Object.assign(spec.geometry, {
		substrate: { id: "substrate", material: "sub", xMm: 40, yMm: 40, thicknessMm: 1 },
		interconnect: { id: "bumps", material: "uf", thicknessMm: 0.1 },
		adhesive: { id: "glue", material: "adh", thicknessMm: 0.1 },
	});
	(spec.geometry.lid as Record<string, unknown>).foot = { widthMm: 3 };
	spec.boundaries = ["lidTop", "lidSides", "substrateBottom", "substrateSides", "substrateTop"].map((id) => ({ id: `air_${id}`, where: { kind: "faceGroup" as const, id }, condition: { kind: "convective" as const, hWPerM2K: 10, ambientTemperatureC: 25 } }));
	return spec;
}

check("package (substrate, bumps, lid foot, adhesive): layout, bonded mesh, sealed cavity, interfaces", () => {
	const spec = packageSpec();
	assert.deepEqual(validateSpec(spec as never).filter((i) => i.level === "error"), []);
	const g = spec.geometry as never;
	const L = lidLayout(g);
	assert.deepEqual(L.parts.map(([id]) => id), ["die", "tim", "lid", "insert", "substrate", "bumps", "glue"]);
	// z: substrate −1.1…−0.1, bumps −0.1…0, die 0…0.5, TIM …0.55, cover …2.55; adhesive −0.1…0.
	assert.equal(L.partAt(0, 0, -0.5), "substrate");
	assert.equal(L.partAt(0, 0, -0.05), "bumps");
	assert.equal(L.partAt(14, 0, -0.05), "glue", "under the foot");
	assert.equal(L.partAt(14, 0, 0.3), "lid", "the foot is part of the cover");
	assert.equal(L.partAt(8, 0, 0.3), undefined, "the sealed cavity");
	assert.ok(L.isCavity(8, 0, 0.3) && !L.isCavity(18, 0, 0.3));
	assert.deepEqual([...(faceGroupsOf(g) ?? [])].sort(), ["adhesiveSides", "cavity", "lidSides", "lidTop", "substrateBottom", "substrateSides", "substrateTop"]);
	const mesh = hexMeshFor(spec as never);
	const groups = new Set(mesh.exterior.map((x) => x.group));
	assert.deepEqual([...groups].sort(), ["adhesiveSides", "cavity", "lidSides", "lidTop", "substrateBottom", "substrateSides", "substrateTop"]);
	const vol = (p: string) => partVolumeMm3(mesh, p);
	assert.ok(Math.abs(vol("substrate") - 40 * 40 * 1) < 1e-6);
	assert.ok(Math.abs(vol("bumps") - 10 * 10 * 0.1) < 1e-9);
	const ring = 30 * 30 - 24 * 24;
	assert.ok(Math.abs(vol("glue") - ring * 0.1) < 1e-6, `glue ${vol("glue")}`);
	// The cover: plate minus the insert, plus the foot from the adhesive's top (z 0) to its underside (0.55).
	assert.ok(Math.abs(vol("lid") - ((900 - 100) * 2 + ring * 0.55)) < 1e-6, `lid ${vol("lid")}`);
	// Cavity faces: die and TIM sides, bumps' sides, the substrate top and the cover's underside inside the foot, the foot's inner wall.
	const cavity = mesh.exterior.filter((x) => x.group === "cavity").reduce((a, x) => a + x.areaMm2, 0);
	const expected = 4 * 10 * 0.65 + 2 * (24 * 24 - 100) + 4 * 24 * 0.65;
	assert.ok(Math.abs(cavity - expected) < 1e-6, `cavity ${cavity} vs ${expected}`);
	const deck = buildDeck(spec as never, mesh);
	assert.deepEqual(Object.keys(deck.interfaces), ["die/tim", "tim/insert", "insert/lid", "bumps/die", "substrate/bumps", "substrate/glue", "glue/lid"]);
	assert.match(deck.inp, /\*BOUNDARY\n\d+,1,3\n\d+,2,3\n\d+,3,3/);
	// In an enclosure of air the cavity stays empty, so the die meets no air.
	const air = packageSpec() as ReturnType<typeof packageSpec> & { fluidDomain?: unknown };
	air.materials.air = { kind: "fluid", name: "Air", preset: "air" } as never;
	air.fluidDomain = { kind: "enclosure", material: "air", paddingMm: { xMin: 20, xMax: 20, yMin: 20, yMax: 20, zMin: 10, zMax: 30 } };
	air.boundaries = (["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const).map((face) => ({ id: `wall_${face}`, where: { kind: "domainFace", face }, condition: { kind: "fixedTemperature", temperatureC: 25 } })) as never;
	air.physics = { ...air.physics, gravity: { kind: "on", directionDown: [0, 0, -1] } } as never;
	assert.deepEqual(validateSpec(air as never).filter((i) => i.level === "error"), []);
	const plan = meshPlan(air as never);
	const pairs = plan.interfaces.map((p) => p.join("|"));
	assert.ok(!pairs.includes("air|die") && pairs.includes("air|lid") && pairs.includes("air|substrate") && pairs.includes("bumps|die"), pairs.join(", "));
	assert.ok(plan.regions.find((r) => r.name === "die")!.patches.includes("cavity"));
	// Bad packages are refused.
	const nofoot = packageSpec();
	delete (nofoot.geometry.lid as Record<string, unknown>).foot;
	assert.ok(validateSpec(nofoot as never).some((i) => /adhesive bonds a lid foot/.test(i.message)));
	const wide = packageSpec();
	(wide.geometry.lid as unknown as { foot: { widthMm: number } }).foot.widthMm = 12;
	assert.ok(validateSpec(wide as never).some((i) => /foot would touch the die/.test(i.message)));
});

check("CAD stress mesh: OpenFOAM cells become bonded quadratic elements with their temperatures", () => {
	// A unit hexahedron (region a); region b: a prism on its x = 1 face, written mirrored as some
	// writers do, and a tetrahedron on the prism's far triangle. Coordinates in m, T = 300 + 1000·z K.
	const P = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map((p) => p.map((v) => v / 1000));
	const region = (pts: number[][], cells: number[][], types: number[]): LegacyVtk => ({
		points: Float64Array.from(pts.flat()),
		polygons: [],
		cells,
		cellTypes: types,
		pointData: { T: Float64Array.from(pts.map((p) => 300 + 1000 * p[2])) },
		cellData: { T: Float64Array.from(cells.map((c) => 300 + (1000 * c.reduce((s, i) => s + pts[i][2], 0)) / c.length)) },
	});
	// b's points: P1, P5, Q1, P2, P6, Q2, R.
	const b = [P[1], P[5], [2, 0, 0.5], P[2], P[6], [2, 1, 0.5], [1.5, 1.6, 0.5]].map((p, i) => (i === 2 || i === 5 || i === 6 ? p.map((v) => v / 1000) : p));
	const solids = feMeshFromFoam(new Map([
		["a", region(P, [[0, 1, 2, 3, 4, 5, 6, 7]], [12])],
		["b", region(b, [[0, 2, 1, 3, 5, 4], [3, 4, 5, 6]], [13, 10])],
	]));
	const m = solids.mesh;
	assert.equal(m.corners, 11, "the shared face's corners are merged");
	assert.deepEqual([...m.types], [2, 1, 0]);
	const vols = partVolumes(m);
	assert.ok(Math.abs(vols[0] - 1) < 1e-12 && Math.abs(vols[1] - 0.6) < 1e-12, `positive volumes after orientation: ${vols}`);
	for (let n = 0; n < m.nodes.length / 3; n++) assert.ok(Math.abs(solids.temperatures[n] - (26.85 + m.nodes[3 * n + 2])) < 1e-9, `node ${n + 1}`);
	assert.equal(m.nodes.length / 3, 11 + 12 + 5 + 3, "mid-edge nodes shared between elements");
	assert.equal(m.exterior.length, 5 + 3 + 3, "outer faces only: the bonded faces between elements are inside");
	const back = decodeFeMesh(encodeFeMesh(m));
	assert.deepEqual([...back.connectivity], [...m.connectivity]);
	assert.deepEqual(back.exterior, m.exterior);
	const spec = { ...lidSpec(), title: "fe", geometry: { kind: "cad", file: "x.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "a", cadName: "A", role: "solid", material: "cu" }, { id: "b", cadName: "B", role: "solid", material: "si" }] } };
	const deck = buildFeDeck(spec as never, m, solids.temperatures);
	assert.match(deck.inp, /\*ELEMENT, TYPE=C3D20R, ELSET=EA_C3D20R\n1,/);
	assert.match(deck.inp, /\*ELEMENT, TYPE=C3D15, ELSET=EB_C3D15\n2,/);
	assert.match(deck.inp, /\*ELEMENT, TYPE=C3D10, ELSET=EB_C3D10\n3,/);
	assert.match(deck.inp, /\*STATIC\n1\.,1\.\n\*BOUNDARY\n\d+,1,3\n\d+,2,3\n\d+,3,3/);
	// A paraboloid z = (x² + y²)/2 has no plane in it: bow is centre minus the corners.
	const pts: Array<[number, number, number]> = [];
	for (let x = -2; x <= 2; x++) for (let y = -2; y <= 2; y++) pts.push([x, y, (x * x + y * y) / 2]);
	const w = flatness(pts);
	assert.ok(Math.abs(w.bow + 4) < 1e-9 && Math.abs(w.pv - 4) < 1e-9, JSON.stringify(w));
});

foundationChecks(check, tutorial);
workflowChecks(check, tutorial);
reportChecks(check, tutorial);
sensorChecks(check, tutorial);
anisotropyChecks(check, tutorial);
faceGroupChecks(check, tutorial);
channelChecks(check, tutorial);
mappingChecks(check, tutorial);
meshStudyChecks(check, tutorial);
phase4Checks(check, tutorial);
transientChecks(check, tutorial);
simplifyChecks(check);
judgementChecks(check, tutorial);

await Promise.all(pending);
console.log(`\n${passed} checks passed${failures.length ? `, ${failures.length} failed: ${failures.map((f) => f.name).join("; ")}` : ""}`);
if (failures.length) process.exit(1);
