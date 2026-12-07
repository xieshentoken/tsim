import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { caseInputsHash, jsonHash, sha256, SimulationExecutionStore, type ExecutionRecord } from "../src/app/main/simulation-workflow/execution-store.ts";
import { loadHistoricalMeshWindow } from "../src/app/main/simulation-workflow/historical-mesh-window.ts";
import { historicalSectionRequest, loadHistoricalSectionWindow } from "../src/app/main/simulation-workflow/historical-section-window.ts";
import type { MeshPointMm, SectionAxis, SectionMeasure } from "../src/app/shared/historical-section.ts";
import { HistoricalSectionReader, sectionRuntime } from "../src/engine/foam/historical-section.ts";
import type { MeshReport } from "../src/engine/types.ts";

function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** Two stacked hexahedra with a coplanar native internal face at Z=1 mm. */
function writeRegion(caseDir: string, name: string, x: number) {
	const folder = join(caseDir, "constant", name, "polyMesh");
	const offset = x / 1000;
	const points = Array.from({ length: 3 }, (_, layer) => {
		const z = layer / 1000;
		return [[offset, 0, z], [offset + .001, 0, z], [offset + .001, .001, z], [offset, .001, z]];
	}).flat();
	const faces = [
		[4, 5, 6, 7], // owner 0, neighbour 1
		[3, 2, 1, 0], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7],
		[8, 9, 10, 11], [4, 5, 9, 8], [5, 6, 10, 9], [6, 7, 11, 10], [7, 4, 8, 11],
	];
	const list = (file: string, kind: string, entries: string[]) => write(join(folder, file),
		`FoamFile\n{\nversion 2.0;\nformat ascii;\nclass ${kind};\nobject ${file};\n}\n${entries.length}\n(\n${entries.join("\n")}\n)\n`);
	list("points", "vectorField", points.map(point => `(${point.join(" ")})`));
	list("faces", "faceList", faces.map(face => `4(${face.join(" ")})`));
	list("owner", "labelList", Array.from({ length: faces.length }, (_, i) => i < 6 ? "0" : "1"));
	list("neighbour", "labelList", ["1"]);
	list("boundary", "polyBoundaryMesh", ["walls\n{\ntype wall;\nnFaces 10;\nstartFace 1;\n}"]);
}

