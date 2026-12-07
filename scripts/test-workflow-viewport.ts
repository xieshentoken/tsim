import assert from "node:assert/strict";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import type { MeshReport } from "../src/engine/types.ts";
import type { SimulationExecutionReceipt } from "../src/app/shared/simulation-execution.ts";
import type { WorkflowView } from "../src/app/shared/simulation-workflow.ts";
import { viewportArtifact } from "../src/app/main/simulation-workflow/viewport-artifact.ts";
import { recordWorkflowFailure } from "../src/app/main/simulation-workflow/workflow-failure-notice.ts";
import { chatHistory } from "../src/app/main/chat-history.ts";

const quality = { mode: "strict" as const, passed: true, exitCode: 0, problems: [],
	regions: [{ name: "plate", status: "passed" as const, cells: 600, findings: [] }] };
const mesh: MeshReport = { cells: 600, checkMeshPassed: true, problems: [],
	regions: [{ name: "plate", kind: "solid", cells: 600 }], quality };
const ready: SimulationExecutionReceipt = { attemptId: "attempt", fingerprint: "approved", stage: "mesh_ready",
	updatedAt: "2026-11-28T00:00:00Z", message: "Mesh ready", mesh };
const artifact = (receipt: SimulationExecutionReceipt) => viewportArtifact("approved", receipt);
assert.equal(artifact(ready)?.kind, "mesh");
assert.equal(artifact({ ...ready, mesh: { ...mesh, quality: undefined } }), undefined);
assert.equal(artifact({ ...ready, mesh: { ...mesh, quality: { ...quality, exitCode: 1 } } }), undefined);
assert.equal(artifact({ ...ready, fingerprint: "previous-settings" }), undefined);
assert.equal(artifact({ ...ready, stage: "failed" }), undefined);

const verified: SimulationExecutionReceipt = { ...ready, stage: "verified",
	run: { runId: "fixture@10", state: "converged", iteration: 10, residuals: {}, logTail: [] },
	verification: [{ name: "Heat balance", status: "pass", detail: "Within limit" }],
	metrics: [{ metric: "maxTemperature", value: 56, unit: "degC" }] };
assert.equal(artifact(verified)?.kind, "result");
assert.equal(artifact({ ...verified, stage: "running" }), undefined);
assert.equal(artifact({ ...verified, verification: [{ name: "Heat balance", status: "fail", detail: "Over limit" }] }), undefined);
assert.equal(artifact({ ...verified, verification: [], metrics: [] }), undefined);

const sessionManager = SessionManager.inMemory();
const session = { sessionManager } as AgentSession;
const failure: SimulationExecutionReceipt = { ...ready, stage: "failed", message: "HXT 3D mesh failed", meshFailure: {
	message: "HXT 3D mesh failed", phase: "mesh", gmsh: { command: "mesh", sourceSha256: "a".repeat(64), surfaces: [{
		tag: 6048, centroidMm: [12.5, -2, 3], boundsMm: [12, 13, -3, -1, 2, 4], areaMm2: 0.2, elementCount: 0, nodeCount: 3,
	}] },
} };
const view: WorkflowView = { execution: failure, models: [], setupProblems: [],
	draft: { version: 1, taskId: "task", title: "Viewport test", revision: 1, fields: [] } };
const notice = recordWorkflowFailure(session, view, "approved");
assert.match(notice!.text, /HXT 3D mesh failed/);
assert.match(notice!.text, /Gmsh face 6048 .* \(12\.5, -2, 3\) mm/);
assert.equal(recordWorkflowFailure(session, view, "approved"), undefined);
assert.deepEqual(chatHistory(sessionManager), [notice]);
console.log("PASS strict mesh, verified result, stale evidence and persisted original-task failure notice");
