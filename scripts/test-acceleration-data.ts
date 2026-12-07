/** Offline contract/geometry/I/O tests only. Synthetic fields are NOT CFD validation. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import { caseInputsHash } from "../src/app/main/simulation-workflow/execution-store.ts";
import { captureSnapshot, exportTrainingDataset, getAccelerationSettings, inferenceTarget, listSnapshots, loadSnapshot, setAccelerationSettings, sha256, valueHash, writeJsonAtomic } from "../src/engine/acceleration/dataset.ts";
import { FIELD_DIMENSIONS, validateSnapshot, type FieldName } from "../src/engine/acceleration/contracts.ts";
import { parseCellField, readRegionGeometry, replaceInternalField } from "../src/engine/acceleration/foam-fields.ts";
import { prepareInitialization } from "../src/engine/acceleration/initialization.ts";
import { applyMeshCache, loadMeshCache, meshReuseKey, saveMeshCache, validateReusedMesh } from "../src/engine/acceleration/mesh-cache.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "thermal-acceleration-test-"));
let checks = 0;
const ok = (name: string) => { checks++; console.log(`PASS ${name}`); };
const put = (path: string, value: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const header = (name: string, cls: string) => `FoamFile\n{ version 2.0; format ascii; class ${cls}; object ${name}; }\n`;
function field(name: FieldName, values: number[] | number) {
	const count = Array.isArray(values) ? values.length / (name === "U" ? 3 : 1) : 0;
	const internal = typeof values === "number" ? `uniform ${name === "U" ? `( ${values} 0 0 )` : values}` : `nonuniform List<${name === "U" ? "vector" : "scalar"}>\n${count}\n(\n${name === "U" ? Array.from({ length: count }, (_, i) => `(${values.slice(3 * i, 3 * i + 3).join(" ")})`).join("\n") : values.join("\n")}\n)`;
	return header(name, name === "U" ? "volVectorField" : "volScalarField") + `dimensions ${FIELD_DIMENSIONS[name]};\ninternalField ${internal};\nboundaryField\n{ wall { type ${name === "T" ? "zeroGradient" : "calculated"}; value $internalField; } }\n`;
}
function cubeMesh(dir: string, n: number) {
	const points: number[][] = [], index = (i: number, j: number, k: number) => i * 4 + j * 2 + k;
	for (let i = 0; i <= n; i++) for (let j = 0; j <= 1; j++) for (let k = 0; k <= 1; k++) points.push([i * 0.03 / n, j * 0.01, k * 0.005]);
	const faces: number[][] = [], owner: number[] = [], neighbour: number[] = [];
	const add = (f: number[], o: number, next?: number) => { faces.push(f); owner.push(o); if (next !== undefined) neighbour.push(next); };
	const xp = (i: number) => [index(i, 0, 0), index(i, 1, 0), index(i, 1, 1), index(i, 0, 1)];
	for (let i = 1; i < n; i++) add(xp(i), i - 1, i);
	const boundaryStart = faces.length;
	add(xp(0).reverse(), 0); add(xp(n), n - 1);
	for (let i = 0; i < n; i++) {
		add([index(i, 0, 0), index(i + 1, 0, 0), index(i + 1, 0, 1), index(i, 0, 1)], i);
		add([index(i, 1, 0), index(i, 1, 1), index(i + 1, 1, 1), index(i + 1, 1, 0)], i);
		add([index(i, 0, 0), index(i, 1, 0), index(i + 1, 1, 0), index(i + 1, 0, 0)], i);
		add([index(i, 0, 1), index(i + 1, 0, 1), index(i + 1, 1, 1), index(i, 1, 1)], i);
	}
	put(join(dir, "points"), header("points", "vectorField") + `${points.length}\n(\n${points.map(p => `(${p.join(" ")})`).join("\n")}\n)\n`);
	put(join(dir, "faces"), header("faces", "faceList") + `${faces.length}\n(\n${faces.map(f => `${f.length}(${f.join(" ")})`).join("\n")}\n)\n`);
	for (const [name, data] of [["owner", owner], ["neighbour", neighbour]] as const) put(join(dir, name), header(name, "labelList") + `${data.length}\n(\n${data.join("\n")}\n)\n`);
	put(join(dir, "boundary"), header("boundary", "polyBoundaryMesh") + `1\n( wall { type wall; nFaces ${faces.length - boundaryStart}; startFace ${boundaryStart}; } )\n`);
}
async function makeCase(name: string, n: number, solved: boolean, power = 10) {
	const dir = join(root, "cases", name); mkdirSync(join(dir, "system"), { recursive: true });
	const spec = {
		schemaVersion: "0.1", title: "Synthetic data contract fixture, not CFD reference", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "plateInChannel", plate: { id: "plate", material: "al", lengthMm: 30, thicknessMm: 1 }, fluid: { id: "fluid", material: "water" }, widthMm: 10, channelHeightMm: 5, upstreamMm: 0, downstreamMm: 1 },
		materials: { water: { kind: "fluid", name: "Water", preset: "water" } }, heatSources: [{ body: "fluid", powerW: power }], boundaries: [], interfaces: [],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "auto", resolution: "coarse", maxCells: 100, boundaryLayers: false }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
	} as unknown as SimulationSpec;
	const meta = { spec, plan: { mesher: "blockMesh", cells: n, regions: [{ name: "fluid", kind: "fluid", material: "water", cells: n, patches: ["wall"] }], interfaces: [], patchTypes: { wall: "wall" } }, monitors: {}, maxIterations: 100 } as unknown as CaseMeta;
	cubeMesh(join(dir, "constant", "fluid", "polyMesh"), n);
	writeJsonAtomic(join(dir, ".thermal", "case.json"), meta);
	writeJsonAtomic(join(dir, ".thermal", "mesh.json"), { cells: n, regions: [{ name: "fluid", kind: "fluid", cells: n }], checkMeshPassed: true, problems: [] });
	for (const name of ["T", "U", "p", "p_rgh"] as const) {
		put(join(dir, "0.orig", "fluid", name), field(name, name === "T" ? 298.15 : name === "U" ? 0.1 : 101325));
		if (solved) put(join(dir, "100", "fluid", name), field(name, name === "T" ? Array.from({ length: n }, (_, i) => 310 + (power - 10) + 20 * i / Math.max(1, n - 1)) : name === "U" ? Array.from({ length: 3 * n }, (_, i) => i % 3 === 0 ? 0.2 : 0) : Array.from({ length: n }, (_, i) => 101325 + i)));
	}
	cpSync(join(dir, "0.orig"), join(dir, "0"), { recursive: true });
	if (solved) {
		writeJsonAtomic(join(dir, ".thermal", "run.json"), { runId: `${name}@100`, state: "converged", iterations: 100 }); put(join(dir, "log.solver"), "OpenFOAM synthetic unit-test fixture only\nTime = 100\nEnd\n");
		writeJsonAtomic(join(dir, ".thermal", "run-inputs.json"), { schemaVersion: 1, runId: `${name}@100`, inputsHash: await caseInputsHash(dir), sealedAt: new Date().toISOString() });
	}
	return { dir, spec, meta, runId: `${name}@100` };
}
const verified = ["Converged", "Mesh quality", "Energy balance"].map(name => ({ name, status: "pass" as const, detail: "Synthetic contract fixture; not a real CFD validation." }));
try {
	const source = await makeCase("source", 2, true), target = await makeCase("target", 2, false);
	const geometry = await readRegionGeometry(source.dir, { name: "fluid", kind: "fluid", cells: 2 }, 100);
	assert.ok(Math.abs(geometry.volumesM3[0] - 0.03 * 0.01 * 0.005 / 2) < 1e-18);
	assert.ok(Math.abs(geometry.centersM[0] - 0.0075) < 1e-15 && Math.abs(geometry.centersM[3] - 0.0225) < 1e-15);
	ok("oriented polyhedron volumes and centroids match exact rectangular cells");
	const supplied = { components: 1 as const, dimensions: FIELD_DIMENSIONS.T, values: [310, 330] };
	const replaced = replaceInternalField(field("T", 298.15), "T", supplied, 2);
	assert.deepEqual(parseCellField(replaced, "T", 2).values, [310, 330]); assert.match(replaced, /type zeroGradient/); assert.match(replaced, /value uniform 298.15/); assert.ok(!replaced.includes("$internalField"));
	assert.throws(() => parseCellField(field("p", 101325).replace(FIELD_DIMENSIONS.p, FIELD_DIMENSIONS.T), "p", 2), /dimensions/);
	ok("field count/units validated and target boundary types and uniform patch seeds preserved");
	const a = await captureSnapshot(root, source.dir, source.runId, verified, { trajectoryId: "trajectory-a" });
	await assert.rejects(captureSnapshot(root, source.dir, source.runId, verified, { parameters: { "/heatSources/0/powerW": 999 } }), /must exactly match/);
	await assert.rejects(captureSnapshot(root, source.dir, source.runId, verified, { trajectoryId: "relabelled" }), /already archived/);
	assert.equal((await captureSnapshot(root, source.dir, source.runId, verified, { trajectoryId: "trajectory-a", parameters: { "/heatSources/0/powerW": 10 } })).id, a.id);
	const frozen = (await loadSnapshot(root, a.id)).snapshot; validateSnapshot(frozen); assert.equal(frozen.provenance.timeKind, "steady"); assert.equal(frozen.provenance.iteration, 100);
	assert.deepEqual(frozen.regions[0].fields.T!.values, [310, 330]); assert.equal((await listSnapshots(root)).length, 1);
	const launchSeal = JSON.parse(readFileSync(join(source.dir, ".thermal/run-inputs.json"), "utf8"));
	assert.equal(launchSeal.inputsHash, await caseInputsHash(source.dir)); assert.equal(launchSeal.inputsHash, frozen.provenance.caseInputsHash);
	ok("immutable complete cell-field archive captures digests, quality and steady-index semantics");
	const unsealed = await makeCase("legacy-no-seal", 2, true); rmSync(join(unsealed.dir, ".thermal/run-inputs.json"));
	await assert.rejects(captureSnapshot(root, unsealed.dir, unsealed.runId, verified), /no pre-launch input seal/); assert.ok(existsSync(join(unsealed.dir, "100/fluid/T")));
	ok("legacy completed results remain intact but cannot be newly archived as training truth without a launch seal");
	const changedInputs = await makeCase("changed-inputs", 2, true);
	const targetT = join(changedInputs.dir, "0/fluid/T"); writeFileSync(targetT, readFileSync(targetT, "utf8").replace("type zeroGradient", "type fixedValue"));
	await assert.rejects(captureSnapshot(root, changedInputs.dir, changedInputs.runId, verified), /inputs changed after the solver launch/);
	ok("changed boundary inputs cannot be paired with a previous solver output");
	writeFileSync(join(source.dir, "100/fluid/T"), field("T", [315, 335]));
	const changedSource = await captureSnapshot(root, source.dir, source.runId, verified, { trajectoryId: "trajectory-a" }); assert.notEqual(changedSource.id, a.id);
	assert.deepEqual((await loadSnapshot(root, a.id)).snapshot.regions[0].fields.T!.values, [310, 330]);
	ok("changed working fields create another identity without changing an earlier archived sample");
	const incomplete = await makeCase("incomplete", 2, true); mkdirSync(join(incomplete.dir, "101", "fluid"), { recursive: true });
	await assert.rejects(captureSnapshot(root, incomplete.dir, incomplete.runId, verified), /newest solver time is incomplete/);
	rmSync(join(incomplete.dir, "101"), { recursive: true }); writeJsonAtomic(join(incomplete.dir, ".thermal/run.json"), { runId: incomplete.runId, state: "converged", iterations: 101 });
	await assert.rejects(captureSnapshot(root, incomplete.dir, incomplete.runId, verified), /last monitored/);
	ok("an incomplete or stale final time never backfills a training label from older fields");
	const warm = await prepareInitialization(root, target.dir, { kind: "history", snapshotId: a.id });
	assert.equal(warm.applied, "same-mesh"); assert.equal(warm.accepted, true);
	assert.deepEqual(parseCellField(readFileSync(join(target.dir, "0/fluid/T"), "utf8"), "T", 2).values, [310, 330]);
	assert.deepEqual(parseCellField(readFileSync(join(target.dir, "0/fluid/p_rgh"), "utf8"), "p_rgh", 2).values, [101325, 101326]);
	assert.ok(!existsSync(join(target.dir, "0/fluid/phi")));
	ok("history warm start applies cell fields and rebuilds p_rgh without copying stale phi");
	const fallback = await prepareInitialization(root, target.dir, { kind: "history", snapshotId: "missing" });
	assert.equal(fallback.applied, "fresh"); assert.equal(fallback.accepted, false); assert.deepEqual(parseCellField(readFileSync(join(target.dir, "0/fluid/T"), "utf8"), "T", 2).values, [298.15, 298.15]);
	ok("a failed second warm preparation restores standard fields rather than the previous guess");
	const refined = await makeCase("refined", 4, false), mapped = await prepareInitialization(root, refined.dir, { kind: "history", snapshotId: a.id, allowMapping: true });
	assert.equal(mapped.applied, "mapped"); assert.ok(mapped.accepted && mapped.mapping!.maxDistanceInCellWidths <= 3); const mappedT = parseCellField(readFileSync(join(refined.dir, "0/fluid/T"), "utf8"), "T", 4).values;
	assert.ok(Math.abs(mappedT.reduce((x, y) => x + y, 0) / 4 - 320) < 1e-10);
	ok("cross-mesh region IDW passes coverage/volume gates and preserves volume-mean temperature");
	const shifted = await makeCase("shifted", 4, false); const points = join(shifted.dir, "constant/fluid/polyMesh/points"); const shiftedText = readFileSync(points, "utf8").replace(/\(([-\d.e]+) ([-\d.e]+) ([-\d.e]+)\)/g, (_, x, y, z) => `(${Number(x) + 10} ${y} ${z})`); writeFileSync(points, shiftedText);
	const rejected = await prepareInitialization(root, shifted.dir, { kind: "history", snapshotId: a.id, allowMapping: true }); assert.ok(!rejected.accepted); assert.match(rejected.reasons.join(" "), /coverage/);
	ok("mapping refuses cells outside source coverage");
	const hash = await caseInputsHash(target.dir); writeJsonAtomic(join(root, ".thermal/simulation-workflow/test/execution.json"), { caseName: basenameSafe(target.dir), stage: "mesh_ready" });
	await assert.rejects(prepareInitialization(root, target.dir, { kind: "fresh" }), /sealed/); assert.equal(await caseInputsHash(target.dir), hash);
	ok("initialisation cannot mutate a sealed workflow Case");
	const transient = await makeCase("transient", 2, false); transient.meta.spec.physics.time = { kind: "transient", endTimeS: 1, writeEveryS: 0.1 }; writeJsonAtomic(join(transient.dir, ".thermal/case.json"), transient.meta);
	assert.equal((await prepareInitialization(root, transient.dir, { kind: "history", snapshotId: a.id })).accepted, false);
	ok("transient physical initial conditions are protected");
	const warningCase = await makeCase("warning", 2, true), warning = await captureSnapshot(root, warningCase.dir, warningCase.runId, [...verified, { name: "Flow", status: "warning", detail: "Synthetic warning" }]); assert.equal(warning.eligibleForTraining, false);
	ok("warnings remain visible and cannot be promoted to reference labels");
	const stoppedCase = await makeCase("stopped", 2, true); writeJsonAtomic(join(stoppedCase.dir, ".thermal/run.json"), { runId: stoppedCase.runId, state: "stopped", iterations: 100 });
	const stopped = await captureSnapshot(root, stoppedCase.dir, stoppedCase.runId, verified); assert.equal(stopped.eligibleForTraining, false); assert.equal(stopped.grade, "rejected");
	ok("stopped runs can be archived for audit but cannot become reference labels");
	const topologyCase = await makeCase("topology-quality", 2, true);
	writeJsonAtomic(join(topologyCase.dir, ".thermal/topology-quality.json"), { schemaVersion: 1, runId: topologyCase.runId, checks: [{ name: "Topology mass conservation", status: "fail", detail: "Synthetic failed stricter physical gate" }] });
	const topology = await captureSnapshot(root, topologyCase.dir, topologyCase.runId, verified); assert.equal(topology.eligibleForTraining, false); assert.equal(topology.grade, "rejected");
	assert.ok((await loadSnapshot(root, topology.id)).snapshot.quality.checks.some(c => c.name === "Topology mass conservation" && c.status === "fail"));
	ok("stricter topology physical gates are archived and cannot be bypassed by generic solver verification");
	const duplicateCase = await makeCase("duplicate-labels", 2, true), duplicate = await captureSnapshot(root, duplicateCase.dir, duplicateCase.runId, verified, { trajectoryId: "duplicate-trajectory" });
	await assert.rejects(exportTrainingDataset(root, { snapshotIds: [a.id, duplicate.id], validationTrajectoryIds: ["duplicate-trajectory"] }), /Duplicate native/);
	const validationCase = await makeCase("validation", 2, true, 20), b = await captureSnapshot(root, validationCase.dir, validationCase.runId, verified, { trajectoryId: "trajectory-b" });
	const exported = await exportTrainingDataset(root, { snapshotIds: [a.id, b.id], validationTrajectoryIds: ["trajectory-b"], modelId: "contract-test" });
	const manifest = JSON.parse(readFileSync(exported.manifestPath, "utf8")); assert.equal(exported.train, 1); assert.equal(exported.validation, 1); assert.equal(manifest.samples[1].split, "validation");
	await assert.rejects(exportTrainingDataset(root, { snapshotIds: [a.id, warning.id], validationTrajectoryIds: [warning.trajectoryId] }), /reference/);
	const legacyId = "snapshot-" + "f".repeat(32), legacyDir = join(root, ".thermal/acceleration/snapshots", legacyId);
	cpSync(join(root, ".thermal/acceleration/snapshots", a.id), legacyDir, { recursive: true });
	const legacySnapshot = structuredClone(frozen); legacySnapshot.id = legacyId; legacySnapshot.provenance.trajectoryId = "legacy-renamed-trajectory";
	const legacySummary = { ...a, id: legacyId, trajectoryId: legacySnapshot.provenance.trajectoryId };
	const legacyIntegrity = JSON.parse(readFileSync(join(legacyDir, "integrity.json"), "utf8"));
	const rewriteLegacy = () => {
		const snapshotText = JSON.stringify(legacySnapshot); legacySummary.snapshotSha256 = sha256(snapshotText);
		const summaryText = JSON.stringify(legacySummary);
		legacyIntegrity.snapshotSha256 = legacySummary.snapshotSha256; legacyIntegrity.summarySha256 = sha256(summaryText);
		for (const [name, text] of [["snapshot.json", snapshotText], ["summary.json", summaryText], ["integrity.json", JSON.stringify(legacyIntegrity)]]) { chmodSync(join(legacyDir, name), 0o600); writeFileSync(join(legacyDir, name), text); }
	};
	rewriteLegacy(); assert.equal((await loadSnapshot(root, legacyId)).summary.trajectoryId, "legacy-renamed-trajectory");
	await assert.rejects(exportTrainingDataset(root, { snapshotIds: [a.id, legacyId], validationTrajectoryIds: ["legacy-renamed-trajectory"] }), /Duplicate native/);
	legacySnapshot.parameters["/heatSources/0/powerW"] = 999; rewriteLegacy();
	await assert.rejects(exportTrainingDataset(root, { snapshotIds: [legacyId, b.id], validationTrajectoryIds: ["trajectory-b"] }), /parameters or spec differ/);
	if (process.env.THERMAL_ACCELERATION_PYTHON) {
		const secondTrain = await makeCase("second-train", 2, true, 14), c = await captureSnapshot(root, secondTrain.dir, secondTrain.runId, verified, { trajectoryId: "trajectory-c" });
		const portable = await exportTrainingDataset(root, { snapshotIds: [a.id, c.id, b.id], validationTrajectoryIds: ["trajectory-b"] });
		const script = "import sys; sys.path.insert(0,sys.argv[1]); from common import load_manifest; m,s=load_manifest(sys.argv[2]); assert len(s['train'])==2 and len(s['validation'])==1";
		execFileSync(process.env.THERMAL_ACCELERATION_PYTHON, ["-I", "-B", "-c", script, fileURLToPath(new URL("../src/engine/acceleration/py", import.meta.url)), portable.manifestPath]);
	}
	ok("training export is directly consumable, groups trajectories and rejects warned labels");
	const key = await meshReuseKey(root, source.spec); writeJsonAtomic(join(source.dir, ".thermal/mesh-cache-key.json"), { key }); await saveMeshCache(root, source.dir, source.meta);
	const cached = await loadMeshCache(root, key); assert.ok(cached);
	const reused = await makeCase("reused", 2, false); rmSync(join(reused.dir, "constant/fluid/polyMesh"), { recursive: true }); await applyMeshCache(root, reused.dir, cached!); assert.ok(await validateReusedMesh(reused.dir, reused.meta));
	assert.equal((await inferenceTarget(root, reused.dir)).meshHash, frozen.provenance.meshHash);
	ok("mesh cache copies the same signed topology and rechecks its hashes");
	const defaults = getAccelerationSettings(root); assert.equal(defaults.initialization.kind, "fresh"); assert.equal(defaults.archiveOnVerify, false); setAccelerationSettings(root, { ...defaults, archiveOnVerify: true }); assert.equal(getAccelerationSettings(root).archiveOnVerify, true);
	ok("versioned settings preserve existing behaviour until enabled");
	writeJsonAtomic(join(reused.dir, ".thermal/dataset-context.json"), { familyId: "declared-family" }); assert.equal((await inferenceTarget(root, reused.dir)).familyId, "declared-family");
	setAccelerationSettings(root, { ...defaults, initialization: { kind: "model", modelId: "model-test", familyId: "declared-family" } });
	assert.equal(getAccelerationSettings(root).initialization.kind, "model");
	ok("an explicitly declared family is shared by export and inference without silently assuming model membership");
	const unavailable = await makeCase("model-unavailable", 2, false);
	const unavailableResult = await prepareInitialization(root, unavailable.dir, { kind: "model", modelId: "missing-model", familyId: "declared-family" });
	assert.equal(unavailableResult.accepted, false); assert.equal(unavailableResult.applied, "fresh");
	assert.equal((await inferenceTarget(root, unavailable.dir)).familyId, "declared-family");
	assert.deepEqual(parseCellField(readFileSync(join(unavailable.dir, "0/fluid/T"), "utf8"), "T", 2).values, [298.15, 298.15]);
	ok("an unavailable model keeps standard fields and an auditable declared family for later solver capture");
	const missingArchiveSeal = await makeCase("missing-archive-seal", 2, true), archivedSealCase = await captureSnapshot(root, missingArchiveSeal.dir, missingArchiveSeal.runId, verified);
	const archiveDir = join(root, ".thermal/acceleration/snapshots", archivedSealCase.id), integrityPath = join(archiveDir, "integrity.json");
	const weakened = JSON.parse(readFileSync(integrityPath, "utf8")); weakened.sourceFiles = weakened.sourceFiles.filter((f: { path: string }) => f.path !== ".thermal/run-inputs.json");
	rmSync(join(archiveDir, "native/.thermal/run-inputs.json")); chmodSync(integrityPath, 0o600); writeFileSync(integrityPath, JSON.stringify(weakened));
	await assert.rejects(loadSnapshot(root, archivedSealCase.id), /lacks its archived pre-launch input seal/);
	ok("removing a launch seal and rewriting ordinary integrity metadata cannot make an old archive reusable");
	const native = join(root, ".thermal/acceleration/snapshots", a.id, "native/100/fluid/T"); chmodSync(native, 0o600); writeFileSync(native, field("T", [300, 300])); await assert.rejects(loadSnapshot(root, a.id), /Archived source changed/);
	ok("archive tampering is detected before reuse or export");
	console.log(`${checks} offline acceleration checks passed. No OpenFOAM solve was performed.`);
} finally { rmSync(root, { recursive: true, force: true }); }
function basenameSafe(path: string) { return path.split("/").at(-1)!; }
