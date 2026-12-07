import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { CasePreparationReceipt } from "../src/app/shared/case-preparation.ts";
import type { SimulationExecutionReceipt } from "../src/app/shared/simulation-execution.ts";
import { TaskAnalysisWorkflow } from "../src/app/main/simulation-workflow/analysis-workflow.ts";
import { meshDiagnosis } from "../src/app/main/simulation-workflow/analysis-mesh-diagnosis.ts";

const projectDir = mkdtempSync(join(realpathSync(tmpdir()), "thermal-analysis-"));
let basis = { sourceFile: "cad/fixture.step", sourceSha256: "a".repeat(64), draftRevision: 1, specHash: "b".repeat(64) };
const fingerprint = "c".repeat(64);
const attemptId = "77e0ab2c-a0ae-44a8-a98d-216d7bb0c8ed";
const prepId = "77e0ab2c-a0ae-44a8-a98d-216d7bb0c8ee";
const otherId = "77e0ab2c-a0ae-44a8-a98d-216d7bb0c8ef";
let setupReady = false;
let prep: CasePreparationReceipt | undefined;
let execution: SimulationExecutionReceipt | undefined;
let inspectionBlocked = false;
let inspectionWaits = false;
let starts = 0;
let inspections = 0;
let stopped = 0;
const fixtureCase = { directory: `cases/thermal-11111111-${attemptId}`, attemptId, inputsSha256: "d".repeat(64) };

function workflow(taskId: string) {
	return new TaskAnalysisWorkflow({
		projectDir, taskId, readBasis: () => basis, setupReady: () => setupReady,
		investigate: async (_basis, signal) => {
			inspections++;
			if (inspectionWaits) await wait(10000, undefined, { signal });
			return { findings: [], geometryBlocked: inspectionBlocked, setupBlocked: !setupReady };
		},
		preparation: {
			status: () => prep,
			async start() {
				starts++;
				return prep = { id: prepId, stage: inspectionBlocked ? "cad_review" : "setup_review",
					setupFingerprint: fingerprint, sourceFile: basis.sourceFile, sourceSha256: basis.sourceSha256, message: "Native review" };
			},
			cancel(id) {
				assert.equal(prep?.id, id);
				return prep = { ...prep!, stage: "cancelled" };
			},
		},
		execution: {
			status: async () => execution,
			stop: async current => { assert.equal(current, attemptId); stopped++; return execution; },
		},
	});
}

try {
	let task = workflow("main");
	const notReady = await task.start();
	assert.equal(notReady.stage, "needs_inputs");
	assert.equal(starts, 0);
	assert.equal((await task.start()).id, notReady.id);
	assert.equal(inspections, 1);

	basis = { ...basis, draftRevision: 2 };
	setupReady = true;
	inspectionBlocked = true;
	const awaitingRepair = await task.start();
	assert.equal(awaitingRepair.stage, "awaiting_cad");
	assert.notEqual(awaitingRepair.id, notReady.id);
	assert.equal(starts, 1);
	task = workflow("main");
	await task.resume();
	assert.equal((await task.status())?.stage, "awaiting_cad");
	assert.equal((await task.start()).id, awaitingRepair.id);
	assert.equal(starts, 1);
	const approval = task.approvalTarget();
	basis = { ...basis, specHash: "e".repeat(64) };
	assert.equal((await task.status())?.stage, "stale");
	task.approvedSetupChange(approval);
	prep = { ...prep!, stage: "setup_review" };
	assert.equal((await task.status())?.stage, "awaiting_setup");

	prep = { ...prep, stage: "mesh_ready", case: fixtureCase };
	task.solverApproval(otherId, fingerprint);
	execution = { attemptId, fingerprint, stage: "running", message: "solver", updatedAt: new Date().toISOString() };
	assert.equal((await task.status())?.stage, "awaiting_solver");
	task.solverApproval(attemptId, fingerprint);
	assert.equal((await task.status())?.stage, "solving");
	task = workflow("main");
	await task.resume();
	assert.equal((await task.status())?.stage, "solving");
	assert.equal(starts, 1);
	assert.equal((await task.cancel(awaitingRepair.id)).stage, "cancelled");
	assert.equal(stopped, 1);
	assert.equal((await task.cancel(awaitingRepair.id)).stage, "cancelled");
	assert.equal(stopped, 1);
	console.log("ok source-bound plan, matching native approvals, reopening, stale inputs, single cancellation");

	const meshFailure = { phase: "mesh-check", message: "checkMesh failed", caseDirectory: fixtureCase.directory };
	const retryProposal = { id: "recorded-retry", failedAttemptId: attemptId,
		change: { path: "/mesh/mesher", from: "rectilinear", to: "gmsh" }, targets: [] } as const;
	const review: CasePreparationReceipt = {
		...prep, stage: "mesh_repair_review", meshFailure,
		meshRepair: { ...retryProposal, targets: [] },
	};
	const failed: SimulationExecutionReceipt = { ...execution, stage: "failed", meshFailure };
	assert.equal(meshDiagnosis(review, failed)?.retryId, retryProposal.id);
	assert.equal(meshDiagnosis({ ...review, stage: "blocked" }, failed)?.retryId, undefined);
	assert.equal(meshDiagnosis({ ...review, stage: "mesh_ready" }, failed), undefined);
	assert.equal(meshDiagnosis(review, { ...failed, attemptId: otherId })?.retryId, undefined);
	assert.equal(meshDiagnosis(review)?.retryId, undefined);
	console.log("ok mesh diagnosis links a retry only to the active matching failed attempt");

	setupReady = false;
	inspectionWaits = true;
	execution = undefined;
	const interrupted = workflow("interrupted");
	const active = interrupted.start();
	assert.equal((await interrupted.status())?.stage, "checking");
	await interrupted.stopActive();
	await active;
	inspectionWaits = false;
	const resumed = workflow("interrupted");
	await resumed.resume();
	assert.equal((await resumed.status())?.stage, "needs_inputs");
	console.log("ok interrupted read-only STEP inspection resumes without a solver or duplicate Case");
} finally {
	rmSync(projectDir, { recursive: true, force: true });
}
