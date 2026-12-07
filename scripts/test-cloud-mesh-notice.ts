import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../src/agent/task-store.ts";
import { chatHistory } from "../src/app/main/chat-history.ts";
import { recordCloudMeshNotice } from "../src/app/main/simulation-workflow/cloud-mesh-notice.ts";
import type { CloudResidentMesh } from "../src/app/shared/cloud-job.ts";

const projectDir = mkdtempSync(join(tmpdir(), "thermal-cloud-mesh-notice-"));
try {
	const tasks = new TaskStore(projectDir);
	const taskId = tasks.active.id;
	const manager = tasks.manager(taskId);
	const mesh: CloudResidentMesh = { jobId: "fixture-mesh", targetId: "fixture-target", targetLabel: "Isolated runtime",
		cells: 4200, receiptSha256: "a".repeat(64), specHash: "b".repeat(64), revision: 2,
		regions: [{ name: "copper", cells: 2100 }, { name: "air", cells: 2100 }], meshFiles: 15 };
	const entry = recordCloudMeshNotice(manager, mesh);
	assert.match(entry?.text ?? "", /^Cloud mesh accepted on runtime\. 4,200 cells passed strict checkMesh on Isolated runtime/);
	assert.equal(recordCloudMeshNotice(manager, mesh), undefined);
	assert.deepEqual(manager.buildSessionContext().messages, [], "Acceptance notices must stay outside model context.");

	const reopened = new TaskStore(projectDir);
	const savedSession = reopened.manager(taskId);
	assert.deepEqual(chatHistory(savedSession), [entry]);
	assert.equal(recordCloudMeshNotice(savedSession, mesh), undefined);
	assert.deepEqual(chatHistory(reopened.manager(reopened.create("Another task"))), []);
	console.log("One cloud mesh acceptance notice persisted in the original task without entering model context.");
} finally { rmSync(projectDir, { recursive: true, force: true }); }
