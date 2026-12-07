import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { caseInputsHash, jsonHash, sha256, SimulationExecutionStore, type ExecutionRecord } from "../src/app/main/simulation-workflow/execution-store.ts";
import { historicalPatchGeometry } from "../src/app/renderer/viewer/historicalMeshGeometry.ts";
import { listHistoricalMeshRunIds, loadHistoricalMeshWindow } from "../src/app/main/simulation-workflow/historical-mesh-window.ts";
import type { MeshReport } from "../src/engine/types.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-historical-mesh-")));
const scope = { project: "example", taskId: "original-task" };
const store = new SimulationExecutionStore(root, scope.taskId);
const attemptId = randomUUID();
const caseName = `original-00000000-${attemptId}`;
const runId = `${caseName}@231`;
const caseDir = join(root, "cases", caseName);
const report: MeshReport = {
	cells: 2, regions: [{ name: "coldPlate", kind: "solid", cells: 1 }, { name: "coolant", kind: "fluid", cells: 1 }],
	checkMeshPassed: true, problems: [],
	quality: { mode: "strict", passed: true, exitCode: 0, problems: [],
		regions: [{ name: "coldPlate", status: "passed", cells: 1, findings: [] }, { name: "coolant", status: "passed", cells: 1, findings: [] }] },
};
function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

