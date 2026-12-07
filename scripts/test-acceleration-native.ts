/** Real serial OpenCFD v2512 CHT integration gate; no command or field fixtures. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { ensureHome, homeLayout, resolveHomeRoot } from "../src/platform/home.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { caseInputsHash } from "../src/app/main/simulation-workflow/execution-store.ts";
import { getAccelerationSettings, loadSnapshot, readStageCosts, setAccelerationSettings, writeJsonAtomic } from "../src/engine/acceleration/dataset.ts";
import { parseCellField } from "../src/engine/acceleration/foam-fields.ts";
import type { DatasetSnapshot, FieldName, InitializationPlan } from "../src/engine/acceleration/contracts.ts";

const home = homeLayout(resolveHomeRoot({ repoRoot: join(import.meta.dirname, "..") }));
ensureHome(home);
const native = findRuntime(home);
if (!native) { console.log("SKIP: OpenCFD v2512 is absent; no native acceleration acceptance was performed."); process.exit(0); }
const projectDir = resolve(process.argv[2] ?? join(home.projects, `acceleration-native-${randomUUID()}`));
if (existsSync(projectDir)) throw new Error("Choose a new native acceptance project directory; previous evidence is preserved.");
mkdirSync(join(projectDir, "qa"), { recursive: true });
const evidenceFile = join(projectDir, "qa", "native-acceleration.json");
const evidence: Record<string, unknown> = { schemaVersion: 1, status: "running", startedAt: new Date().toISOString(), projectDir,
	physics: "Real steady fluid/solid CHT, tutorial 02: graded block mesh with one empty width cell (2D extrusion), serial CPU; this is not 3D cold-plate validation.",
	convergenceCriteria: { temperatureChangeK: 1e-5, maxResidual: 1e-3, windowIterations: 100, residualBasis: "Existing production engine threshold, not a new engineering-improvement gate" },
	claims: { realSolver: true, gpuTested: false, threeDimensionalColdPlateValidated: false, generalSpeedupEstablished: false }, cases: [] };
const commands: Array<{ command: string; caseDir: string }> = [];
const runtime: RuntimeAdapter = { description: native.description,
	run(command, options) { commands.push({ command, caseDir: options.cwd }); return native.run(command, options); },
	start(command, options) { commands.push({ command, caseDir: options.cwd }); assert.equal(command, "chtMultiRegionSimpleFoam", "This acceptance is serial and must not invoke MPI."); return native.start(command, options); } };
const engine = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0, calibrate: false, pollMs: 250,
	convergence: { temperatureChangeK: 1e-5, maxResidual: 1e-3, windowIterations: 100 } });
const writeEvidence = () => writeJsonAtomic(evidenceFile, { ...evidence, commands });
let active: string | undefined;

try {
	writeEvidence();
	const identity = await runtime.run("chtMultiRegionSimpleFoam -help", { cwd: projectDir, logFile: join(projectDir, "qa", "runtime-identity.log"), signal: AbortSignal.timeout(30_000) });
	assert.equal(identity.code, 0, identity.output); assert.match(identity.output, /2512/, "This acceptance requires the declared v2512 runtime.");
	evidence.runtime = { description: native.description, identity: identity.output };
	const spec = JSON.parse(readFileSync(join(import.meta.dirname, "../tutorials/02-heated-plate/spec.json"), "utf8")) as SimulationSpec;
	spec.execution = { cores: 1 }; spec.mesh.resolution = "medium";
	assert.deepEqual(validateSpec(spec).filter(x => x.level === "error"), []);
	setAccelerationSettings(projectDir, { ...getAccelerationSettings(projectDir), reuseMeshes: true, archiveOnVerify: false });
	const fresh = await solve("fresh", spec, { kind: "fresh" });
	const first = await engine.captureSnapshot(fresh.runId, { trajectoryId: "native-reference" });
	assert.equal(first.eligibleForTraining, true, "The source must pass every physical check before it can seed a warm run.");
	const source = (await loadSnapshot(projectDir, first.id)).snapshot;
	const warm = await solve("same-mesh-history", spec, { kind: "history", snapshotId: first.id });
	assert.equal(warm.initialization.applied, "same-mesh"); assert.equal(warm.initialization.accepted, true);
	assert.ok(existsSync(join(warm.caseDir, ".thermal", "mesh-reuse.json")), "The second Case must exercise the content-checked mesh cache.");
	assert.equal(commands.filter(c => c.caseDir === warm.caseDir && /^(blockMesh|splitMeshRegions)\b/.test(c.command)).length, 0);
	assert.ok(commands.some(c => c.caseDir === warm.caseDir && c.command.startsWith("checkMesh ")), "A cached mesh must still be checked by OpenFOAM.");
	const second = await engine.captureSnapshot(warm.runId, { trajectoryId: "native-warm" });
	assert.equal(second.eligibleForTraining, true);
	const result = (await loadSnapshot(projectDir, second.id)).snapshot;
	const agreement = compareFields(source, result);
	evidence.agreement = agreement;
	assert.ok(agreement.temperatureMaxAbsK <= 0.05, JSON.stringify(agreement));
	assert.ok(agreement.velocityRelativeL2 <= 0.01, JSON.stringify(agreement));
	assert.ok(agreement.pressureMaxAbsPa <= 0.05, JSON.stringify(agreement));
	assert.equal((await loadSnapshot(projectDir, first.id)).summary.snapshotSha256, first.snapshotSha256, "The first archive must stay immutable after another run.");
	console.log(`PASS native fresh/warm final-field agreement: ${JSON.stringify(agreement)}`);

	// A separate new target has changed inlet T/U and pressure. Only its initial guess is supplied;
	// compare every target boundary stanza before/after, including target patch seed substitution.
	const changed = structuredClone(spec);
	for (const boundary of changed.boundaries) {
		if (boundary.condition.kind === "inlet") { boundary.condition.temperatureC = 30; boundary.condition.flow = { kind: "velocity", mPerS: 1.1 }; }
		if (boundary.condition.kind === "outlet") boundary.condition.gaugePressurePa = 25;
	}
	const next = await engine.generateCase(changed, { caseKey: randomUUID(), skipCalibration: true, strictMesh: true });
	const nextMesh = await engine.mesh(next.caseDir, AbortSignal.timeout(120_000), undefined, { strictMesh: true }); assert.ok(nextMesh.checkMeshPassed, nextMesh.problems.join("; "));
	const boundaryBefore = new Map<string, string>();
	for (const region of nextMesh.regions) for (const name of (region.kind === "fluid" ? ["T", "U", "p", "p_rgh"] : ["T"]) as FieldName[]) {
		const path = join(next.caseDir, "0", region.name, name), text = readFileSync(path, "utf8");
		const uniform = /\binternalField\s+(uniform\s+[^;]+);/.exec(text)?.[1]; assert.ok(uniform);
		boundaryBefore.set(path, text.slice(text.indexOf("boundaryField")).replace(/\$internalField\b/g, uniform));
	}
	const nextInit = await engine.prepareInitialization(next.caseDir, { kind: "history", snapshotId: first.id }); assert.ok(nextInit.accepted, nextInit.reasons.join("; "));
	for (const [path, expected] of boundaryBefore) assert.equal(readFileSync(path, "utf8").split("boundaryField")[1], expected.split("boundaryField")[1], `Target boundary changed: ${path}`);
	const fluid = nextMesh.regions.find(r => r.kind === "fluid")!;
	const newP = parseCellField(readFileSync(join(next.caseDir, "0", fluid.name, "p"), "utf8"), "p", fluid.cells).values;
	const oldP = source.regions.find(r => r.name === fluid.name)!.fields.p!.values;
	assert.ok(newP.every((p, i) => Math.abs(p - oldP[i] - 25) < 1e-8));
	evidence.newBoundaries = { retained: true, inletTemperatureC: 30, inletVelocityMPerS: 1.1, outletGaugePressurePa: 25, initialization: nextInit, caseDir: next.caseDir, solverExecuted: false };
	evidence.snapshots = [first, second]; evidence.wallTimesMs = { fresh: fresh.elapsedMs, warm: warm.elapsedMs };
	evidence.status = "passed"; evidence.finishedAt = new Date().toISOString(); writeEvidence();
	console.log("PASS new target T/U/p boundary definitions retained, pressure offset applied, normal PDE correction still required for this changed-BC target.");
	console.log(`Real native acceleration acceptance passed. Evidence: ${evidenceFile}`);
} catch (error) {
	if (active) await engine.stopRun(active).catch(() => undefined);
	evidence.status = "failed"; evidence.error = error instanceof Error ? error.stack : String(error); evidence.finishedAt = new Date().toISOString(); writeEvidence();
	console.error(`FAIL native acceleration acceptance. Evidence: ${evidenceFile}`); throw error;
}

async function solve(label: string, spec: SimulationSpec, plan: InitializationPlan) {
	const started = performance.now(); console.log(`NATIVE ${label}: generating and checking the Case`);
	const { caseDir } = await engine.generateCase(spec, { caseKey: randomUUID(), skipCalibration: true, strictMesh: true });
	const mesh = await engine.mesh(caseDir, AbortSignal.timeout(120_000), undefined, { strictMesh: true }); assert.ok(mesh.checkMeshPassed, mesh.problems.join("; "));
	const initialization = await engine.prepareInitialization(caseDir, plan); assert.ok(initialization.accepted, initialization.reasons.join("; "));
	const inputHash = await caseInputsHash(caseDir);
	console.log(`NATIVE ${label}: ${mesh.cells} cells in ${mesh.regions.length} regions, starting real solver`);
	const runId = active = await engine.startRun(caseDir);
	let timedOut = false;
	const timer = setTimeout(() => { timedOut = true; void engine.stopRun(runId); }, 300_000);
	const progress = setInterval(() => { void engine.runStatus(runId).then(s => console.log(`NATIVE ${label}: iteration ${s.iteration}, ${s.state}`)); }, 15_000);
	let status;
	try { status = await engine.waitForRun(runId); } finally { clearTimeout(timer); clearInterval(progress); active = undefined; }
	const checks = await engine.verify(runId), metrics = await engine.metrics(runId, ["maxTemperature", "pressureDrop", "heatTransferCoefficient"]);
	const entry = { label, caseDir, runId, mesh, initialization, status, checks, metrics, elapsedMs: performance.now() - started, costs: readStageCosts(caseDir), inputHash };
	(evidence.cases as unknown[]).push(entry); writeEvidence();
	console.log(`NATIVE ${label}: ${status.state}, ${status.iteration} iterations; ${checks.map(c => `${c.name}=${c.status}`).join(", ")}`);
	assert.ok(!timedOut, "Native acceptance timed out; a stopped run is not a pass."); assert.equal(status.state, "converged", status.logTail.join("\n"));
	assert.ok(checks.every(c => c.status === "pass" || c.status === "notApplicable"), JSON.stringify(checks));
	assert.equal(await caseInputsHash(caseDir), inputHash, "The solver must not mutate its sealed initial inputs.");
	assert.match(readFileSync(join(caseDir, "log.solver"), "utf8"), /OPENFOAM=2512|version=v2512/);
	return entry;
}

function compareFields(a: DatasetSnapshot, b: DatasetSnapshot) {
	assert.equal(a.provenance.meshHash, b.provenance.meshHash);
	let temperatureMaxAbsK = 0, velocityDifference2 = 0, velocityScale2 = 0, pressureMaxAbsPa = 0;
	for (const region of a.regions) {
		const other = b.regions.find(r => r.name === region.name)!; assert.equal(other.cellCount, region.cellCount);
		for (let i = 0; i < region.cellCount; i++) {
			temperatureMaxAbsK = Math.max(temperatureMaxAbsK, Math.abs(region.fields.T!.values[i] - other.fields.T!.values[i]));
			if (region.kind === "fluid") {
				pressureMaxAbsPa = Math.max(pressureMaxAbsPa, Math.abs(region.fields.p!.values[i] - other.fields.p!.values[i]));
				for (let c = 0; c < 3; c++) { const x = region.fields.U!.values[3 * i + c], y = other.fields.U!.values[3 * i + c]; velocityDifference2 += (x - y) ** 2 * region.volumesM3[i]; velocityScale2 += x * x * region.volumesM3[i]; }
			}
		}
	}
	return { temperatureMaxAbsK, velocityRelativeL2: Math.sqrt(velocityDifference2 / Math.max(velocityScale2, 1e-30)), pressureMaxAbsPa };
}
