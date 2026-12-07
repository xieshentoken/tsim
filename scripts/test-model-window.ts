import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { caseInputsHash, jsonHash, sha256, type ExecutionRecord } from "../src/app/main/simulation-workflow/execution-store.ts";
import { loadModelWindowMesh, meshWindowSummary, modelWindowCad } from "../src/app/main/simulation-workflow/model-window.ts";
import { cadInspectionProblems } from "../src/app/main/simulation-workflow/model-window-cad.ts";
import { cadProblemFocus } from "../src/app/renderer/viewer/modelWindowFocus.ts";
import { matchesWindowModel } from "../src/app/renderer/viewer/useModelWindow.ts";
import { meshPreviewEvidenceHash } from "../src/engine/foam/mesh-preview-evidence.ts";
import { readPolyMeshPreview } from "../src/engine/foam/mesh-preview.ts";
import { HistoricalMeshValidationCache } from "../src/engine/foam/historical-mesh-preview.ts";
import { appendPolygonTriangles } from "../src/engine/foam/mesh-polygon.ts";
import { geometryPreviewBundle } from "../src/engine/geometry-preview.ts";
import { parseInspectResult } from "../src/engine/cad/inspection-result.ts";
import type { MeshReport } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-model-window-")));
const scope = { project: "default", taskId: "model-window" };
const step = "input.step";
const stepBytes = "current STEP fixture";
const source = { file: step, sha256: sha256(stepBytes), revision: 4 };
const fingerprint = "a".repeat(64);
const spec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
spec.geometry = { kind: "cad", file: step, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [] };
const setup = { spec, hash: fingerprint };
const attemptId = randomUUID();
const caseName = `test-00000000-${attemptId}`;
const caseDir = join(root, "cases", caseName);
const poly = "constant/solid/polyMesh";
const write = (rel: string, text: string) => {
	const path = join(caseDir, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};
const header = (kind: string, object: string, note = "") => `/* OpenFOAM */\nFoamFile { format ascii; class ${kind}; object ${object}; ${note} }\n`;
const pointRows = [0, .001, .002].flatMap(x => [[x, 0, 0], [x, .001, 0], [x, .001, .001], [x, 0, .001]]);
const faceRows = [[4, 5, 6, 7], [0, 1, 2, 3], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0],
	[8, 9, 10, 11], [4, 8, 9, 5], [5, 9, 10, 6], [6, 10, 11, 7], [7, 11, 8, 4]];
const setFile = (name: string) => `${poly}/sets/${name}`;
const report: MeshReport = {
	cells: 2, regions: [{ name: "solid", cells: 2, kind: "solid" }], checkMeshPassed: false, problems: ["determinant"],
	quality: { mode: "strict", passed: false, exitCode: 0, problems: ["determinant"], regions: [{ name: "solid", cells: 2, status: "failed", findings: ["determinant"] }] },
	checks: { logFile: "log.checkMesh", regions: [{ name: "solid", sets: [
		{ name: "badFaces", kind: "face", count: 1, file: setFile("badFaces") },
		{ name: "badCells", kind: "cell", count: 1, file: setFile("badCells"),
			geometry: { file: "postProcessing/constant/badCells/badCells.vtp", pointCount: 8, boundsMm: { min: [1, 0, 0], max: [2, 1, 1] } } },
	] }] },
};

