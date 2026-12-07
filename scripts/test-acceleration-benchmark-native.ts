/** Three real paired CPU runs through the shipped controller. No mocked solver or field data. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { ensureHome, homeLayout, resolveHomeRoot } from "../src/platform/home.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { caseInputsHash } from "../src/app/main/simulation-workflow/execution-store.ts";
import { runAccelerationBenchmark, type AccelerationBenchmark } from "../src/engine/acceleration/benchmark.ts";
import { getAccelerationSettings, listSnapshots, loadSnapshot, setAccelerationSettings, writeJsonAtomic } from "../src/engine/acceleration/dataset.ts";
import { validateSpec } from "../src/spec/validate.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const home = homeLayout(resolveHomeRoot({ repoRoot: join(import.meta.dirname, "..") }));
ensureHome(home);
const native = findRuntime(home);
if (!native) { console.log("SKIP: no OpenCFD v2512 runtime; no real benchmark was performed."); process.exit(0); }
const projectDir = resolve(process.argv[2] ?? join(home.projects, `acceleration-benchmark-native-${randomUUID()}`));
if (existsSync(projectDir)) throw new Error("Choose a new benchmark project directory; failed and previous evidence must be preserved.");
mkdirSync(join(projectDir, "qa"), { recursive: true });
const evidenceFile = join(projectDir, "qa", "native-benchmark-acceptance.json");
const commands: Array<{ kind: "run" | "start"; command: string; caseDir: string }> = [];
const runtime: RuntimeAdapter = { description: native.description,
	run(command, options) { commands.push({ kind: "run", command, caseDir: options.cwd }); return native.run(command, options); },
	start(command, options) { assert.equal(command, "chtMultiRegionSimpleFoam", "Serial steady CPU solver only."); commands.push({ kind: "start", command, caseDir: options.cwd }); return native.start(command, options); } };
const criteria = { temperatureChangeK: 1e-5, maxResidual: 1e-3, windowIterations: 100 };
const engine = new LocalEngine({ projectDir, runtime, localModelBytes: async () => 0, calibrate: false, pollMs: 250, convergence: criteria });
const evidence: Record<string, unknown> = { schemaVersion: 1, status: "running", startedAt: new Date().toISOString(), projectDir,
	convergenceCriteria: criteria, policies: { realSolver: true, cores: 1, meshReuse: false, archiveOnVerify: false, archiveEveryArm: true, launchInputSealRequired: true, identicalSpecEveryRun: true, trainingMs: 0, repeats: 3 },
	scope: "Tutorial 02, 6100 cells, two-region steady fluid/solid CHT with one empty width cell (2D extrusion), identical operating conditions in all six runs. Only existing same-mesh historical initial fields are evaluated; no model training, GPU, cross-geometry or 3D cold-plate performance claim.",
	timingDefinition: "Each controller total includes generation, mesh/checks, initialization, solver completion, physical verification, metrics and immutable capture. The external controller wall time additionally includes final record persistence and progress reporting." };
const save = () => writeJsonAtomic(evidenceFile, { ...evidence, commands });

try {
	save();
	const identity = await runtime.run("chtMultiRegionSimpleFoam -help", { cwd: projectDir, logFile: join(projectDir, "qa/runtime-identity.log"), signal: AbortSignal.timeout(30_000) });
	assert.equal(identity.code, 0, identity.output); assert.match(identity.output, /2512/);
	evidence.runtime = { description: native.description, identity: identity.output };
	const spec = JSON.parse(readFileSync(join(import.meta.dirname, "../tutorials/02-heated-plate/spec.json"), "utf8")) as SimulationSpec;
	spec.execution = { cores: 1 }; spec.mesh.resolution = "medium";
	assert.deepEqual(validateSpec(spec).filter(x => x.level === "error"), []);
	setAccelerationSettings(projectDir, { ...getAccelerationSettings(projectDir), reuseMeshes: false, archiveOnVerify: false, initialization: { kind: "fresh" } });
	const completed = new Set<string>();
	let announced = "";
	const start = performance.now();
	const record = await runAccelerationBenchmark(engine, projectDir, { taskId: "native-history-benchmark", spec,
		initialization: { kind: "history", allowMapping: false }, repeats: 3, temperatureK: 0.05, pressurePercent: 1, trainingMs: 0 },
		{ signal: AbortSignal.timeout(10 * 60_000), pollMs: 100, onProgress(progress: AccelerationBenchmark) {
			evidence.benchmark = progress; save();
			const last = progress.runs.at(-1); if (!last) return;
			const label = `pair ${last.pair + 1} ${last.arm}`;
			if (announced !== label) { announced = label; console.log(`NATIVE BENCHMARK ${label}: starting new isolated Case`); }
			if (last.totalMs > 0 && !completed.has(label)) { completed.add(label); console.log(`NATIVE BENCHMARK ${label}: ${last.state}, ${last.iterations} iterations, ${(last.totalMs / 1000).toFixed(3)} s including capture ${(last.costsMs.archive / 1000).toFixed(3)} s`); }
		} });
	const controllerWallMs = performance.now() - start;
	evidence.benchmark = record;
	evidence.benchmarkFile = join(projectDir, ".thermal/acceleration/benchmarks", `${record.id}.json`);
	const first = record.runs.find(r => r.pair === 0 && r.arm === "fresh")!;
	const saving = record.result?.savedMsPerSolve;
	evidence.historyBootstrap = { firstFreshIncludedInPairedResults: true, fullReferenceBuildMs: first.totalMs,
		captureOnlyMs: first.costsMs.archive, sourceSnapshotId: record.runs.find(r => r.pair === 0 && r.arm === "accelerated")?.initialization?.sourceSnapshotId,
		modelTrainingMs: 0, note: "The first fresh run builds the historical reference. Its full cost and archive cost are shown here without adding the same measured run twice to total benchmark expenditure. Subsequent arms use this fixed reference.",
		...(saving && saving > 0 ? { conservativeAdditionalWarmSolvesToRecoverFullReferenceBuild: Math.ceil(first.totalMs / saving) } : {}) };
	evidence.executionCost = { controllerWallMs, sumOfRunTotalsMs: record.runs.reduce((sum, r) => sum + r.totalMs, 0),
		totalCaptureMs: record.runs.reduce((sum, r) => sum + (r.costsMs.archive ?? 0), 0) };
	save();
	assert.equal(record.status, "completed", JSON.stringify(record.result)); assert.equal(record.runs.length, 6);
	assert.equal(record.result?.accepted, true, JSON.stringify(record.result)); assert.equal(record.result?.comparablePairs, 3);
	assert.equal(record.result?.trainingMs, 0);
	assert.deepEqual(record.runs.map(r => r.arm), ["fresh", "accelerated", "accelerated", "fresh", "fresh", "accelerated"]);
	assert.equal(new Set(record.runs.map(r => r.caseDir)).size, 6);
	assert.equal(commands.filter(c => c.kind === "start").length, 6);
	for (const row of record.runs) {
		assert.equal(row.state, "converged", row.problems.join("; "));
		assert.equal(row.problems.length, 0); assert.ok(row.checks?.every(c => c.status === "pass" || c.status === "notApplicable"));
		assert.ok(["generate", "mesh", "initialization", "solver", "verify", "metrics", "archive"].every(name => Number.isFinite(row.costsMs[name]) && row.costsMs[name] > 0));
		assert.ok(row.totalMs >= Object.values(row.costsMs).reduce((sum, value) => sum + value, 0), "Total time must include capture and every measured stage.");
		assert.ok(commands.some(c => c.caseDir === row.caseDir && c.command === "blockMesh"));
		assert.ok(commands.some(c => c.caseDir === row.caseDir && c.command.startsWith("checkMesh ")));
		assert.equal(existsSync(join(row.caseDir!, ".thermal/mesh-reuse.json")), false);
		assert.equal(row.initialization?.accepted, true); assert.equal(row.initialization?.applied, row.arm === "fresh" ? "fresh" : "same-mesh");
		assert.match(readFileSync(join(row.caseDir!, "log.solver"), "utf8"), /OPENFOAM=2512|version=v2512/);
	}
	const snapshots = await listSnapshots(projectDir); assert.equal(snapshots.length, 6);
	const meshHashes = new Set<string>();
	for (const row of record.runs) {
		const archived = snapshots.find(s => s.runId === row.runId && s.caseId === basename(row.caseDir!)); assert.ok(archived?.eligibleForTraining);
		const { snapshot } = await loadSnapshot(projectDir, archived.id);
		assert.equal(snapshot.provenance.iteration, row.iterations); assert.equal(snapshot.regions.reduce((n, r) => n + r.cellCount, 0), 6100);
		const seal = JSON.parse(readFileSync(join(row.caseDir!, ".thermal/run-inputs.json"), "utf8"));
		assert.equal(seal.schemaVersion, 1); assert.equal(seal.runId, row.runId);
		assert.equal(seal.inputsHash, await caseInputsHash(row.caseDir!), "Actual solver completion must preserve its launch input identity.");
		assert.equal(snapshot.provenance.caseInputsHash, seal.inputsHash, "Archived numerical truth must bind to the pre-launch inputs.");
		meshHashes.add(snapshot.provenance.meshHash);
	}
	assert.equal(meshHashes.size, 1); evidence.snapshotSummaries = snapshots;
	evidence.status = "passed"; evidence.finishedAt = new Date().toISOString(); save();
	console.log(`PASS real three-pair controller integration: ${JSON.stringify(record.result)}`);
	console.log(`Evidence: ${evidenceFile}`);
} catch (error) {
	evidence.status = "failed"; evidence.finishedAt = new Date().toISOString(); evidence.error = error instanceof Error ? error.stack : String(error); save();
	console.error(`FAIL native controller benchmark; evidence retained: ${evidenceFile}`); throw error;
}
