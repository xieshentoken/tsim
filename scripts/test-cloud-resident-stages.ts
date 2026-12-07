import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentStore } from "../src/agent/attachments/store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { workflowTools } from "../src/agent/workflow-tools.ts";
import { CloudJobStore, jobApprovalDigest, type CloudJobRecord } from "../src/app/main/simulation-workflow/cloud-job-store.ts";
import { sha256 } from "../src/app/main/simulation-workflow/execution-store.ts";
import { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import type { StageId, StageState } from "../src/workflow/stages.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "thermal-resident-stages-"));
const taskId = "resident-status";
const now = new Date().toISOString();
const target = { id: "fixture-linux", label: "isolated Linux v2512", maxCores: 2, maxMemoryGiB: 8, maxWallMinutes: 120 };

try {
	const input = join(root, "source.step");
	writeFileSync(input, "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
	const attachments = new AttachmentStore(root, taskId);
	const { attachments: [model], errors } = await attachments.import([input]);
	assert.deepEqual(errors, []);
	assert.ok(model);
	attachments.markSent([model.id]);
	const state = new ProjectState(root, "v2512");
	const forbidRuntime = new Proxy({}, { get(_target, name) { throw new Error(`Workflow observation attempted to call ${String(name)}.`); } }) as never;
	const open = () => new ConversationSimulation(state, taskId, attachments, forbidRuntime, true);
	const host = open();
	const condition = { key: "sink", label: "Sink temperature", candidates: [{ kind: "assumed" as const, value: 20, unit: "°C", note: "Synthetic status history only." }] };
	const draft = await host.store.update({ revision: 0, title: "Cloud stage fixture", fields: [condition] });
	assert.ok(draft.model);
	state.restoreDraft({
		schemaVersion: "0.1", title: "Retained mesh status fixture", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: draft.model.projectFile, format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: [{ id: "plate", cadName: "PLATE", role: "solid", material: "copper" }] },
		materials: { copper: { kind: "solid", name: "Copper", densityKgPerM3: 8940, specificHeatJPerKgK: 385,
			conductivity: { kind: "isotropic", wPerMK: 388 }, source: { kind: "library", libraryId: "copper" } } },
		heatSources: [], interfaces: [], assumptions: [],
		boundaries: [{ id: "sink", where: { kind: "bodyFace", body: "plate", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 20 } }],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher: "rectilinear", resolution: "coarse", maxCells: 1000, boundaryLayers: false }, outputs: { metrics: ["maxTemperature"], probes: [] },
	});
	const { setup, setupProblems } = host.setupReview();
	assert.deepEqual(setupProblems, []);
	assert.ok(setup);
	state.markMeshFailed(["old local checkMesh failure"]);
	state.noteRun("local-failed@1", "failed");

	const store = new CloudJobStore(root, taskId);
	const meshId = randomUUID();
	const residentMesh = { jobId: meshId, targetId: target.id, targetLabel: target.label, specHash: setup.hash,
		revision: draft.revision, cells: 24, receiptSha256: sha256("fixture acceptance"), meshFiles: 5, regions: [{ name: "plate", cells: 24 }] };
	const resources = { targetId: target.id, cores: 1 as const, memoryGiB: 2, wallMinutes: 15 };
	const visibleJob: Omit<CloudJobRecord, "id" | "request" | "status"> = {
		version: 1, taskId, fingerprint: setup.hash, targetIdentity: "fixture-assignment", destinationIdentity: sha256("fixture assignment"),
		inputFingerprint: sha256("fixture input"), offer: { target, cells: 24, inputBytes: 1000, estimatedMemoryGiB: 0.5 },
		updatedAt: now, approvedAt: now, message: "The remote job is running.", residentMesh,
	};
	const saveJob = (id: string, request: CloudJobRecord["request"], status: CloudJobRecord["status"]) => {
		const next: CloudJobRecord = { ...visibleJob, id, request, status, exportId: id, remoteJobId: id };
		next.approvalDigest = jobApprovalDigest(next);
		store.create(next);
		store.claim(id);
		return join(store.directory(id), "job.json");
	};
	const meshRecord = saveJob(meshId, { ...resources, kind: "mesh", retainOnTarget: true, revision: draft.revision, specHash: setup.hash }, "imported");
	const acceptedRecord = readFileSync(meshRecord, "utf8");
	const readStageTool = async (workflow: ConversationSimulation) => {
		const definition = workflowTools(state, workflow.link()).find(tool => tool.name === "workflow_status")!;
		const execute = definition.execute as (...args: unknown[]) => Promise<{ content: Array<{ text: string }>;
			details: { current?: StageId; stages: StageState[] } }>;
		return execute("status-test", {}, undefined, undefined, undefined);
	};

	const reopened = open();
	const accepted = await readStageTool(reopened);
	const desktop = await reopened.view();
	assert.deepEqual(accepted.details.stages, desktop.stages?.stages);
	assert.equal(accepted.details.current, "solve");
	assert.equal(desktop.execution, undefined, "Remote mesh acceptance must not expose a local solver attempt.");
	assert.equal(desktop.checkedMesh, undefined, "Remote mesh acceptance must not expose a local Case.");
	assert.match(accepted.content[0]!.text, /DONE\s+Mesh: 24 cells passed strict checkMesh.*isolated Linux v2512/);
	assert.match(accepted.content[0]!.text, /OPEN\s+Solve: Prepare and separately approve an in-place solver/);
	assert.match(accepted.content[0]!.text, new RegExp(`receipt SHA-256 ${residentMesh.receiptSha256}`));
	assert.doesNotMatch(accepted.content[0]!.text, /old local checkMesh failure|local-failed@1|Ready: the latest run is verified/);
	assert.equal(readFileSync(meshRecord, "utf8"), acceptedRecord, "Stage reads must be read-only.");

	const solveId = randomUUID();
	const solveRequest = { ...resources, kind: "resident-solve" as const, meshJobId: meshId };
	saveJob(solveId, solveRequest, "running");
	assert.match((await readStageTool(reopened)).content[0]!.text, /ACTIVE\s+Solve: The remote job is running/);
	saveJob(solveId, solveRequest, "succeeded");
	const solved = await readStageTool(reopened);
	assert.equal(solved.details.current, "verify");
	assert.match(solved.content[0]!.text, /OPEN\s+Verify: Download and verify the full result before reporting/);
	assert.doesNotMatch(solved.content[0]!.text, /local-failed@1|Ready: the latest run is verified/);

	await host.store.update({ revision: draft.revision, title: "New setup revision", fields: [condition] });
	const changed = await readStageTool(reopened);
	assert.doesNotMatch(changed.content[0]!.text, /isolated Linux v2512|receipt SHA-256|in-place solver/);
	console.log("The registered workflow_status tool and desktop stages read the exact task's retained mesh and solver approval, even with an earlier local failure.");
} finally { rmSync(root, { recursive: true, force: true }); }
