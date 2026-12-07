import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectState } from "../src/agent/project-state.ts";
import { TaskModelReview } from "../src/app/main/simulation-workflow/model-operation-review.ts";
import { jsonHash } from "../src/app/main/simulation-workflow/execution-store.ts";
import { nativeWorkflowMessage } from "../src/app/shared/legacy-native-workflow-copy.ts";
import type { SimulationEngine } from "../src/engine/types.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-native-copy-")));
try {
	const taskId = "legacy-review";
	const bytes = "ISO-10303-21;\nEND-ISO-10303-21;\n";
	const source = { file: "cad/用户模型.step", sha256: createHash("sha256").update(bytes).digest("hex"), revision: 1 };
	mkdirSync(join(root, "cad")); writeFileSync(join(root, source.file), bytes);
	const key = jsonHash([taskId, source]);
	const folder = join(root, ".thermal", "simulation-workflow", taskId);
	mkdirSync(folder, { recursive: true });
	const file = join(folder, "model-review.json");
	const receipt = JSON.stringify({ version: 1, taskId, inspection: { key, clear: true,
		message: "2 个实体，0 处重叠，0 处体积异常。重叠检查完整。" }, confirmed: { inspection: key } });
	writeFileSync(file, receipt);
	let inspections = 0;
	const engine = { async inspectGeometry() { inspections++; return { bodyCount: 2, bodies: [{ volumeMm3: 1 }, { volumeMm3: 2 }],
		overlaps: [], overlapCheck: { complete: true }, geometryIssues: [] }; } } as unknown as SimulationEngine;
	const review = new TaskModelReview(new ProjectState(root, "v2512"), taskId, engine,
		() => source, () => undefined, () => { throw new Error("Unexpected draft write"); }, () => undefined,
		async () => {}, () => { throw new Error("Unexpected edit"); });
	const view = review.view()!;
	assert.equal(view.steps[0].message, "2 solids, 0 overlaps, 0 volume issues. Overlap check complete.");
	assert.equal(view.steps[0].status, "confirmed", "Language presentation preserves native approval receipts.");
	assert.equal(view.geometryFile, source.file, "User-provided file names remain unchanged.");
	assert.equal(readFileSync(file, "utf8"), receipt, "Displaying an old task does not migrate or rewrite records.");
	assert.equal(inspections, 0, "Reopening only reads the saved review.");
	await review.inspect(view.identity);
	assert.equal(inspections, 1);
	assert.equal(review.view()!.steps[0].status, "confirmed", "A matching explicit reinspection preserves approval when only the app language changed.");
	assert.equal(readFileSync(file, "utf8"), receipt, "Unchanged factual inspection preserves the original receipt bytes.");
	assert.equal(nativeWorkflowMessage("用户的中文说明"), "用户的中文说明");
	assert.equal(nativeWorkflowMessage("toString"), "toString");
	assert.equal(nativeWorkflowMessage("prefix: 2 个实体，0 处重叠，0 处体积异常。重叠检查完整。"), "prefix: 2 个实体，0 处重叠，0 处体积异常。重叠检查完整。", "Only complete known application messages match.");
	assert.match(nativeWorkflowMessage("原生有效性检查无法确认安全的自动修复（铜板）。请查看诊断定位缺陷，或导入修订 STEP 后重新检查。"), /repair \(铜板\)/);
	assert.match(nativeWorkflowMessage("原生有效性检查无法确认安全的自动修复：检查覆盖不完整。请查看诊断定位缺陷，或导入修订 STEP 后重新检查。"), /coverage is incomplete/);
	console.log("PASS legacy native workflow presentation: English status, original confirmations, user names and records; no engine calls on reopen, unchanged explicit reinspection preserves approval");
} finally { rmSync(root, { recursive: true, force: true }); }
