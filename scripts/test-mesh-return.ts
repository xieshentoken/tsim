import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { TaskSimulationExecution } from "../src/app/main/simulation-workflow/execution.ts";
import { TaskCasePreparation } from "../src/app/main/simulation-workflow/case-preparation.ts";
import { jsonHash, sha256, SimulationExecutionStore } from "../src/app/main/simulation-workflow/execution-store.ts";
import { MeshReturnStore } from "../src/app/main/simulation-workflow/mesh-return.ts";
import { caseDirectory, initializeCaseDirectory } from "../src/engine/case-directory.ts";
import { areaInDisk } from "../src/engine/foam/disk-area.ts";
import { verifyCoverPortMesh } from "../src/engine/foam/cover-port-mesh.ts";
import type { MeshReport } from "../src/engine/types.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { writeSolverPrecheckFixture } from "./lib/solver-precheck-fixture.ts";

const project = realpathSync(mkdtempSync(join(tmpdir(), "thermal-mesh-return-")));
const taskId = "original-task", fingerprint = "a".repeat(64), priorId = randomUUID(), candidateId = "trial-mesh";
const geometry = { kind: "cad", file: "source.step", format: "step", units: "mm", unitsConfirmedByUser: true,
	bodies: [{ id: "plate", cadName: "*", role: "solid", material: "aluminium" }] } as const;
const ports = [{ id: "inlet", xMm: 4, yMm: 4, diameterMm: 4 }, { id: "outlet", xMm: 14, yMm: 4, diameterMm: 4 }];
const cover = { kind: "coverPlate", material: "air", outline: { kind: "auto", marginMm: 1 }, ports } as const;
const spec = { ...JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")),
	geometry, fluidDomain: cover, heatSources: [{ id: "heat", body: "plate", powerW: 1 }], boundaries: ports.map(port => ({ id: port.id, where: { kind: "port", id: port.id },
		condition: port.id === "inlet" ? { kind: "inlet", temperatureC: 25, flow: { kind: "velocity", mPerS: 1 } } : { kind: "outlet", gaugePressurePa: 0 } })) } as SimulationSpec;
const regions = [{ name: "plate", kind: "solid", cells: 20 }, { name: "air", kind: "fluid", cells: 30 }] as MeshReport["regions"];
const mesh: MeshReport = { cells: 50, regions, checkMeshPassed: true, problems: [],
	quality: { mode: "strict", passed: true, problems: [], exitCode: 0,
		regions: regions.map(row => ({ name: row.name, cells: row.cells, status: "passed", failedChecks: 0, findings: [] })) },
	conformalInterfaces: [{ regions: ["plate", "air"], faces: 2 }],
	coverPorts: ports.map(port => ({ region: "air", patch: port.id, areaM2: 1e-6, comparison: {
		openAreaM2: 1e-6, nominalAreaM2: Math.PI * (port.diameterMm / 2000) ** 2, differenceM2: 0,
		rimOutsideM2: 0, rimUnassignedM2: 0, toleranceM2: 1e-12, passed: true,
	} })),
};
const plan = { mesher: "gmshToFoam", mshFile: "mesh.msh", cells: 50, interfaces: [["plate", "air"]],
	regions: regions.map(row => ({ ...row, material: row.name === "air" ? "air" : "aluminium", patches: ["exterior"] })), patchTypes: { exterior: "wall" } };
const old = caseDirectory(project, spec, priorId);
const incoming = join(project, "cases", candidateId);
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));

