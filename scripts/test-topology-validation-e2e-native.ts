/** Synthetic source Case -> interrupted/resumed 2D study -> native 3D validation.
 * Positive acceptance and deliberately timed-out negative tests have separate assertions.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { homeLayout, openfoamPathProblem } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { prepareTopologyInput } from "../src/engine/topology/case-input.ts";
import { cancelTopologyStudy, getTopologyStudy, resumeTopologyStudy, startTopologyStudy, topologyStudyInputDigest, type TopologyStudyInput } from "../src/engine/topology/study-runner.ts";
import { prepareTopologyValidation, TopologyValidationRunner } from "../src/engine/topology/validation-runner.ts";

if (!process.env.THERMAL_HOME) throw new Error("Set THERMAL_HOME to the installed application runtime for this native test.");
const home = homeLayout(process.env.THERMAL_HOME), geometry = findGeometryWorker(home), runtime = findRuntime(home);
if (!geometry || !runtime) throw new Error("Both the real Gmsh/OCP and OpenFOAM runtimes are required.");
if (process.argv.includes("--solve") && openfoamPathProblem(home.childHome)) throw new Error("Native OpenFOAM acceptance needs a whitespace-free runtime child HOME.");
const project = process.env.THERMAL_TEST_OUTPUT ?? mkdtempSync(join(tmpdir(), "topology-e2e-native-"));
if (process.argv.includes("--solve") && openfoamPathProblem(project)) throw new Error("Native OpenFOAM acceptance needs a whitespace-free isolated project.");
mkdirSync(join(project, "cad"), { recursive: true }); mkdirSync(join(project, "cases/source/.thermal"), { recursive: true });
copyFileSync(new URL("../examples/topology-pin-fin-35/plate.step", import.meta.url), join(project, "cad/plate.step"));
const spec: SimulationSpec = { schemaVersion: "0.1", title: "Native topology acceptance fixture", scale: "device", runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "cad/plate.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "plate", cadName: "*", material: "metal", role: "solid" }] },
	fluidDomain: { kind: "coverPlate", material: "water", outline: { kind: "rectangle", xMinMm: 2, xMaxMm: 38, yMinMm: 2, yMaxMm: 28 }, ports: [{ id: "in", xMm: 4, yMm: 15, diameterMm: 3 }, { id: "out", xMm: 36, yMm: 15, diameterMm: 3 }] },
	materials: { metal: { kind: "solid", name: "Metal", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 200 }, source: { kind: "library", libraryId: "metal" } }, water: { kind: "fluid", name: "Water", preset: "custom", custom: { densityKgPerM3: 997, viscosityPaS: .00089, specificHeatJPerKgK: 4180, conductivityWPerMK: .6 } } },
	boundaries: [{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: .03 } } }, { id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } }, { id: "heater", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "heatFlux", wPerM2: 20000 } }],
	heatSources: [], interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 }, mesh: { mesher: "extruded", resolution: "coarse", boundaryLayers: false, maxCells: 200000, cellSizeMm: 1.5, layers: 4 }, execution: { cores: 1 }, outputs: { metrics: ["heatedSurfaceTemperature", "pressureDrop"], probes: [] }, assumptions: [] };
if (process.env.THERMAL_TEST_MESHER === "gmsh") { spec.mesh.mesher = "gmsh"; spec.mesh.cellSizeMm = .75; spec.mesh.maxCells = 500000; delete spec.mesh.layers; }
writeFileSync(join(project, "cases/source/.thermal/case.json"), JSON.stringify({ spec }));
const engine = new LocalEngine({ projectDir: project, runtime, geometry, localModelBytes: async () => 0, calibrate: false, pollMs: 500 });
const source = await prepareTopologyInput(project, "case:source");
const input: TopologyStudyInput = { taskId: "native-e2e", sourceCaseId: source.caseId, sourceStepPath: source.sourceStepPath, sourceStepSha256: source.sourceStepSha256, sourceBindingSha256: source.bindingSha256, domainJob: source.job,
	settings: { toolMm: 2, ribMm: 1, pressureDropLimitPa: 1000, cellMm: 1, maxIterations: 40, meshSizeMm: 1.5, exportCount: 2, sampleEvery: 5, checkpointEvery: 5 } };
const launch = { projectRoot: project, input, requestId: `native-${Date.now()}`, confirmationDigest: topologyStudyInputDigest(input), homeRoot: home.root, sourceRoot: resolve(import.meta.dirname, "..") };
let study = process.env.THERMAL_EXISTING_TOPOLOGY_RUN ? getTopologyStudy(project, process.env.THERMAL_EXISTING_TOPOLOGY_RUN) : startTopologyStudy(launch), cancelRequested = false;
const deadline = Date.now() + 180000;
if (!process.env.THERMAL_EXISTING_TOPOLOGY_RUN) {
while (["queued", "running"].includes(study.status)) {
	if (Date.now() > deadline) { cancelTopologyStudy(project, study.runId); throw new Error(`Native topology test exceeded 180 seconds; retained ${project}`); }
	const checkpoint = join(project, ".thermal/topology-studies", study.runId, "output/optimisation/checkpoint.npz");
	if (!cancelRequested && existsSync(checkpoint)) { cancelTopologyStudy(project, study.runId); cancelRequested = true; }
	await delay(250); study = getTopologyStudy(project, study.runId);
}
assert.equal(study.status, "cancelled", study.progress); await delay(500);
study = resumeTopologyStudy(project, study.runId, { homeRoot: home.root });
while (["queued", "running"].includes(study.status)) {
	if (Date.now() > deadline) { cancelTopologyStudy(project, study.runId); throw new Error(`Resumed native topology test exceeded 180 seconds; retained ${project}`); }
	await delay(500); study = getTopologyStudy(project, study.runId);
}
assert.equal(study.status, "completed", study.progress); assert.ok(study.candidate);
console.log(`PASS real detached cancellation/checkpoint/resume, completed ${study.candidates?.length} exported candidate(s).`);
}
const prepared = await prepareTopologyValidation(engine, project, { taskId: "native-e2e", topologyRunId: study.runId }, { homeRoot: home.root });
assert.equal(prepared.cases.length, 2); assert.equal(prepared.cases[0].stepSha256, source.sourceStepSha256);
assert.deepEqual(prepared.cases[0].spec.physics, prepared.cases[1].spec.physics); assert.deepEqual(prepared.cases[0].spec.boundaries.map(b => b.condition), prepared.cases[1].spec.boundaries.map(b => b.condition));
console.log(`PASS real source binding, native protected-volume/whole-bottom remapping and frozen independent specifications: ${prepared.id}`);
if (process.argv.includes("--solve")) {
	const runner = new TopologyValidationRunner(engine, project); runner.start(prepared);
	const negative = process.argv.includes("--expect-timeout");
	const budgetMs = Number(process.env.THERMAL_VALIDATION_BUDGET_MS ?? (negative ? 5000 : 1800000));
	if (!Number.isSafeInteger(budgetMs) || budgetMs < 100 || budgetMs > 3600000) throw new Error("Native solve budget must be 100–3600000 ms.");
	let timedOut = false;
	const timer = setTimeout(() => { timedOut = true; void runner.cancel(prepared.id); }, budgetMs);
	const result = await runner.wait(prepared.id); clearTimeout(timer);
	const positiveAcceptance = !timedOut && result.status === "completed" && result.results.every(r => r.state === "verified" && r.verificationPassed);
	writeFileSync(join(project, `native-validation-${negative ? "timeout-negative" : "positive-required"}.json`), JSON.stringify({ mode: negative ? "timeout-negative" : "positive-required", timedOut, positiveAcceptance, result }, null, 2));
	if (negative) {
		assert.ok(timedOut, "Negative timeout test must actually exercise cancellation");
		assert.equal(result.status, "cancelled"); assert.equal(positiveAcceptance, false);
	} else {
		assert.equal(timedOut, false, "A timed-out run is not positive acceptance");
		assert.ok(positiveAcceptance, `Both independent cases must pass strict mesh, convergence and physical gates: ${JSON.stringify(result)}`);
	}
	assert.equal(result.bestCandidateId, undefined, "No comparison uncertainty was supplied, so improvement cannot be certified");
	console.log(`NATIVE 3D ${negative ? "TIMEOUT NEGATIVE" : "POSITIVE ACCEPTANCE"} ${result.status}: ${result.results.map(r => `${r.kind}=${r.state}/${r.verdict ?? "baseline"}`).join(", ")}. No engineering improvement is asserted.`);
}
console.log(`Native evidence retained: ${project}`);