try {
	const file = "cad/historical.step";
	const originalStep = "historical STEP";
	write(join(root, file), originalStep);
	write(join(root, "cad", "current.step"), originalStep);
	const spec = { geometry: { kind: "cad", format: "step", file } };
	const caseJSON = JSON.stringify({ spec, receivedCover: { stepSha256: sha256(originalStep) } });
	const meshJSON = JSON.stringify(report);
	const runJSON = JSON.stringify({ runId, state: "converged" });
	const writeCase = (path: string, text: string) => write(join(caseDir, path), text);
	for (const folder of ["system", "0", "0.orig"]) mkdirSync(join(caseDir, folder), { recursive: true });
	writeCase("system/controlDict", "reviewed input");
	writeCase(".thermal/case.json", caseJSON);
	writeCase(".thermal/mesh.json", meshJSON);
	writeCase(".thermal/run.json", runJSON);
	const foam = (kind: string, object: string, body: string) => `FoamFile { format ascii; class ${kind}; object ${object}; }\n${body}\n`;
	const nativeFaces = foam("faceList", "faces", "4(3(0 1 2)3(0 3 1)3(0 2 3)3(1 3 2))");
	for (const [index, region] of report.regions.entries()) {
		const poly = `constant/${region.name}/polyMesh`;
		const offset = index * .002;
		writeCase(`${poly}/points`, foam("vectorField", "points", `4((${offset} 0 0)(${offset + .001} 0 0)(${offset} .001 0)(${offset} 0 .001))`));
		writeCase(`${poly}/faces`, nativeFaces);
		writeCase(`${poly}/owner`, foam("labelList", "owner", "4{0}"));
		writeCase(`${poly}/neighbour`, foam("labelList", "neighbour", "0()"));
		writeCase(`${poly}/boundary`, foam("polyBoundaryMesh", "boundary", "1(walls { type wall; nFaces 4; startFace 0; })"));
	}
	const current: ExecutionRecord = { version: 1, taskId: scope.taskId, attemptId, caseName, runId, stage: "verified",
		fingerprint: "a".repeat(64), specHash: jsonHash(spec), message: "verified", updatedAt: "2030-01-01T00:00:00Z",
		caseHash: sha256(caseJSON), meshHash: sha256(meshJSON), mesh: report, inputsHash: await caseInputsHash(caseDir),
		savedRunHash: sha256(runJSON) };
	store.write(current);
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /solver start or cloud import/);
	store.claim(current);
	const filesBefore = [".thermal/run.json", ".thermal/mesh.json", ".thermal/case.json", "constant/coolant/polyMesh/faces"]
		.map(path => [path, readFileSync(join(caseDir, path), "utf8")] as const);
	// Numeric solution directories and solver logs are outside the accepted mesh's sealed inputs.
	writeCase("231/coolant/T", "new result output");
	writeCase("log.solver", "latest log");
	assert.deepEqual(listHistoricalMeshRunIds(store), [runId]);
	const mesh = await loadHistoricalMeshWindow(store, scope, runId);
	assert.deepEqual(mesh.source, { kind: "step", file, sha256: sha256(originalStep) });
	assert.equal(mesh.runId, runId);
	assert.deepEqual(mesh.mesh.regions?.map(region => [region.name, region.cells, region.coverage]),
		[["coldPlate", 1, { faces: 4, displayedFaces: 4 }], ["coolant", 1, { faces: 4, displayedFaces: 4 }]]);
	assert.deepEqual(mesh.mesh.topology?.map(region => [region.region, historicalPatchGeometry(region, region.patches[0]).edges.length]), [["coldPlate", 18], ["coolant", 18]]);
	const selection = { region: "coolant", patch: mesh.mesh.regions![1].patches[0].name };
	const isolated = await loadHistoricalMeshWindow(store, scope, runId, undefined, selection);
	assert.equal(isolated.mesh.identity, mesh.mesh.identity);
	assert.deepEqual(isolated.mesh.selection, selection);
	assert.deepEqual(isolated.mesh.topology?.map(region => region.region), ["coolant"]);
	assert.deepEqual(isolated.mesh.regions?.map(region => region.coverage?.displayedFaces), [0, 4]);
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId, undefined, { region: "coldPlate", patch: "missing" }), /patch/i);

	for (const [path, content] of filesBefore) assert.equal(readFileSync(join(caseDir, path), "utf8"), content);
	assert.deepEqual(store.read(), current);

	// Runtime reconciliation may fail offline even though the original terminal run and approved inputs remain intact.
	const offline = { ...current, stage: "uncertain" as const, message: "OpenFOAM runtime unavailable",
		updatedAt: "2030-01-01T01:00:00Z" };
	const duringReconciliation = loadHistoricalMeshWindow(store, scope, runId);
	store.write(offline);
	assert.deepEqual(listHistoricalMeshRunIds(store), [runId]);
	assert.equal((await duringReconciliation).mesh.identity, mesh.mesh.identity);
	assert.equal((await loadHistoricalMeshWindow(store, scope, runId)).mesh.identity, mesh.mesh.identity);
	assert.deepEqual(store.read(), offline, "Viewing the saved mesh must preserve the runtime status");
	store.write({ ...offline, savedRunHash: undefined });
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /No saved run/);
	const unfinalizedRun = JSON.stringify({ runId, state: "running" });
	writeCase(".thermal/run.json", unfinalizedRun);
	store.write({ ...offline, savedRunHash: sha256(unfinalizedRun) });
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /saved result does not belong/);
	writeCase(".thermal/run.json", runJSON);
	store.write(current);

	const foreign = new SimulationExecutionStore(root, "other-task");
	assert.deepEqual(listHistoricalMeshRunIds(foreign), []);
	await assert.rejects(loadHistoricalMeshWindow(foreign, scope, runId), /different task/);
	await assert.rejects(loadHistoricalMeshWindow(foreign, { ...scope, taskId: "other-task" }, runId), /No saved run/);
	await assert.rejects(loadHistoricalMeshWindow(store, scope, `${caseName}@999`), /No saved run/);
	await assert.rejects(loadHistoricalMeshWindow(store, scope, `../${runId}`), /Invalid saved workflow run/);
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId, AbortSignal.abort(new Error("preview cancelled"))), /preview cancelled/);

	const faces = "constant/coolant/polyMesh/faces";
	writeCase(faces, nativeFaces.replace("3(0 1 2)", "3(1 2 0)"));
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /sealed Case inputs differ/);
	writeCase(faces, nativeFaces);
	writeCase(".thermal/mesh.json", meshJSON + "\n");
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /mesh acceptance report differs/);
	writeCase(".thermal/mesh.json", meshJSON);
	writeCase(".thermal/run.json", runJSON + "\n");
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /saved result does not belong/);
	writeCase(".thermal/run.json", runJSON);
	write(join(root, file), "changed old source");
	await assert.rejects(loadHistoricalMeshWindow(store, scope, runId), /historical STEP changed/);
	write(join(root, file), originalStep);

	store.archive(current);
	const newAttempt = randomUUID();
	store.write({ version: 1, taskId: scope.taskId, attemptId: newAttempt, caseName: `new-00000000-${newAttempt}`, stage: "preparing",
		fingerprint: "b".repeat(64), specHash: jsonHash({ geometry: { kind: "cad", format: "step", file: "cad/current.step" } }),
		message: "new attempt", updatedAt: "2030-01-02T00:00:00Z" });
	assert.deepEqual(listHistoricalMeshRunIds(store), [runId]);
	assert.equal((await loadHistoricalMeshWindow(store, scope, runId)).mesh.identity, mesh.mesh.identity);
	const parametricCase = `parametric-00000000-${newAttempt}`;
	const parametricRun = `${parametricCase}@300`;
	const parametricDir = join(root, "cases", parametricCase);
	const parametricSpec = { geometry: { kind: "layeredStack" } };
	const parametricCaseJSON = JSON.stringify({ spec: parametricSpec });
	const parametricRunJSON = JSON.stringify({ runId: parametricRun, state: "converged" });
	const standardReport = { ...report, quality: undefined };
	const standardJSON = JSON.stringify(standardReport);
	cpSync(caseDir, parametricDir, { recursive: true });
	write(join(parametricDir, ".thermal", "case.json"), parametricCaseJSON);
	write(join(parametricDir, ".thermal", "run.json"), parametricRunJSON);
	write(join(parametricDir, ".thermal", "mesh.json"), standardJSON);
	const parametric = { ...current, attemptId: newAttempt, caseName: parametricCase, runId: parametricRun,
		specHash: jsonHash(parametricSpec), caseHash: sha256(parametricCaseJSON), savedRunHash: sha256(parametricRunJSON),
		mesh: standardReport, meshHash: sha256(standardJSON),
		inputsHash: await caseInputsHash(parametricDir), updatedAt: "2030-01-02T00:00:00Z" };
	store.write(parametric);
	store.claim(parametric);
	assert.deepEqual(listHistoricalMeshRunIds(store), [parametricRun, runId]);
	const parametricPreview = await loadHistoricalMeshWindow(store, scope, parametricRun);
	assert.deepEqual(parametricPreview.source, { kind: "layeredStack" });
	assert.ok(parametricPreview.mesh.regions?.every(region => region.check === undefined), "A standard acceptance does not claim a strict check.");
	assert.deepEqual((await loadHistoricalMeshWindow(store, scope, runId)).source, mesh.source);
	console.log("PASS read-only historic polyMesh, legacy STEP path, regional wires, terminal-run claim, archived run, cancelled request and tampered receipts/files");
} finally {
	rmSync(root, { recursive: true, force: true });
}