try {
	const step = "Original fixture STEP";
	const cadSha256 = sha256(step);
	writeFileSync(join(project, geometry.file), step);
	for (const folder of [old, incoming]) {
		mkdirSync(join(folder, ".thermal"), { recursive: true });
		json(join(folder, ".thermal", "case.json"), { spec, plan, cores: 1 });
	}
	const originalMesh = "$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$Nodes\n";
	const meshFile = join(incoming, "mesh.msh");
	writeFileSync(meshFile, originalMesh);
	json(join(incoming, ".thermal", "mesh.json"), mesh);
	json(join(incoming, ".thermal", "mesh-trial.json"), { stepSha256: cadSha256, hashes: { "mesh.msh": sha256(originalMesh) } });
	const store = new SimulationExecutionStore(project, taskId);
	const original = store.write({ version: 1, taskId, attemptId: priorId, fingerprint, stage: "failed", caseName: basename(old),
		specHash: jsonHash(spec), message: "Old mesh failed", updatedAt: new Date().toISOString(),
		meshFailure: { phase: "mesh-check", message: "Old mesh failed", sourceSha256: cadSha256, caseDirectory: `cases/${basename(old)}` } });

	const requests = new MeshReturnStore(project, taskId);
	const request = requests.begin({ attemptId: priorId, revision: 4, fingerprint });
	assert.equal(requests.begin({ attemptId: priorId, revision: 4, fingerprint }).id, request.id);
	assert.throws(() => new MeshReturnStore(project, "other-task").submit(request.id, candidateId), /no longer active/);
	requests.submit(request.id, candidateId);
	requests.submit(request.id, candidateId);
	assert.throws(() => requests.submit(request.id, "other-case"), /already has a result/);
	assert.equal(new MeshReturnStore(project, taskId).candidate(request.id), candidateId);

	let launches = 0, generations = 0, fail = false, stale = false, oldPortReceipt = false;
	let setupFingerprint = fingerprint;
	const makeExecution = () => new TaskSimulationExecution({
		projectDir: project, taskId, readSetup: () => ({ fingerprint: setupFingerprint, spec, cadSha256 }),
		engine: {
			async estimateResources(_spec, opts) {
				assert.equal(opts?.skipCalibration, true);
				return { cells: 50, memoryGB: 0.1, cores: 1, fitsBudget: true, conflicts: [], notes: [], runtimeMinutes: [1, 2], timingSource: "fixture" };
			},
			async generateCase(input, opts) {
				assert.deepEqual(opts?.receivedMesh, { file: meshFile, sha256: sha256(originalMesh), plan });
				generations++;
				const caseDir = caseDirectory(project, input, opts?.caseKey);
				initializeCaseDirectory(caseDir, opts?.caseKey);
				for (const folder of [".thermal", "0", "0.orig", "system", "constant"]) mkdirSync(join(caseDir, folder));
				json(join(caseDir, ".thermal", "case.json"), { spec: input, plan, cores: 1 });
				writeSolverPrecheckFixture(caseDir, mesh);
				writeFileSync(join(caseDir, "constant", "mesh"), "isolated accepted mesh");
				return { caseDir, files: [] };
			},
			async mesh(dir, _signal, _progress, opts) {
				assert.equal(opts?.strictMesh, true);
				if (stale) setupFingerprint = "b".repeat(64);
				const report = fail ? { ...mesh, checkMeshPassed: false, problems: ["quality refused"] }
					: oldPortReceipt ? { ...mesh, coverPorts: mesh.coverPorts?.map(({ comparison, ...port }) => port) } : mesh;
				json(join(dir, ".thermal", "mesh.json"), report);
				return report;
			},
			async startRun(dir) { launches++; return `${basename(dir)}@1`; },
			async runStatus(runId) { return { runId, state: "running", iteration: 0, residuals: {}, logTail: [] }; },
			async stopRun() { throw new Error("Unexpected stop"); },
			async verify() { throw new Error("Unexpected verify"); },
			async metrics() { throw new Error("Unexpected metrics"); },
		},
	});
	const execution = makeExecution();
	await assert.rejects(execution.receiveMesh(fingerprint, randomUUID(), candidateId), /no longer matches/);
	writeFileSync(meshFile, originalMesh + "changed");
	await assert.rejects(execution.receiveMesh(fingerprint, priorId, candidateId), /differs from the source receipt/);
	assert.equal(generations, 0);
	writeFileSync(meshFile, originalMesh);
	fail = true;
	await assert.rejects(execution.receiveMesh(fingerprint, priorId, candidateId), /quality refused/);
	assert.deepEqual(store.read(), original);
	fail = false;
	oldPortReceipt = true;
	await assert.rejects(execution.receiveMesh(fingerprint, priorId, candidateId), /CAD net port area verification/);
	assert.deepEqual(store.read(), original);
	oldPortReceipt = false;
	stale = true;
	await assert.rejects(execution.receiveMesh(fingerprint, priorId, candidateId), /changed/);
	assert.deepEqual(store.read(), original);
	stale = false;
	setupFingerprint = fingerprint;
	const poll = execution.status();
	const result = await execution.receiveMesh(fingerprint, priorId, candidateId);
	await poll;
	assert.equal(result.stage, "mesh_ready");
	const count = generations;
	const reopened = makeExecution();
	assert.equal((await reopened.receiveMesh(fingerprint, priorId, candidateId)).attemptId, result.attemptId);
	assert.equal(generations, count);
	assert.deepEqual(JSON.parse(readFileSync(join(project, ".thermal", "simulation-workflow", taskId, "attempts", priorId + ".json"), "utf8")), original);
	const prepare = new TaskCasePreparation({ projectDir: project, taskId, execution: reopened, engine: { async inspectGeometry() { throw new Error("Unexpected CAD remesh"); } },
		readBasis: () => ({ setupFingerprint: fingerprint, geometry: spec.geometry as Extract<SimulationSpec["geometry"], {kind: "cad"}>,
			sourceSha256: cadSha256, specHash: jsonHash(spec), workflowRevision: 4 }), verifyEvidence: async () => undefined });
	assert.equal((await prepare.acceptReturnedCase(result))?.case?.attemptId, result.attemptId);
	assert.equal((await prepare.resume())?.case?.attemptId, result.attemptId);
	assert.equal(launches, 0);
	await assert.rejects(reopened.start(priorId, fingerprint), /no longer refers/);
	assert.equal(launches, 0);
	const running = await reopened.start(result.attemptId, fingerprint);
	assert.equal(running.stage, "running");
	await assert.rejects(makeExecution().start(result.attemptId, fingerprint), /no longer refers/);
	assert.equal(launches, 1);
	requests.complete(request.id);
	requests.submit(request.id, candidateId);
	assert.throws(() => requests.submit(request.id, "another-case"), /no longer active/);
	console.log("ok task-scoped mesh return, tamper and stale rejection, persisted history, idempotent resume, single explicit solver launch");

	const polyMesh = join(project, "constant", "air", "polyMesh");
	mkdirSync(polyMesh, { recursive: true });
	const header = (className: string, object: string) => `FoamFile { format ascii; class ${className}; object ${object}; }\n`;
	writeFileSync(join(polyMesh, "boundary"), header("polyBoundaryMesh","boundary") + "2\n(\ninlet { type patch; nFaces 1; startFace 0; }\noutlet { type patch; nFaces 1; startFace 1; }\n)\n");
	writeFileSync(join(polyMesh, "faces"), header("faceList","faces") + "2\n(\n3(0 1 2)\n3(3 4 5)\n)\n");
	const points = header("vectorField","points") + "6\n(\n(0.004 0.004 0.01)\n(0.005 0.004 0.01)\n(0.004 0.005 0.01)\n(0.014 0.004 0.01)\n(0.015 0.004 0.01)\n(0.014 0.005 0.01)\n)\n";
	writeFileSync(join(polyMesh, "points"), points);
	const reference = (inletArea: number, outletArea: number) => ({ z: 0.01, cellSize: 0.0005,
		areas: ports.map((port, index) => ({ name: port.id, openAreaM2: index ? outletArea : inletArea, nominalAreaM2: Math.PI * 0.002 ** 2 })) });
	const compare = (inlet: number, outlet: number) => verifyCoverPortMesh(project, { ...cover, ports }, reference(inlet, outlet));
	const actual = await compare(0.5e-6, 0.5e-6);
	assert.equal(actual.length, 2);
	assert.ok(actual.every(port => port.comparison?.passed));
	const renamedPorts = ports.map((port, index) => ({ ...port, id: index ? "cad-out" : "cad-in" }));
	const renamedReference = { ...reference(0.5e-6, 0.5e-6), areas: reference(0.5e-6, 0.5e-6).areas.map((area, index) => ({ ...area, name: renamedPorts[index].id })) };
	const renamed = await verifyCoverPortMesh(project, { ...cover, ports: renamedPorts }, renamedReference, undefined, { "cad-in": "inlet", "cad-out": "outlet" });
	assert.deepEqual(renamed, actual, "CAD port IDs are distinct from the physical boundary patch names.");
	await assert.rejects(verifyCoverPortMesh(project, { ...cover, ports: renamedPorts }, renamedReference, undefined, { "cad-in": "inlet", "cad-out": "inlet" }), /ambiguous mesh patch/);
	const different = await compare(0.2e-6, 1e-6);
	assert.ok(different.every(port => port.comparison?.passed === false));
	assert.ok(different[0].comparison!.differenceM2 > 0 && different[1].comparison!.differenceM2 < 0);
	await assert.rejects(verifyCoverPortMesh(project, { ...cover, ports }, { ...reference(0.5e-6, 0.5e-6), areas: [] }), /CAD net opening evidence/);
	writeFileSync(join(polyMesh, "points"), points.replace("0.015 0.004 0.01", "0.015 0.004 0.009"));
	await assert.rejects(compare(0.5e-6, 0.5e-6), /outside its confirmed cover opening/);

	// One selected triangle crosses the rim. Only its measured portion outside the disk is allowed.
	const rim = points.replace("(0.005 0.004 0.01)", "(0.0062 0.004 0.01)");
	writeFileSync(join(polyMesh, "points"), rim);
	const measured = (await compare(1.1e-6, 0.5e-6))[0];
	assert.ok(measured.comparison!.rimOutsideM2 > 0);
	const proven = (await compare(measured.areaM2 - measured.comparison!.rimOutsideM2 / 2, 0.5e-6))[0];
	assert.equal(proven.comparison!.passed, true);
	const over = (await compare(measured.areaM2 - measured.comparison!.rimOutsideM2 * 2, 0.5e-6))[0];
	assert.equal(over.comparison!.passed, false);
	// A near-rim exterior face explains a small shortage. Unassigned area away from the rim does not.
	const boundaryFile = join(polyMesh, "boundary");
	const boundary = readFileSync(boundaryFile, "utf8").replace("2\n(", "3\n(")
		.replace("\n)\n", "\nexterior { type wall; nFaces 1; startFace 2; }\n)\n");
	writeFileSync(boundaryFile, boundary);
	writeFileSync(join(polyMesh, "faces"), header("faceList","faces") + "3\n(\n3(0 1 2)\n3(3 4 5)\n3(6 7 8)\n)\n");
	const withExterior = (coordinates: string) => points.replace("6\n(", "9\n(").replace("\n)\n", `\n${coordinates}\n)\n`);
	writeFileSync(join(polyMesh, "points"), withExterior("(0.0059 0.00398 0.01)\n(0.0062 0.00398 0.01)\n(0.0062 0.00402 0.01)"));
	const missingRim = (await compare(0.5e-6, 0.5e-6))[0].comparison!.rimUnassignedM2;
	assert.ok(missingRim > 0);
	assert.equal((await compare(0.5e-6 + missingRim / 2, 0.5e-6))[0].comparison!.passed, true);
	writeFileSync(join(polyMesh, "points"), withExterior("(0.0039 0.00398 0.01)\n(0.0042 0.00398 0.01)\n(0.0042 0.00402 0.01)"));
	assert.equal((await compare(0.5e-6 + missingRim / 2, 0.5e-6))[0].comparison!.passed, false);

	assert.ok(Math.abs(areaInDisk([[0, -2], [2, -2], [2, 2], [0, 2]], 1) - Math.PI / 2) < 1e-12);
	console.log("ok CAD net port area comparison, bounded rim allowance, mismatch and missing evidence refusal");
} finally { rmSync(project, { recursive: true, force: true }); }
