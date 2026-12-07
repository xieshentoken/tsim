/** Real stored Case -> independent source-bound CNC study -> strict full-order comparison.
 * Run only on isolated copies. A timeout/cancellation receipt is never positive acceptance.
 */
import assert from "node:assert/strict";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { homeLayout, ensureHome, openfoamPathProblem } from "../src/platform/home.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { prepareTopologyInput, topologyProjectFile } from "../src/engine/topology/case-input.ts";
import { projectGeometryDirectory, projectStepFile } from "../src/engine/cad/project-diagnostics.ts";
import { independentNativeTestProject } from "./lib/native-test-project.ts";
import { cancelTopologyStudy, getTopologyStudy, startTopologyStudy, topologyStudyInputDigest, type TopologyStudyInput } from "../src/engine/topology/study-runner.ts";
import { prepareTopologyValidation, TopologyValidationRunner } from "../src/engine/topology/validation-runner.ts";

const sourceRoot = resolve(import.meta.dirname, "..");
const sourceProject = process.env.THERMAL_SOURCE_PROJECT;
const caseId = process.env.THERMAL_SOURCE_CASE;
const outputProject = process.env.THERMAL_TEST_OUTPUT;
if (!sourceProject || !caseId || !outputProject || !process.env.THERMAL_HOME) throw new Error("Set THERMAL_SOURCE_PROJECT, THERMAL_SOURCE_CASE, THERMAL_TEST_OUTPUT and THERMAL_HOME.");
const original = realpathSync(sourceProject), project = independentNativeTestProject(sourceProject, outputProject);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,239}$/.test(caseId) || openfoamPathProblem(project)) throw new Error("Use a plain Case ID and an absolute output directory without whitespace.");
const mode = process.argv.includes("--expect-timeout") ? "timeout-negative" : "positive-required";
const budgetMs = Number(process.env.THERMAL_VALIDATION_BUDGET_MS ?? (mode === "timeout-negative" ? 5000 : 1800000));
if (!Number.isSafeInteger(budgetMs) || budgetMs < 100 || budgetMs > 3600000) throw new Error("Budget must be 100–3600000 ms.");
const home = homeLayout(process.env.THERMAL_HOME);
if (openfoamPathProblem(home.childHome)) throw new Error("OpenFOAM also requires a whitespace-free runtime child HOME; use an isolated /private/tmp home with the installed runtime linked in.");
ensureHome(home);
const geometry = findGeometryWorker(home), runtime = findRuntime(home);
if (!geometry || !runtime) throw new Error("Real Gmsh/OCP and OpenFOAM runtimes are required.");
mkdirSync(project, { recursive: true });
const metaFile = join(project, "cases", caseId, ".thermal/case.json");
const originalText = topologyProjectFile(original, `cases/${caseId}/.thermal/case.json`, 4 * 1024 * 1024).text;
const originalMeta = JSON.parse(originalText);
const originalStep = projectStepFile(original, originalMeta.spec.geometry.file);
const mesher = process.env.THERMAL_TEST_MESHER;
if (mesher && !["gmsh", "extruded"].includes(mesher)) throw new Error("The independent numerical recipe supports gmsh or extruded only.");
const frozenMeta = structuredClone(originalMeta);
if (mesher) frozenMeta.spec.mesh.mesher = mesher;
if (!existsSync(metaFile)) {
	const step = originalMeta.spec.geometry.file;
	if (originalMeta.spec.geometry.kind !== "cad" || typeof step !== "string" || isAbsolute(step) || step.split(/[\\/]/).some((p: string) => !p || p === "." || p === "..")) throw new Error("Source must identify a regular project-relative CAD file.");
	projectGeometryDirectory(project, `cases/${caseId}/.thermal`); if (dirname(step) !== ".") projectGeometryDirectory(project, dirname(step));
	writeFileSync(join(project, "source-case-original.json"), originalText, { flag: "wx" });
	writeFileSync(metaFile, JSON.stringify(frozenMeta, null, 2), { flag: "wx" }); copyFileSync(originalStep, join(project, step), constants.COPYFILE_EXCL);
	writeFileSync(join(project, "native-numerical-recipe.json"), JSON.stringify({ originalProject: original, originalCase: caseId, originalMesh: originalMeta.spec.mesh, pairedMesh: frozenMeta.spec.mesh, reason: mesher ? "Independent paired mesher repair; unchanged geometry, physical conditions and strict acceptance thresholds" : "Original mesh policy" }, null, 2), { flag: "wx" });
}
assert.deepEqual(JSON.parse(topologyProjectFile(project, `cases/${caseId}/.thermal/case.json`, 4 * 1024 * 1024).text), frozenMeta, "Frozen source must preserve original inputs except the declared paired numerical recipe");
projectStepFile(project, originalMeta.spec.geometry.file);
const engine = new LocalEngine({ projectDir: project, runtime, geometry, localModelBytes: async () => 0, calibrate: false, pollMs: 500 });
const source = await prepareTopologyInput(project, `case:${caseId}`);
const input: TopologyStudyInput = { taskId: "native-61-pin-comparison", sourceCaseId: source.caseId, sourceStepPath: source.sourceStepPath,
	sourceStepSha256: source.sourceStepSha256, sourceBindingSha256: source.bindingSha256, domainJob: source.job,
	settings: { toolMm: 2, ribMm: 1, pressureDropLimitPa: 300, cellMm: .5, maxIterations: 400, meshSizeMm: 1, exportCount: 1, sampleEvery: 10, checkpointEvery: 10 } };
