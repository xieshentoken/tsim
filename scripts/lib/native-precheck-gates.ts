/** Workflow approval and direct native launch guards against a copied, strictly checked pin-fin Case. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { TaskSimulationExecution } from "../../src/app/main/simulation-workflow/execution.ts";
import { caseInputsHash, jsonHash, readNativeJson, SimulationExecutionStore, type ExecutionRecord } from "../../src/app/main/simulation-workflow/execution-store.ts";
import { LocalEngine } from "../../src/engine/local-engine.ts";
import { caseDirectory } from "../../src/engine/case-directory.ts";
import type { RuntimeAdapter } from "../../src/engine/runtime.ts";
import type { MeshReport, ResourceEstimate } from "../../src/engine/types.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";

export async function nativePrecheckGates(options: {
	project: string; pristine: string; fixtures: Record<string, string>; cadSha256: string;
	snapshot(folder: string): unknown;
}) {
	const { project, pristine, fixtures, cadSha256, snapshot } = options;
	const meta = JSON.parse(readFileSync(join(pristine, ".thermal/case.json"), "utf8")) as { spec: SimulationSpec };
	const mesh = JSON.parse(readFileSync(join(pristine, ".thermal/mesh.json"), "utf8")) as MeshReport;
	let runtimeStarts = 0, runtimeCommands = 0, approvedDispatches = 0;
	const runtime: RuntimeAdapter = {
		description: "No-process acceptance fence",
		run: async () => { runtimeCommands++; throw new Error("Native guard must reject before any runtime command"); },
		start: () => { runtimeStarts++; throw new Error("Thermal solver process creation is forbidden in this acceptance"); },
	};
	const engine = new LocalEngine({ projectDir: project, runtime, calibrate: false, localModelBytes: async () => 0 });
	const results: Record<string, unknown> = {};
	for (const [name, corrupt] of Object.entries(fixtures).filter(([name]) => name !== "pristine")) {
		const taskId = `native-precheck-${name}`, attemptId = randomUUID();
		const caseDir = caseDirectory(project, meta.spec, attemptId);
		cpSync(pristine, caseDir, { recursive: true, errorOnExist: true, force: false });
		const store = new SimulationExecutionStore(project, taskId), fingerprint = jsonHash({ taskId, spec: meta.spec, cadSha256 });
		const record: ExecutionRecord = { version: 1, taskId, attemptId, fingerprint, stage: "mesh_ready", caseName: basename(caseDir),
			specHash: jsonHash(meta.spec), caseHash: readNativeJson(join(caseDir, ".thermal/case.json")).hash,
			meshHash: readNativeJson(join(caseDir, ".thermal/mesh.json")).hash, inputsHash: await caseInputsHash(caseDir),
			sourceSha256: cadSha256, mesh, message: "Strict native pin-fin mesh sealed before isolated fault injection.", updatedAt: new Date().toISOString() };
		store.write(record);
		let allowSimulatedDispatch = false;
		const estimate: ResourceEstimate = { cells: mesh.cells, cores: 1, memoryGB: .2, runtimeMinutes: [0, 1], timingSource: "acceptance-only",
			fitsBudget: true, conflicts: [], notes: [] };
		// Preparation is already native and sealed. Only resource estimation and process dispatch are fenced.
		const workflow = new TaskSimulationExecution({ projectDir: project, taskId,
			readSetup: () => ({ fingerprint, spec: meta.spec, cadSha256, strictMesh: true }),
			engine: {
				estimateResources: async () => estimate,
				generateCase: engine.generateCase.bind(engine), mesh: engine.mesh.bind(engine), prepareInitialization: engine.prepareInitialization.bind(engine),
				verify: engine.verify.bind(engine), metrics: engine.metrics.bind(engine), stopRun: engine.stopRun.bind(engine),
				startRun: async dir => { assert.equal(allowSimulatedDispatch, true, "Corrupt Case must never reach process dispatch"); approvedDispatches++; return `${basename(dir)}@1`; },
				runStatus: async runId => ({ runId, state: "running", iteration: 0, residuals: {}, logTail: [] }),
			} });
		const sealed = snapshot(caseDir);
		assert.equal((await workflow.precheck(attemptId, fingerprint)).passed, true);
		assert.deepEqual(snapshot(caseDir), sealed, "Checking sealed pristine input never mutates Case");
		assert.equal(workflow.hasStartClaim(attemptId, fingerprint), false);
		const pristineFiles = snapshot(pristine) as Record<string, { sha256: string }>;
		const corruptFiles = snapshot(corrupt) as Record<string, { sha256: string }>;
		for (const file of Object.keys(pristineFiles).filter(file => !corruptFiles[file])) rmSync(join(caseDir, file));
		for (const file of Object.keys(corruptFiles).filter(file => !pristineFiles[file] || corruptFiles[file].sha256 !== pristineFiles[file].sha256)) {
			mkdirSync(join(caseDir, file, ".."), { recursive: true });
			cpSync(join(corrupt, file), join(caseDir, file));
		}
		const faulted = snapshot(caseDir), savedRecord = readFileSync(join(project, ".thermal/simulation-workflow", taskId, "execution.json"));
		const report = await workflow.precheck(attemptId, fingerprint);
		assert.equal(report.passed, false);
		assert.ok(report.issues.some(issue => issue.code === "workflow_identity"), "Precheck must preserve the original seal");
		const blocked = await workflow.start(attemptId, fingerprint);
		assert.equal(blocked.stage, "mesh_ready");
		assert.equal(blocked.precheck?.passed, false);
		assert.equal(workflow.hasStartClaim(attemptId, fingerprint), false);
		assert.deepEqual(snapshot(caseDir), faulted, "Blocked workflow launch must preserve every Case file");
		assert.deepEqual(readFileSync(join(project, ".thermal/simulation-workflow", taskId, "execution.json")), savedRecord, "Blocked launch must not alter approval receipt");
		// Bypassing the workflow still hits LocalEngine's own guard before cleanup/decomposition/process creation.
		await assert.rejects(engine.startRun(caseDir), /Solver precheck blocked/i);
		assert.deepEqual(snapshot(caseDir), faulted, "Direct native guard must reject before deleting saved output or decomposition");
		assert.equal(runtimeCommands, 0);
		assert.equal(runtimeStarts, 0);
		// Restore exact sealed bytes, retain original attempt and approval, and recheck without launching.
		rmSync(caseDir, { recursive: true });
		cpSync(pristine, caseDir, { recursive: true, errorOnExist: true, force: false });
		const restored = await workflow.precheck(attemptId, fingerprint);
		assert.equal(restored.passed, true);
		assert.equal(await caseInputsHash(caseDir), record.inputsHash);
		assert.ok(await workflow.checkedCase(fingerprint, attemptId));
		assert.equal(workflow.hasStartClaim(attemptId, fingerprint), false);
		assert.deepEqual(snapshot(caseDir), sealed);
		// Explicitly simulate approved workflow dispatch once. This does not call the native runtime.
		allowSimulatedDispatch = true;
		assert.equal((await workflow.start(attemptId, fingerprint)).stage, "running");
		assert.equal(workflow.hasStartClaim(attemptId, fingerprint), true);
		results[name] = { attemptId, caseDir, sealedInputsHash: record.inputsHash, blocked: report, restored,
			blockedLaunchStage: blocked.stage, blockedClaim: false, blockedCaseUnchanged: true, directNativeBlocked: true, simulatedApprovedDispatch: true };
	}
	return { results, runtimeCommands, thermalSolverStarts: runtimeStarts, simulatedApprovedDispatches: approvedDispatches };
}
