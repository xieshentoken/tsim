/** Workflow-only contract fixtures. These data are not CFD performance claims. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { MeshReport, SimulationEngine, VerificationCheck } from "../src/engine/types.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import { TopologyValidationRunner, judgeTopologyResult, remapTopologyValidationSpec, strictTopologyMeshProblems, topologyAcceptance, topologyCalibrationFromValidation, topologyMonitorValues } from "../src/engine/topology/validation-runner.ts";
import type { PreparedTopologyValidation, TopologyValidationRecord, TopologyValidationResult } from "../src/engine/topology/validation-contracts.ts";
import { getTopologyStudy, validateTopologyStudySettings } from "../src/engine/topology/study-runner.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import { STEADY_CHT_ENTHALPY_PROFILE } from "../src/engine/steady-cht-profile.ts";
import { independentNativeTestProject } from "./lib/native-test-project.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const stable = (v: any): string => Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v);
const root = realpathSync(mkdtempSync(join(tmpdir(), "topology-validation-")));
const write = (file: string, value: string | object) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
const spec: SimulationSpec = { schemaVersion: "0.1", title: "Original source case", scale: "device", runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "source.step", format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "oldPlate", cadName: "original", material: "metal", role: "solid" }] },
	fluidDomain: { kind: "coverPlate", material: "water", outline: { kind: "auto", marginMm: 2 }, ports: [{ id: "in", xMm: 4, yMm: 15, diameterMm: 3 }, { id: "out", xMm: 36, yMm: 15, diameterMm: 3 }] },
	materials: { metal: { kind: "solid", name: "Metal", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 200 }, source: { kind: "library", libraryId: "metal" } }, water: { kind: "fluid", name: "Water", preset: "custom", custom: { densityKgPerM3: 997, viscosityPaS: .00089, specificHeatJPerKgK: 4180, conductivityWPerMK: .6 } } },
	boundaries: [{ id: "inlet", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: .3 } } }, { id: "outlet", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } }, { id: "heater", where: { kind: "bodyFace", body: "oldPlate", side: "zMin" }, condition: { kind: "surfacePower", powerW: 10 } }],
	heatSources: [], interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 }, mesh: { mesher: "extruded", resolution: "coarse", boundaryLayers: false, maxCells: 10000 }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
const cavity = { xMin: 2, xMax: 38, yMin: 2, yMax: 28 };
const mesh: MeshReport = { cells: 2, regions: [{ name: "plate", kind: "solid", cells: 1 }, { name: "water", kind: "fluid", cells: 1 }], checkMeshPassed: true, problems: [],
	quality: { mode: "strict", passed: true, exitCode: 0, problems: [], regions: ["plate", "water"].map(name => ({ name, cells: 1, status: "passed", findings: [] })) },
	conformalInterfaces: [{ regions: ["plate", "water"], faces: 1 }], coverPorts: ["inlet", "outlet"].map(patch => ({ region: "water", patch, areaM2: 1e-5, comparison: { nominalAreaM2: 1e-5, openAreaM2: 1e-5, differenceM2: 0, rimOutsideM2: 0, rimUnassignedM2: 0, toleranceM2: 1e-10, passed: true } })) };
const checks: VerificationCheck[] = ["Converged", "Mesh quality", "Energy balance", "Temperatures physically possible"].map(name => ({ name, status: "pass", detail: "contract fixture" }));

function fixture(): PreparedTopologyValidation {
	const id = randomUUID().replaceAll("-", ""), base = `.thermal/topology-validations/${id}`, proof = `${base}/proof.json`;
	write(join(root, proof), { schemaVersion: 1, passed: true });
	const cases = ["baseline", "a".repeat(64)].map((cid, index) => {
		const file = `${base}/${cid}.step`; write(join(root, file), `STEP-fixture-${index}`);
		const mapped = remapTopologyValidationSpec(spec, { file, candidate: !!index, cavity, patchTargets: {} });
		return { id: cid, kind: index ? "candidate" as const : "baseline" as const, stepFile: file, stepSha256: sha(readFileSync(join(root, file), "utf8")), spec: mapped, specSha256: sha(stable(mapped)), protection: { passed: true as const, evidenceFile: proof, sha256: sha(readFileSync(join(root, proof), "utf8")) } };
	});
	const p = { schemaVersion: 1 as const, numericalProfile: STEADY_CHT_ENTHALPY_PROFILE, id, projectRoot: root, taskId: "fixture", topologyRunId: "c".repeat(32), sourceBindingSha256: "b".repeat(64), sourceStepSha256: cases[0].stepSha256,
		createdAt: new Date().toISOString(), acceptance: topologyAcceptance(50, { comparisonUncertaintyK: .25 }), cases, notes: [] };
	const prepared: PreparedTopologyValidation = { ...p, digest: sha(stable(p)) };
	write(join(root, base, "prepared.json"), prepared);
	const record: TopologyValidationRecord = { schemaVersion: 1, id, taskId: p.taskId, topologyRunId: p.topologyRunId, preparedDigest: prepared.digest, createdAt: p.createdAt, updatedAt: p.createdAt, status: "prepared", progress: "fixture", problems: [], results: cases.map(c => ({ id: c.id, kind: c.kind, stepSha256: c.stepSha256, specSha256: c.specSha256, state: "queued", problems: [], timingsSeconds: {} })) };
	write(join(root, base, "status.json"), record); return prepared;
}
function engineFixture(options: { badMesh?: boolean; badBaselineMesh?: boolean; slow?: boolean; running?: boolean } = {}) {
	let runs = 0, generated = 0, initials = 0, stopped = false; const keys: string[] = [], dirs = new Map<string, string>();
	const engine = {
		async generateCase(s: SimulationSpec, opts: any) {
			assert.equal(opts.strictMesh, true); assert.equal(opts.skipCalibration, true); assert.equal(opts.numericalProfile, STEADY_CHT_ENTHALPY_PROFILE); keys.push(opts.caseKey); assert.ok(!keys.slice(0, -1).includes(opts.caseKey));
			if (options.slow) await delay(50, undefined, { signal: opts.signal });
			const caseDir = join(root, "cases", opts.caseKey); generated++;
			const meta: CaseMeta = { spec: s, maxIterations: 100, plan: { mesher: "gmshToFoam", cells: 2, regions: mesh.regions.map(r => ({ ...r, material: r.name === "plate" ? "metal" : "water", patches: r.name === "plate" ? ["heater"] : ["inlet", "outlet"] })), interfaces: [["plate", "water"]], patchTypes: {} }, monitors: { bulk: ["inlet", "outlet"].map(patch => ({ name: `bulk_water_${patch}`, region: "water", patch })), patchExtremes: [{ name: "Tsurf_plate_heater", region: "plate", patch: "heater" }], residuals: [], patchAverage: [], wallHeatFlux: [], minMax: [], volumeAverage: [] } };
			write(join(caseDir, ".thermal/case.json"), meta); write(join(caseDir, ".thermal/mesh.json"), mesh); write(join(caseDir, "system/controlDict"), "frozen controls");
			for (const region of ["plate", "water"]) write(join(caseDir, `constant/${region}/polyMesh/points`), `${region} fixture mesh`);
			const monitor = (region: string, name: string, text: string) => write(join(caseDir, `postProcessing/${region}/${name}/0/values.dat`), text);
			const v = (name: string, value: number, region = "water") => monitor(region, name, `# Time\tvalue\n1\t${value}\n`);
			v("Tsurf_plate_heater_max", (generated % 2 ? 50 : 48) + 273.15, "plate");
			monitor("plate", "T_plate_heater", "# Area : 0.001\n# Time\tT\n1\t313.15\n"); monitor("plate", "heatFlux_plate", "# Time\tpatch\tmin\tmax\tintegral\n1\theater\t0\t0\t10\n");
			for (const [patch, sign] of [["inlet", -1], ["outlet", 1]] as const) { v(`bulk_water_${patch}_mdot`, sign * .001); v(`bulk_water_${patch}_T`, 298.15); v(`bulk_water_${patch}_K`, 0); v(`bulk_water_${patch}_hFlux`, sign < 0 ? -1000 : 1010); v(`p_water_${patch}`, sign < 0 ? 101335 : 101325); }
			return { caseDir, files: [] };
		},
		async mesh(_dir: string, _signal: AbortSignal, _progress: unknown, opts: any) { assert.equal(opts.strictMesh, true); return options.badMesh || options.badBaselineMesh && generated === 1 ? { ...mesh, quality: undefined } : mesh; },
		async prepareInitialization(dir: string) { initials++; write(join(dir, "0/plate/T"), "initialized-before-input-hash"); return { schemaVersion: 1, requested: { kind: "fresh" }, applied: "fresh", accepted: true, reasons: [], createdAt: new Date().toISOString(), elapsedMs: 1, pdeCorrectionRequired: true, fluxPolicy: "regenerate-from-target-velocity-and-density" }; },
		async startRun(dir: string, signal: AbortSignal, options: { maxFieldResidual: number }) { assert.ok(signal instanceof AbortSignal); assert.equal(options.maxFieldResidual, 1e-4); runs++; const id = `fixture-${runs}`; dirs.set(id, dir); return id; },
		async runStatus(runId: string) { return { runId, state: stopped ? "stopped" : options.running ? "running" : "converged", iteration: 10, residuals: { "water/p": 1e-6, "plate/h": 1e-6 }, logTail: [] }; },
		async verify() { return checks; }, async metrics() { return []; }, async stopRun() { stopped = true; },
	} as unknown as SimulationEngine;
	return { engine, counts: () => ({ runs, generated, initials }), keys };
}

try {
	const nativeSource = join(root, "native-source"); mkdirSync(nativeSource);
	assert.throws(() => independentNativeTestProject(nativeSource, nativeSource), /cannot overlap/);
	assert.throws(() => independentNativeTestProject(nativeSource, join(nativeSource, "new/output")), /cannot overlap/);
	assert.throws(() => independentNativeTestProject(nativeSource, root), /cannot overlap/);
	const alias = join(root, "source-alias"); symlinkSync(nativeSource, alias);
	assert.throws(() => independentNativeTestProject(nativeSource, join(alias, "new/output")), /cannot overlap/);
	assert.throws(() => independentNativeTestProject(alias, join(nativeSource, "new/output")), /cannot overlap/);
	assert.equal(independentNativeTestProject(nativeSource, join(root, "independent/new")), join(root, "independent/new"));
	const original = structuredClone(spec), mapped = remapTopologyValidationSpec(spec, { file: "candidate.step", candidate: true, cavity, patchTargets: {} });
	assert.deepEqual(spec, original); assert.deepEqual(mapped.physics, spec.physics); assert.deepEqual(mapped.materials, spec.materials);
	assert.deepEqual(mapped.boundaries.map(b => b.condition), spec.boundaries.map(b => b.condition)); assert.equal(mapped.fluidDomain?.kind, "coverPlate"); assert.deepEqual(mapped.fluidDomain?.kind === "coverPlate" && mapped.fluidDomain.outline, { kind: "rectangle", xMinMm: 2, xMaxMm: 38, yMinMm: 2, yMaxMm: 28 });
	assert.equal(mapped.boundaries[2].where.kind === "bodyFace" && mapped.boundaries[2].where.body, "plate");
	assert.equal(strictTopologyMeshProblems(mesh).length, 0); assert.ok(strictTopologyMeshProblems({ ...mesh, quality: undefined }).length);
	const p = fixture(), e = engineFixture(), runner = new TopologyValidationRunner(e.engine, root);
	assert.throws(() => runner.start(p, "0".repeat(64)), /reviewed confirmation/);
	runner.start(p, p.digest); const done = await runner.wait(p.id);
	assert.equal(done.status, "completed", JSON.stringify(done)); assert.equal(done.results[1].verdict, "improved"); assert.equal(done.results[1].temperatureReductionK, 2);
	assert.deepEqual(e.counts(), { runs: 2, generated: 2, initials: 2 }); assert.equal(done.results[0].values!.massImbalancePercent, 0); assert.equal(done.results[0].values!.energyImbalancePercent, 0);
	assert.equal(new TopologyValidationRunner(e.engine, root).get(p.id).preparedDigest, p.digest);
	assert.equal(runner.start(p).status, "completed"); assert.equal(e.counts().runs, 2);
	assert.equal(topologyCalibrationFromValidation(root, p.id).sourceBindingSha256, p.sourceBindingSha256);
	const statusFile = join(root, `.thermal/topology-validations/${p.id}/status.json`), savedStatus = readFileSync(statusFile, "utf8");
	const tampered = JSON.parse(savedStatus); tampered.results[0].values.maxSurfaceC += 1; write(statusFile, tampered);
	assert.throws(() => topologyCalibrationFromValidation(root, p.id), /summary differs/); writeFileSync(statusFile, savedStatus);
	const baselineMeta = JSON.parse(readFileSync(join(done.results[0].caseDir!, ".thermal/case.json"), "utf8"));
	const ordinary = buildCase(mapped, baselineMeta.plan), profiled = buildCase(mapped, baselineMeta.plan, { numericalProfile: STEADY_CHT_ENTHALPY_PROFILE });
	for (const path of Object.keys(ordinary.files)) if (path !== "system/water/fvSolution") assert.equal(profiled.files[path], ordinary.files[path], `Numerical profile must preserve ${path}`);
	assert.equal(ordinary.files["system/water/fvSchemes"], profiled.files["system/water/fvSchemes"]);
	assert.equal(ordinary.files["system/plate/fvSolution"], profiled.files["system/plate/fvSolution"]);
	assert.match(ordinary.files["system/water/fvSolution"], /relTol\s+0\.05/);
	assert.match(profiled.files["system/water/fvSolution"], /h\s*\{\s*solver\s+PBiCGStab;\s*preconditioner\s+DILU;\s*tolerance\s+1e-12;\s*relTol\s+0;/);
	assert.match(profiled.files["system/water/fvSolution"], /h\s+0\.5;/);
	assert.throws(() => buildCase(mapped, baselineMeta.plan, { numericalProfile: "changed" as any }), /confirmed enthalpy profile/);
	baselineMeta.monitors.bulk[1].patch = "unknown";
	assert.throws(() => topologyMonitorValues(done.results[0].caseDir!, baselineMeta), /preserved flow boundary/);
	const missingHeater = JSON.parse(readFileSync(join(done.results[0].caseDir!, ".thermal/case.json"), "utf8"));
	missingHeater.monitors.patchExtremes[0].patch = "unknown";
	assert.throws(() => topologyMonitorValues(done.results[0].caseDir!, missingHeater), /Every applied heated patch/);
	assert.equal(JSON.parse(readFileSync(join(done.results[0].caseDir!, ".thermal/dataset-context.json"), "utf8")).trajectoryId, `topology-${p.topologyRunId}`);
	const candidate = done.results[1], base = done.results[0];
	assert.equal(judgeTopologyResult({ ...candidate, problems: [] }, topologyAcceptance(50), base).verdict, "inconclusive");
	assert.equal(judgeTopologyResult({ ...candidate, problems: [], values: { ...candidate.values!, maxSurfaceC: 49.8 } }, p.acceptance, base).verdict, "not_improved");
	assert.equal(judgeTopologyResult({ ...candidate, problems: [], values: { ...candidate.values!, pressureDropPa: 60 } }, p.acceptance, base).verdict, "constraints_failed");
	assert.equal(judgeTopologyResult({ ...candidate, problems: [], checks: [...checks, { name: "settled flow", status: "warning", detail: "not converged" }] }, p.acceptance, base).verificationPassed, false);
	const bad = fixture(), badEngine = engineFixture({ badMesh: true }), badRunner = new TopologyValidationRunner(badEngine.engine, root); badRunner.start(bad); const rejected = await badRunner.wait(bad.id);
	assert.equal(rejected.status, "failed"); assert.equal(badEngine.counts().runs, 0); assert.equal(badEngine.counts().generated, 2);
	const unpaired = fixture(), unpairedEngine = engineFixture({ badBaselineMesh: true }), unpairedRunner = new TopologyValidationRunner(unpairedEngine.engine, root);
	unpairedRunner.start(unpaired); const noBaseline = await unpairedRunner.wait(unpaired.id);
	assert.equal(unpairedEngine.counts().runs, 1); assert.equal(noBaseline.results[1].verificationPassed, true);
	assert.equal(noBaseline.results[1].verdict, "inconclusive"); assert.equal(noBaseline.bestCandidateId, undefined);
	assert.throws(() => topologyCalibrationFromValidation(root, unpaired.id), /verified 3D baseline/);
	const cancelling = fixture(), slow = engineFixture({ slow: true }), cancelled = new TopologyValidationRunner(slow.engine, root); cancelled.start(cancelling); assert.equal((await cancelled.cancel(cancelling.id)).status, "cancelled"); assert.equal(slow.counts().runs, 0);
	const solving = fixture(), busy = engineFixture({ running: true }), stoppedRunner = new TopologyValidationRunner(busy.engine, root); stoppedRunner.start(solving);
	while (!busy.counts().runs) await delay(5);
	const stoppedResult = await stoppedRunner.cancel(solving.id);
	assert.equal(stoppedResult.status, "cancelled"); assert.equal(stoppedResult.results[0].run?.state, "stopped"); assert.equal(stoppedResult.results[0].state, "cancelled"); assert.equal(stoppedResult.results[1].state, "cancelled"); assert.ok(stoppedResult.results[0].timingsSeconds.solve > 0);
	const edited = fixture(); write(join(root, edited.cases[1].stepFile), "changed STEP"); assert.throws(() => runner.start(edited), /changed after review/);
	console.log("PASS immutable physics/remapping, unique independent cases, strict-gate/no solver on failure, source-bound calibration, initialization integration, conservation, verdicts, cancellation and persistence (workflow fixtures, no CFD)");

	// A complete historical v1 candidate keeps its original seven-setting digest.
	const runId = "e".repeat(32), dir = join(root, ".thermal/topology-studies", runId), settings = { toolMm: 2, ribMm: 1, pressureDropLimitPa: 50, cellMm: .5, maxIterations: 400, edgeClearanceMm: 2.5, meshSizeMm: 1 };
	write(join(dir, "source.step"), "legacy source"); const sourceHash = sha("legacy source"); const input = { taskId: "legacy", sourceCaseId: "source", sourceStepPath: join(root, "source.step"), sourceStepSha256: sourceHash, sourceBindingSha256: "b".repeat(64), domainJob: { file: join(root, "source.step") }, settings };
	write(join(dir, "request.json"), { input }); write(join(dir, "domain-job.json"), { ...input.domainJob, file: join(dir, "source.step") }); const { pressureDropLimitPa, ...numeric } = settings; write(join(dir, "settings.json"), { ...numeric, objective: "maxSurfaceC", limits: [{ quantity: "pressureDropPa", max: pressureDropLimitPa }] });
	const cid = "f".repeat(64), file = join(dir, "output/source-topology-1.step"); write(file, "legacy candidate");
	const performanceValues = { maxSurfaceC: 40, avgSurfaceC: 35, pressureDropPa: 10 };
	const report = { sameCandidate: true, candidateFile: file, problems: [], baseline: { ...performanceValues, maxSurfaceC: 42 }, selected: { id: cid, values: performanceValues, check: { manufacturable: true, toolMm: 2, ribMm: 1, problems: [] }, islands: 1, limits: [{ quantity: "pressureDropPa", value: 10, max: 50, ok: true }] }, finalists: [{ id: cid, eligible: true, limitsOk: true }], stages: { export: { ok: true, valid: true, solids: 1, volumeMm3: 100, expectedVolumeMm3: 100, sha256: sha("legacy candidate"), problems: [] }, readback: { same: true, sameLayout: true, id: cid, recheckManufacturable: true, problems: [], recheckProblems: [] }, layer: { pins: 1, problems: [] }, mesh: { bytes: 100 } } };
	const reportText = JSON.stringify(report); write(join(dir, "output/loop-report.json"), reportText); write(join(dir, "receipt.json"), { schemaVersion: 1, runId, requestId: "old", taskId: "legacy", projectRoot: root, inputDigest: sha(stable(input)), sourceStepSha256: sourceHash, sourceBindingSha256: input.sourceBindingSha256, status: "completed", progress: "legacy", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), reportSha256: sha(reportText), outputRelativePath: `.thermal/topology-studies/${runId}/output`, verification3d: "unverified" });
	const legacy = getTopologyStudy(root, runId); assert.equal(legacy.status, "completed", legacy.progress); assert.equal(legacy.candidate?.geometryId, cid); assert.equal(legacy.sourceCaseId, "source");
	write(join(dir, "settings.json"), { ...numeric, cellMm: 1, objective: "maxSurfaceC", limits: [{ quantity: "pressureDropPa", max: 50 }] }); assert.equal(getTopologyStudy(root, runId).status, "failed");
	assert.equal(validateTopologyStudySettings({ toolMm: 2, ribMm: 1, pressureDropLimitPa: 50 }).checkpointEvery, 10);
	console.log("PASS original v1 seven-setting receipt is readable without rewriting; altered historical settings rejected");
} finally { rmSync(root, { recursive: true, force: true }); }
