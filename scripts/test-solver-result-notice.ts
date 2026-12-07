import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../src/agent/task-store.ts";
import { recordSolverResult, savedHotspotComponent, solverResultItem } from "../src/app/main/simulation-workflow/solver-result-notice.ts";
import { chatHistory } from "../src/app/main/chat-history.ts";
import { solverReportCommand, solverResultMatches } from "../src/app/shared/solver-result.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import type { SimulationExecutionReceipt } from "../src/app/shared/simulation-execution.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-result-notice-")));
try {
	const savedCadSpec = JSON.parse(readFileSync(new URL("../tutorials/02-heated-plate/spec.json", import.meta.url), "utf8")) as SimulationSpec;
	savedCadSpec.geometry = { kind: "cad", file: "cad/frozen.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: [{ id: "part1", cadName: "COPPER_PLATE", role: "solid", material: "copper" }] };
	const originalHotspot = { metric: "maxTemperature", value: 65.2, unit: "°C", where: "part1 at (0.25, 0.25, 0) mm" };
	assert.deepEqual(savedHotspotComponent(originalHotspot, savedCadSpec), { region: "part1", cadName: "COPPER_PLATE" });
	assert.equal(savedHotspotComponent(originalHotspot, undefined), undefined);
	assert.equal(savedHotspotComponent({ ...originalHotspot, where: "part10 at (0, 0, 0) mm" }, savedCadSpec), undefined);
	for (const bodies of [
		[{ ...savedCadSpec.geometry.bodies[0]!, cadName: "COPPER*" }],
		[{ ...savedCadSpec.geometry.bodies[0]!, role: "ignore" as const }],
		[savedCadSpec.geometry.bodies[0]!, { ...savedCadSpec.geometry.bodies[0]!, cadName: "OTHER_PLATE" }],
	]) assert.equal(savedHotspotComponent(originalHotspot, { ...savedCadSpec, geometry: { ...savedCadSpec.geometry, bodies } }), undefined);
	const mappedStore = new TaskStore(join(scratch, "mapping"));
	const mappedTask = mappedStore.active.id;
	const mapped = recordSolverResult(mappedStore.manager(mappedTask), { attemptId: "mapped", fingerprint: "a".repeat(64), stage: "verified", message: "Verified", updatedAt: "2026-11-25",
		run: { runId: "mapped@1", state: "converged", iteration: 1, residuals: {}, logTail: [] }, metrics: [originalHotspot], verification: [{ name: "Energy", status: "pass", detail: "Balanced" }] },
		{ project: scratch, taskId: mappedTask }, savedCadSpec)!;
	assert.deepEqual(mapped.evidence?.hottestComponent, { region: "part1", cadName: "COPPER_PLATE" });
	assert.equal(mapped.evidence?.hottest?.where, originalHotspot.where);
	assert.ok(mapped.text.includes("COPPER_PLATE"));
	assert.deepEqual(mapped.evidence?.checks, []);
	const legacyGuidance = "请核对最高温位置与验证警告。需要时可手动导出本次运行的仿真报告。";
	const legacyData = { text: `Simulation completed.\n${legacyGuidance}\n用户自定义文字`, outcome: "completed", runId: mapped.runId,
		evidence: { ...mapped.evidence!, guidance: legacyGuidance, hottestComponent: { region: "part1", cadName: "铜板" } } };
	const legacyJson = JSON.stringify(legacyData);
	const legacyMapped = solverResultItem({ id: "legacy-evidence", timestamp: "2026-11-01", data: legacyData })!;
	assert.match(legacyMapped.evidence!.guidance, /highest-temperature location/);
	assert.equal(legacyMapped.evidence!.hottestComponent!.cadName, "铜板");
	assert.match(legacyMapped.text, /用户自定义文字/);
	assert.equal(JSON.stringify(legacyData), legacyJson, "Presenting historical app guidance preserves the source evidence.");
	assert.deepEqual(chatHistory(new TaskStore(join(scratch, "mapping")).manager(mappedTask)), [mapped]);
	console.log("ok  Saved exact CAD mapping resolves component while preserving raw location; missing, wildcard, ignored and ambiguous mappings stay unresolved, passes are not warnings");
	const store = new TaskStore(scratch);
	const taskId = store.active.id;
	const manager = store.manager(taskId);
	const scope = { project: scratch, taskId };
	const result: SimulationExecutionReceipt = {
		attemptId: "attempt-1", fingerprint: "a".repeat(64), stage: "verified", message: "Saved solver results passed verification.", updatedAt: new Date().toISOString(),
		run: { runId: "case-1@1234", state: "converged", iteration: 30, residuals: {}, logTail: [] },
		verification: [{ name: "Energy balance", status: "warning", detail: "Heat imbalance 1.2%; review the boundary heat flux." },
			{ name: "Analytical comparison", status: "notApplicable", detail: "No exact reference exists for this shape." }],
		metrics: [{ metric: "maxTemperature", value: 65.2, unit: "°C", where: "copper at (1, 2, 3) mm" }],
	};
	const notice = recordSolverResult(manager, result, scope)!;
	assert.equal(notice.outcome, "completed");
	assert.deepEqual(notice.evidence?.hottest, result.metrics![0]);
	assert.ok(notice.text.includes("Energy balance — Heat imbalance 1.2%"));
	assert.equal(solverReportCommand(notice.evidence, scope), "/reportsim case-1@1234");
	assert.equal(solverReportCommand(notice.evidence, { ...scope, taskId: "other" }), undefined);
	assert.equal(solverReportCommand(notice.evidence, { ...scope, project: "/other" }), undefined);
	assert.equal(solverResultMatches(notice.evidence, undefined), false);
	assert.equal(recordSolverResult(manager, result, scope), undefined);
	const reopened = new TaskStore(scratch).manager(taskId);
	assert.deepEqual(chatHistory(reopened), [notice]);
	assert.equal(recordSolverResult(reopened, result, scope), undefined);
	console.log("ok  Verified native result persists exact temperature, position, warning details and scoped manual /reportsim action; reopen is idempotent");

	const next = recordSolverResult(reopened, { ...result, attemptId: "attempt-2", run: { ...result.run!, runId: "case-2@5678" } }, scope)!;
	assert.equal(next.evidence?.attemptId, "attempt-2");
	assert.equal(solverReportCommand(chatHistory(reopened)[0].kind === "solverResult" ? (chatHistory(reopened)[0] as typeof notice).evidence : undefined, scope), "/reportsim case-1@1234");
	assert.equal(solverReportCommand(next.evidence, scope), "/reportsim case-2@5678");
	console.log("ok  A rerun creates a new receipt and each historical export still names its own saved run");

	for (const [number, patch, outcome] of [
		[3, { stage: "failed", run: { ...result.run!, state: "diverged" } }, "failed"],
		[4, { stage: "failed", run: { ...result.run!, state: "stopped" } }, "stopped"],
		[5, { metrics: [] }, "failed"],
		[6, { verification: [] }, "failed"],
		[7, { verification: [{ name: "Textbook", status: "notApplicable", detail: "No reference" }] }, "failed"],
		[8, { verification: [{ name: "Energy", status: "fail", detail: "20% imbalance" }] }, "failed"],
	] as const) {
		const receipt = { ...result, ...patch, run: { ...(patch.run ?? result.run!), runId: `case-${number}@1234` } } as SimulationExecutionReceipt;
		const item = recordSolverResult(reopened, receipt, scope)!;
		assert.equal(item.outcome, outcome);
		assert.equal(item.evidence?.reportEligible, false);
		assert.equal(solverReportCommand(item.evidence, scope), undefined);
		assert.ok(item.evidence?.guidance.includes("separat"));
	}
	const failedThenVerified = { ...result, run: { ...result.run!, runId: "retry@1234" }, stage: "failed", verification: [{ name: "Energy", status: "fail", detail: "Missing heat balance" }] } as SimulationExecutionReceipt;
	const first = recordSolverResult(reopened, failedThenVerified, scope)!;
	assert.equal(first.outcome, "failed");
	const updated = recordSolverResult(reopened, { ...result, run: failedThenVerified.run }, scope)!;
	assert.equal(updated.outcome, "completed");
	const restored = chatHistory(new TaskStore(scratch).manager(taskId));
	assert.equal(restored.filter(item => item.kind === "solverResult" && item.evidence?.runId === "retry@1234").length, 1);
	assert.ok(restored.some(item => item.kind === "solverResult" && item.entryId === updated.entryId));
	assert.equal(recordSolverResult(reopened, { ...result, run: failedThenVerified.run }, scope), undefined);
	console.log("ok  Verification updates keep persisted evidence but display one current result summary per run");
	console.log("ok  Stopped, diverged, missing metrics/checks, all-inapplicable and failed verification refuse report actions");

	const noMax = recordSolverResult(reopened, { ...result, run: { ...result.run!, runId: "case-9@1" }, metrics: [{ metric: "warpage", value: 0.2, unit: "mm" }] }, scope)!;
	assert.equal(noMax.outcome, "completed");
	assert.equal(noMax.evidence?.hottest, undefined);
	assert.ok(noMax.text.includes("Highest temperature unavailable"));
	const old = solverResultItem({ id: "legacy", timestamp: "2026-11-01", data: { text: "Existing result receipt", outcome: "completed", runId: "old@1" } })!;
	assert.equal(old.text, "Existing result receipt");
	assert.equal(old.evidence, undefined);
	assert.equal(old.runId, "old@1", "The persisted legacy run can be resolved for a task-scoped mesh preview.");
	const malformed = solverResultItem({ id: "invalid", timestamp: "2026-11-01", data: { text: "Run old@1", outcome: "completed", runId: "../old@1" } })!;
	assert.equal(malformed.runId, undefined, "Only an explicit, valid run ID may reach the historical mesh action.");
	assert.equal(solverReportCommand(old.evidence, scope), undefined);
	console.log("ok  Missing temperature is explicit and legacy text receipts remain readable without inferred actions");
} finally { rmSync(scratch, { recursive: true, force: true }); }