try {
	writeFileSync(join(root, step), stepBytes);
	for (const folder of ["system", "0", "0.orig"]) mkdirSync(join(caseDir, folder), { recursive: true });
	write(`${poly}/points`, header("vectorField", "points") + `12(${pointRows.map(row => `(${row.join(" ")})`).join("")})`);
	const facesFile = header("faceList", "faces") + `11(${faceRows.map(row => `4(${row.join(" ")})`).join("")})`;
	write(`${poly}/faces`, facesFile);
	write(`${poly}/owner`, header("labelList", "owner", 'note "nPoints:12 nCells:2 nFaces:11 nInternalFaces:1";') + "11(0 0 0 0 0 0 1 1 1 1 1)");
	write(`${poly}/neighbour`, header("labelList", "neighbour") + "1{1}");
	write(`${poly}/boundary`, header("polyBoundaryMesh", "boundary") + "2(left { type wall; nFaces 5; startFace 1; } right { type wall; nFaces 5; startFace 6; })");
	write(setFile("badFaces"), header("faceSet", "badFaces") + "1(0)");
	write(setFile("badCells"), header("cellSet", "badCells") + "1(1)");
	const caseJson = JSON.stringify({ spec });
	write(".thermal/case.json", caseJson);
	write(".thermal/mesh.json", JSON.stringify(report));

	const record: ExecutionRecord = { taskId: scope.taskId, attemptId, caseName, specHash: jsonHash(spec), fingerprint, version: 1,
		stage: "failed", message: "Invalid cell", updatedAt: new Date().toISOString(), caseHash: sha256(caseJson), mesh: report,
		meshPreviewHash: await meshPreviewEvidenceHash(caseDir, report), meshFailure: {
			phase: "mesh-check", caseDirectory: `cases/${caseName}`, sourceSha256: source.sha256, message: "Invalid cell", checks: report.checks,
		} };
	const summary = meshWindowSummary(scope, source, setup, record, false);
	assert.equal(summary.status, "local");
	assert.equal(summary.check, "failed");
	const loaded = await loadModelWindowMesh(root, source, summary, record);
	assert.equal(loaded.identity, summary.identity);
	assert.equal(loaded.cells, 2);
	assert.deepEqual(loaded.regions, [{ name: "solid", cells: 2, check: "failed", patches: [{ name: "left", faces: 5 }, { name: "right", faces: 5 }] }]);
	assert.deepEqual(loaded.bundle?.patches.map(row => [row.triangles.length / 3, row.faceEdges!.length / 3]), [[10, 12], [10, 12]]);
	assert.deepEqual(loaded.problems.map(row => [row.precision, row.bounds]),
		[["faces", [1, 1, 0, 1, 0, 1]], ["cell-bounds", [1, 2, 0, 1, 0, 1]]]);
	assert.equal(loaded.problems[0].surface?.faceEdges?.length, 12);
	await assert.rejects(loadModelWindowMesh(root, source, summary, record, undefined, { region: "solid" }), /accepted strict mesh/);
	const legacy = meshWindowSummary(scope, source, setup, { ...record, meshPreviewHash: undefined }, false);
	assert.equal(legacy.status, "no-grid");
	assert.equal(legacy.problems?.[0].bounds, undefined);
	assert.deepEqual(legacy.problems?.[1].bounds, [1, 2, 0, 1, 0, 1]);
	assert.match(legacy.problems![1].detail, /historical/i);
	assert.equal(meshWindowSummary(scope, source, setup, { ...record, mesh: { ...report, quality: undefined } }, false).check, "standard-failed");
	assert.equal(meshWindowSummary(scope, source, setup, undefined, false).status, "unmeshed");
	assert.equal(meshWindowSummary(scope, source, { spec, hash: "b".repeat(64) }, record, false).status, "stale");
	assert.notEqual(meshWindowSummary(scope, { ...source, revision: 5 }, setup, record, false).identity, summary.identity);
	assert.notEqual(meshWindowSummary({ ...scope, taskId: "other" }, source, setup, record, false).identity, summary.identity);
	assert.notEqual(meshWindowSummary(scope, source, setup, { ...record, attemptId: randomUUID() }, false).identity, summary.identity);
	const remote = meshWindowSummary(scope, source, setup, record, true, { jobId: randomUUID(), targetId: "rid", targetLabel: "host",
		cells: 36, receiptSha256: "b".repeat(64), specHash: fingerprint, revision: 4, regions: [{ name: "solid", cells: 36 }], meshFiles: 5 });
	assert.equal(remote.status, "remote");
	assert.equal(remote.cells, 36);
	assert.equal(remote.caseId, undefined);
	assert.equal(meshWindowSummary(scope, source, setup, { ...record, mesh: undefined }, false).status, "no-grid");

	write(setFile("badCells"), header("cellSet", "badCells") + "1(0)");
	await assert.rejects(loadModelWindowMesh(root, source, summary, record), /diagnostic labels changed/);
	write(setFile("badCells"), header("cellSet", "badCells") + "1(1)");
	write(`${poly}/faces`, facesFile.replace("4(4 5 6 7)", "4(5 6 7 4)"));
	await assert.rejects(loadModelWindowMesh(root, source, summary, record), /topology/);
	write(`${poly}/faces`, facesFile);
	writeFileSync(join(root, step), "new STEP revision");
	await assert.rejects(loadModelWindowMesh(root, source, summary, record), /STEP changed/);
	writeFileSync(join(root, step), stepBytes);

	const readyReport: MeshReport = { ...report, checkMeshPassed: true, checks: undefined, problems: [],
		quality: { mode: "strict", passed: true, exitCode: 0, problems: [], regions: [{ name: "solid", cells: 2, status: "passed", findings: [] }] } };
	write(".thermal/mesh.json", JSON.stringify(readyReport));
	const ready = { ...record, stage: "mesh_ready" as const, mesh: readyReport, meshFailure: undefined, meshPreviewHash: undefined,
		meshHash: sha256(JSON.stringify(readyReport)), inputsHash: await caseInputsHash(caseDir) };
	const readySummary = meshWindowSummary(scope, source, setup, ready, false);
	const nativeBefore = [".thermal/case.json", ".thermal/mesh.json", `${poly}/points`, `${poly}/faces`, `${poly}/owner`, `${poly}/neighbour`, `${poly}/boundary`]
		.map(file => [file, readFileSync(join(caseDir, file), "utf8")] as const);
	const validationCache = new HistoricalMeshValidationCache();
	const accepted = await loadModelWindowMesh(root, source, readySummary, ready, undefined, undefined, validationCache);
	assert.equal(accepted.cells, 2);
	assert.equal(accepted.bundle, undefined);
	assert.equal(accepted.topology?.[0].faceOffsets.length, 11);
	assert.deepEqual(accepted.regions?.[0].coverage, { faces: 10, displayedFaces: 10 });
	const regionSelection = { region: "solid" };
	const selectedRegion = await loadModelWindowMesh(root, source, readySummary, ready, undefined, regionSelection, validationCache);
	assert.deepEqual(selectedRegion.selection, regionSelection);
	assert.equal(selectedRegion.topology?.[0].faceOffsets.length, 11);
	const patchSelection = { region: "solid", patch: "right" };
	const selectedPatch = await loadModelWindowMesh(root, source, readySummary, ready, undefined, patchSelection, validationCache);
	assert.deepEqual(selectedPatch.selection, patchSelection);
	assert.deepEqual(selectedPatch.regions?.[0].coverage, { faces: 10, displayedFaces: 5 });
	assert.deepEqual(selectedPatch.topology?.[0].patches.map(patch => patch.name), ["right"]);
	assert.equal(selectedPatch.topology?.[0].faceOffsets.length, 6);
	await assert.rejects(loadModelWindowMesh(root, source, readySummary, ready, undefined, { region: "missing" }), /region/i);
	await assert.rejects(loadModelWindowMesh(root, source, readySummary, ready, undefined, { region: "solid", patch: "missing" }), /patch/i);
	await assert.rejects(loadModelWindowMesh(root, source, readySummary, { ...ready, inputsHash: undefined }), /original Case seals/);
	await assert.rejects(loadModelWindowMesh(root, source, readySummary, ready, AbortSignal.abort()), /Stopped while reading/);
	for (const [file, bytes] of nativeBefore) assert.equal(readFileSync(join(caseDir, file), "utf8"), bytes, `Read-only preview preserved ${file}`);
	write("system/controlDict", "changed after approval");
	await assert.rejects(loadModelWindowMesh(root, source, readySummary, ready), /Case inputs changed/);
	await assert.rejects(loadModelWindowMesh(root, source, readySummary, ready, undefined, patchSelection, validationCache), /Case inputs changed/);
	const oversized = join(caseDir, poly, "faces");
	truncateSync(oversized, 65 * 1024 * 1024);
	assert.match((await readPolyMeshPreview(caseDir, report, undefined)).unavailable ?? "", /budget/);
	rmSync(oversized);
	symlinkSync(join(caseDir, poly, "owner"), oversized);
	assert.match((await readPolyMeshPreview(caseDir, report, undefined)).unavailable ?? "", /Linked/);
	assert.ok(!readFileSync(join(caseDir, ".thermal", "case.json"), "utf8").includes("runId"));
	console.log("PASS current attempt, native cell and exterior face counts, real edges, bad face/cell evidence, old receipts, tamper, stale identity, remote summary and limits");

	const cadBodies = ["duplicate", "duplicate", "another"].map((cadName, index) =>
		({ cadName, index, volumeMm3: 1, minMm: [index, 0, 0] as [number, number, number],
			maxMm: [index + 1, 1, 1] as [number, number, number], thinnestMm: 1, boxShaped: true }));
	const inspection = parseInspectResult({ lengthUnit: "mm", bodies: cadBodies, geometryIssues: [],
		overlapCheck: { complete: true, testedPairs: 1, candidatePairs: 1 },
		overlaps: [{ a: "duplicate", b: "another", aIndex: 1, bIndex: 2, volumeMm3: 0.1 }] });
	const problem = cadInspectionProblems({ ...inspection, format: "step", bodyCount: 3, families: [], mesher: "gmsh", notes: [] })[0];
	assert.deepEqual(problem.bodyIndices, [1, 2]);
	const legacyProblem = cadInspectionProblems({ ...inspection, overlaps: [{ a: "duplicate", b: "another", volumeMm3: 0.1 }],
		format: "step", bodyCount: 3, families: [], mesher: "gmsh", notes: [] })[0];
	assert.equal(legacyProblem.bodyIndices, undefined);
	const bundle = geometryPreviewBundle({ patches: cadBodies.map((row, index) => ({ name: row.cadName, bodyIndex: index,
		positionsMm: [index, 0, 0, index + .5, 0, 0, index, 1, 0], triangles: [0, 1, 2] })) });
	assert.deepEqual(cadProblemFocus(bundle, problem)?.bounds, [1, 2.5, 0, 1, 0, 0]);
	assert.equal(cadProblemFocus(bundle, legacyProblem), undefined);
	const workflowModel = { role: "setup" as const, id: "model", name: step, file: step, sha256: source.sha256 };
	const cadViewport = { bundle, workflowScope: scope, workflowModel, request: { runId: step, field: "T" as const, display: "surface" as const }, regionKinds: {} };
	const window = { source, scope, cad: [problem], mesh: summary };
	assert.equal(matchesWindowModel(cadViewport, window), true);
	assert.equal(matchesWindowModel({ ...cadViewport, workflowScope: { ...scope, taskId: "new" } }, window), false);
	assert.equal(matchesWindowModel({ ...cadViewport, workflowModel: { ...workflowModel, sha256: "b".repeat(64) } }, window), false);
	assert.deepEqual(modelWindowCad(source, { identity: "guided", sourceFile: step, sourceSha256: "b".repeat(64), pairs: [], message: "old",
		status: "blocked", inspectionProblems: [problem] }), []);
	const triangles: number[] = [];
	appendPolygonTriangles([0, 0, 0, 3, 0, 0, 3, 3, 0, 1.5, 1, 0, 0, 3, 0], [0, 1, 2, 3, 4], triangles);
	assert.equal(triangles.length, 9);
	assert.ok(!triangles.join(",").includes("0,1,2,0,2,3"));
	console.log("PASS native CAD pair identity, ambiguous historical labels, matching viewport, wrong task and changed source, concave display fill");
} finally {
	rmSync(root, { recursive: true, force: true });
}