const scope = { project: "example", taskId: "section-task" };
const identity = "a".repeat(64);
const endpoints = (fromMm: MeshPointMm, toMm: MeshPointMm): SectionMeasure => ({ fromMm, toMm });
assert.throws(() => historicalSectionRequest({ identity, axis: "z", coordinateMm: NaN }), /Invalid/);
assert.throws(() => historicalSectionRequest({ identity, axis: "z", coordinateMm: 1, measure: endpoints([0, 0, 0], [1, 0, 1]) }), /displayed plane/);
assert.throws(() => historicalSectionRequest({ identity, axis: "z", coordinateMm: 1, measure: endpoints([0, 0, 1], [0, 0, 1]) }), /different/);
const originalOverride = process.env.THERMAL_SECTION_PVPYTHON;
try {
	process.env.THERMAL_SECTION_PVPYTHON = "relative/executable";
	await assert.rejects(sectionRuntime(), /absolute path/);
} finally {
	if (originalOverride === undefined) delete process.env.THERMAL_SECTION_PVPYTHON;
	else process.env.THERMAL_SECTION_PVPYTHON = originalOverride;
}
if (!process.argv.includes("--native")) {
	console.log("PASS historical section validation and runtime path guard. Use --native to run the ParaView integration.");
	process.exit(0);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-historical-section-test-")));
const reader = new HistoricalSectionReader();
try {
	const attemptId = randomUUID();
	const caseName = `section-00000000-${attemptId}`;
	const runId = `${caseName}@1`;
	const caseDir = join(root, "cases", caseName);
	const store = new SimulationExecutionStore(root, scope.taskId);
	for (const folder of ["system", "0", "0.orig"]) mkdirSync(join(caseDir, folder), { recursive: true });
	writeRegion(caseDir, "coldPlate", 0);
	writeRegion(caseDir, "coolant", 1);
	const report: MeshReport = {
		cells: 4, checkMeshPassed: true, problems: [],
		regions: [{ name: "coldPlate", kind: "solid", cells: 2 }, { name: "coolant", kind: "fluid", cells: 2 }],
	};
	const spec = { geometry: { kind: "layeredStack" } };
	const caseJson = JSON.stringify({ spec });
	const meshJson = JSON.stringify(report);
	const runJson = JSON.stringify({ runId, state: "converged" });
	write(join(caseDir, ".thermal/case.json"), caseJson);
	write(join(caseDir, ".thermal/mesh.json"), meshJson);
	write(join(caseDir, ".thermal/run.json"), runJson);
	const record: ExecutionRecord = {
		version: 1, attemptId, caseName, runId, taskId: scope.taskId, stage: "verified",
		fingerprint: "b".repeat(64), specHash: jsonHash(spec), message: "verified", updatedAt: "2030-01-01T00:00:00Z",
		caseHash: sha256(caseJson), meshHash: sha256(meshJson), mesh: report, inputsHash: await caseInputsHash(caseDir), savedRunHash: sha256(runJson),
	};
	store.write(record);
	store.claim(record);
	const view = await loadHistoricalMeshWindow(store, scope, runId);
	assert.deepEqual(view.mesh.bounds, [0, 2, 0, 1, 0, 2]);
	assert.deepEqual(view.mesh.sectionRegionKinds, { coldPlate: "solid", coolant: "fluid" });

	const signal = new AbortController().signal;
	const read = (axis: SectionAxis, coordinateMm: number, measure?: SectionMeasure, requestSignal = signal) =>
		loadHistoricalSectionWindow(reader, store, scope, runId, { identity: view.mesh.identity, axis, coordinateMm, measure }, requestSignal);
	const beforeFiles = await caseInputsHash(caseDir);
	await assert.rejects(loadHistoricalSectionWindow(reader, store, scope, runId, { identity, axis: "z", coordinateMm: 1 }, signal), /different historical mesh/);
	const section = await read("z", 1);
	assert.equal(section.identity, view.mesh.identity);
	assert.equal(section.runId, runId);
	assert.deepEqual(section.scope, scope);
	assert.deepEqual(section.regions!.map(region => [
		region.region, [...region.cellIds], [...region.polygonOffsets], region.lines.length / 3, region.triangles.length / 3,
		region.ownership, region.planeOnNativePoints,
	]), [
		["coldPlate", [0], [0, 4], 4, 2, "negative", true],
		["coolant", [0], [0, 4], 4, 2, "negative", true],
	]);
	assert.ok(section.regions!.every(region => Math.abs(region.areaMm2 - 1) < 1e-9));
	const cross = await read("z", 1, endpoints([-.5, .5, 1], [2.5, .5, 1]));
	assert.equal(cross.regions, undefined);
	assert.deepEqual(cross.measurement?.regions.map(region => region.cellIds), [[0], [0]]);
	assert.equal(cross.measurement?.lengthMm, 3);
	assert.equal(cross.measurement?.outside.length, 2);
	assert.ok(cross.measurement?.outside.every(interval => Math.abs(interval.lengthMm - .5) < 1e-9));
	assert.deepEqual(cross.measurement?.ambiguous, []);

	const along = await read("z", 1, endpoints([0, 0, 1], [2, 0, 1]));
	assert.deepEqual(along.measurement?.regions.map(region => region.cellIds), [[], []]);
	assert.deepEqual(along.measurement?.ambiguous, [{ from: 0, to: 1, lengthMm: 2 }]);
	assert.equal(along.measurement?.startOnBoundary, true);
	assert.equal(along.measurement?.endOnBoundary, true);
	const touch = await read("z", 1, endpoints([-.5, .5, 1], [0, .5, 1]));
	assert.equal(touch.measurement?.pointOnlyContacts, 1);
	assert.equal(touch.measurement?.endOnBoundary, true);
	assert.deepEqual(touch.measurement?.regions.map(region => region.cellIds), [[], []]);
	assert.deepEqual((await read("z", 0)).regions!.map(region => [region.ownership, ...region.cellIds]),
		[["positive-boundary", 0], ["positive-boundary", 0]]);
	assert.deepEqual((await read("z", 2)).regions!.map(region => [region.ownership, ...region.cellIds]),
		[["negative", 1], ["negative", 1]]);
	assert.deepEqual((await read("z", 1.5)).regions!.map(region => [...region.cellIds]), [[1], [1]]);
	assert.deepEqual((await read("x", 1)).regions!.map(region => [...region.cellIds]), [[0, 1], []],
		"The region at the larger side does not claim the same coplanar interface.");
	assert.deepEqual((await read("y", .5)).regions!.map(region => [...region.cellIds]), [[0, 1], [0, 1]]);
	await assert.rejects(read("z", 3), /outside/);
	await assert.rejects(read("z", 1, undefined, AbortSignal.abort(new Error("cancel test"))), /cancel test/);

	assert.equal(beforeFiles, await caseInputsHash(caseDir));
	assert.deepEqual(record, store.read(), "Section queries preserve the accepted workflow record.");
	const file = join(caseDir, "constant/coolant/polyMesh/points");
	const old = readFileSync(file, "utf8");
	write(file, `${old}\n`);
	await assert.rejects(read("z", 1), /saved Case inputs changed/);
	write(file, old);
	assert.deepEqual((await read("z", 1)).regions!.map(region => [...region.cellIds]), [[0], [0]]);
	console.log("PASS sealed historical section IPC loader, XYZ, both coplanar bounds, native edges, measured contacts and gaps, and cached input tampering");
} finally {
	await reader.close();
	rmSync(root, { recursive: true, force: true });
}