let study = process.env.THERMAL_EXISTING_TOPOLOGY_RUN ? getTopologyStudy(project, process.env.THERMAL_EXISTING_TOPOLOGY_RUN)
	: startTopologyStudy({ projectRoot: project, input, requestId: `native-comparison-${Date.now()}`, confirmationDigest: topologyStudyInputDigest(input), homeRoot: home.root, sourceRoot });
console.log(JSON.stringify({ stage: "study", mode, project, runId: study.runId, sourceSha256: source.sourceStepSha256, dutyPoint: source.summary }));
const studyDeadline = Date.now() + 600000;
while (["queued", "running"].includes(study.status)) {
	if (Date.now() > studyDeadline) { cancelTopologyStudy(project, study.runId); throw new Error("2D study exceeded its independent 10-minute budget."); }
	await delay(1000); study = getTopologyStudy(project, study.runId);
}
assert.equal(study.status, "completed", JSON.stringify(study));
const prepared = await prepareTopologyValidation(engine, project, { taskId: study.taskId, topologyRunId: study.runId }, { homeRoot: home.root, sourceRoot });
assert.equal(prepared.cases.length, 2);
for (const item of prepared.cases) {
	assert.deepEqual(item.spec.materials, JSON.parse(readFileSync(metaFile, "utf8")).spec.materials);
	assert.deepEqual(item.spec.physics, JSON.parse(readFileSync(metaFile, "utf8")).spec.physics);
	assert.deepEqual(item.spec.boundaries.map(b => b.condition), JSON.parse(readFileSync(metaFile, "utf8")).spec.boundaries.map((b: any) => b.condition));
}
console.log(JSON.stringify({ stage: "validation", mode, validationId: prepared.id, budgetMs, acceptance: prepared.acceptance, caseIds: prepared.cases.map(c => c.id) }));
const runner = new TopologyValidationRunner(engine, project); runner.start(prepared, prepared.digest);
let timedOut = false;
const timer = setTimeout(() => { timedOut = true; void runner.cancel(prepared.id); }, budgetMs);
const result = await runner.wait(prepared.id); clearTimeout(timer);
const evidence = { mode, timedOut, positiveAcceptance: !timedOut && result.status === "completed" && result.results.every(r => r.state === "verified" && r.verificationPassed), result };
writeFileSync(join(project, `native-comparison-${mode}.json`), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ stage: "result", ...evidence }));
assert.equal(result.bestCandidateId, undefined, "Unknown comparison uncertainty cannot certify improvement");
if (mode === "timeout-negative") { assert.ok(timedOut); assert.equal(result.status, "cancelled"); assert.equal(evidence.positiveAcceptance, false); }
else { assert.equal(timedOut, false, "Positive acceptance exceeded its budget"); assert.equal(evidence.positiveAcceptance, true, "Both baseline and candidate must pass strict native mesh, convergence and conservation gates"); }
