import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caseInputsHash, sha256 } from "../src/app/main/simulation-workflow/execution-store.ts";
import { readSavedCheckedMesh } from "../src/app/main/simulation-workflow/saved-checked-mesh.ts";
import type { SimulationExecutionReceipt } from "../src/app/shared/simulation-execution.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { workflowStages } from "../src/workflow/stages.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-checked-mesh-")));
try {
	const task = "task-1";
	const caseId = "checked-mesh";
	const caseDir = join(root, "cases", caseId);
	const taskDir = join(root, ".thermal/simulation-workflow", task);
	const prior: SimulationExecutionReceipt = { attemptId: "earlier", fingerprint: "setup", stage: "failed",
		updatedAt: "", message: "old failure", meshFailure: { phase: "mesh-check", message: "old failure" } };
	const original = JSON.parse(readFileSync(new URL("../tutorials/01-tim-stack/spec.json", import.meta.url), "utf8")) as SimulationSpec;
	const step = "sample STEP bytes";
	const stepPath = "cad/model.step";
	const spec: SimulationSpec = { ...original, geometry: { kind: "cad", file: stepPath, format: "step",
		units: "mm", unitsConfirmedByUser: true, bodies: [] } };
	for (const dir of ["cad", taskDir, ...[".thermal", "constant", "system", "0", "0.orig"].map(name => join(caseDir, name))])
		mkdirSync(dir === "cad" ? join(root, dir) : dir, { recursive: true });
	writeFileSync(join(root, stepPath), step);
	writeFileSync(join(caseDir, ".thermal/case.json"), JSON.stringify({ spec }));
	writeFileSync(join(caseDir, ".thermal/mesh.json"), JSON.stringify({ checkMeshPassed: true, cells: 40, problems: [],
		quality: { mode: "strict", passed: true, exitCode: 0, regions: [{ name: "chip", status: "passed" }] } }));
	const stepSha256 = sha256(step);
	const reference = { version: 1, taskId: task, caseId, previousAttemptId: prior.attemptId, draftRevision: 2,
		stepSha256, inputsSha256: await caseInputsHash(caseDir) };
	const read = (execution = prior, current = spec, revision = 2) =>
		readSavedCheckedMesh(root, task, execution, current, revision, stepSha256);
	assert.equal(await read(), undefined);
	writeFileSync(join(taskDir, "checked-mesh.json"), JSON.stringify(reference));
	const checked = await read();
	assert.deepEqual(checked, { caseId, cells: 40, regions: ["chip"] });
	const stages = workflowStages({ spec, specErrors: [], confirmed: false, meshed: false, meshFailure: prior.message,
		savedMeshCaseId: checked.caseId, decisions: [], reportSupported: true });
	assert.equal(stages.stages.find(stage => stage.id === "mesh")?.status, "done");
	assert.equal(stages.stages.find(stage => stage.id === "solve")?.status, "open");
	assert.equal(await read({ ...prior, attemptId: "later" }), undefined);
	assert.equal(await read(prior, { ...spec, title: "different" }), undefined);
	assert.equal(await read(prior, spec, 3), undefined);
	writeFileSync(join(caseDir, "system/controlDict"), "modified");
	assert.equal(await read(), undefined);
	rmSync(join(caseDir, "system/controlDict"));
	writeFileSync(join(root, stepPath), "replaced STEP");
	assert.equal(await read(), undefined);
	console.log("ok saved mesh status requires an exact original attempt, draft revision and independently preserved Case");
} finally {
	rmSync(root, { recursive: true, force: true });
}
