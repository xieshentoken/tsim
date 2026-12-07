/** Actual Pi/AgentHost tool dispatch; offline provider stream, native approvals remain unavailable to Pi. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { ModelReviewStep } from "../src/app/shared/model-operation-review.ts";
import type { WorkflowAction } from "../src/app/shared/simulation-workflow.ts";
import type { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import type { createThermalAgent } from "../src/agent/session.ts";
import type { AppUi, GeometryReport, SimulationEngine } from "../src/engine/types.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import { SYSTEM_PROMPT } from "../src/agent/system-prompt.ts";
import { nativeActionReviewStep } from "../src/app/main/model-review-navigation.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

process.env.PI_OFFLINE = "1";
let network = 0, approvals = 0, operations = 0;
globalThis.fetch = async () => { network++; throw new Error("No provider or external requests in model-review navigation acceptance."); };
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-model-review-tool-")));
const home = homeLayout(join(scratch, "home")); ensureHome(home);
writeFileSync(join(home.agent, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-placeholder",
	models: [{ id: "navigation", name: "Offline navigation", reasoning: false, contextWindow: 1000000, maxTokens: 1024 }] } } }));
const events: AgentEvent[] = [];
const host = new AgentHost(home, { ...resolveResources(false, "", resolve(".")), computerUse: undefined }, {
	agentEvent: event => events.push(event), view() {}, reviewRequest() { approvals++; }, meshRequest() { approvals++; },
});
type Agent = Awaited<ReturnType<typeof createThermalAgent>>;
const internal = host as unknown as { agent: Agent; workflow: ConversationSimulation };
const fixture: GeometryReport = { format: "step", lengthUnit: "mm", bodyCount: 1, families: [], overlaps: [], notes: [], mesher: "gmsh",
	overlapCheck: { complete: true, testedPairs: 0 },
	bodies: [{ cadName: "COLDPLATE_CU", minMm: [0, 0, 0], maxMm: [10, 10, 2], volumeMm3: 200, thinnestMm: 2, boxShaped: true }] };

try {
	assert.match(SYSTEM_PROMPT, /call open_model_review with step inspection, domains, ports, interfaces or mesh/);
	await host.open("default");
	await host.selectModel("fixture", "navigation", "off");
	const tool = () => internal.agent.session.getToolDefinition("open_model_review")!;
	const context = () => internal.agent.session.extensionRunner.createToolContext("test", undefined);
	assert.ok(tool() && internal.agent.session.getActiveToolNames().includes("open_model_review"));
	assert.equal(((await tool().execute("empty", { step: "inspection" }, undefined, undefined, context())).details as { requested: boolean }).requested, false);
	const taskId = host.tasks().activeId;
	const source = join(scratch, "review.step"), bytes = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
	writeFileSync(source, bytes);
	const imported = host.importModels([source]);
	(internal.workflow.engineerSetup as unknown as { engine: { inspectGeometry(): Promise<GeometryReport> } }).engine = { inspectGeometry: async () => fixture };
	await host.simulationWorkflowAction({ project: "default", taskId }, { kind: "engineer-bind-project", revision: 0, file: imported.paths[0]! });
	const forbidden = () => { operations++; throw new Error("Navigation cannot inspect, mesh or solve."); };
	(internal.workflow.modelReview as unknown as { engine: object }).engine = {
		inspectGeometry: forbidden, prepareConformalMesh: forbidden, generateCase: forbidden, mesh: forbidden, startRun: forbidden,
	};
	const spec = JSON.parse(readFileSync(new URL("../examples/cold-plate.spec.json", import.meta.url), "utf8"));
	spec.geometry.file = imported.paths[0]!;
	internal.agent.state.restoreDraft(spec);
	await host.simulationWorkflow({ project: "default", taskId });
	const originalHash = internal.agent.state.hash();
	const originalGate = internal.agent.state.gate("generate_case", {});
	const receipt = join(home.projects, "default", ".thermal/simulation-workflow", taskId, "model-review.json");
	assert.equal(existsSync(receipt), false);
	const selectedReview = internal.workflow.modelReview.view()!;
	const selectedIdentity = selectedReview.identity;
	let calls = 0;
	for (const [prompt, step, targetId] of [
		["检查当前 geometry，并打开右侧几何检查。", "inspection", "coldPlate"],
		["请复核 coldPlate 的计算域和材料。", "domains", "coldPlate"],
		["请核对 inlet 进出口的位置和法向。", "ports", "inlet"],
		["请复核 chip 与 tim 的接触界面。", "interfaces", "chip:tim"],
		["请打开 coldPlate 网格质量复核，先不要重划分。", "mesh", "coldPlate"],
	] as Array<[string, ModelReviewStep, string]>) {
		let turn = 0;
		internal.agent.session.agent.streamFunction = (model, input) => {
			turn++;
			assert.ok(JSON.stringify(input.messages).includes(prompt));
			const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: turn === 1 ? [{ type: "toolCall", id: `review-${calls++}`, name: "open_model_review", arguments: { step, targetId, identity: selectedIdentity } }]
					: [{ type: "text", text: "已请求打开当前模型的原生审查；尚未确认或执行。" }], stopReason: turn === 1 ? "toolUse" : "stop",
				usage: { input: 100, output: 30, totalTokens: 130, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } };
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(); });
			return stream;
		};
		await host.prompt(prompt);
		assert.equal(turn, 2, "Actual Pi tool dispatch returns one read-only receipt.");
		const navigation = events.filter(event => event.kind === "openModelReview").at(-1);
		assert.deepEqual(navigation, { kind: "openModelReview", project: "default", taskId, identity: selectedIdentity, step, targetId });
		assert.equal(internal.agent.state.hash(), originalHash);
		assert.equal(internal.agent.state.gate("generate_case", {}), originalGate);
		assert.equal(existsSync(receipt), false, "Tool requests cannot create native confirmation evidence.");
	}
	for (const [changes, step] of [
		[[{ path: "/title", value: "Renamed" }], undefined],
		[[{ path: "/physics/initialTemperatureC", value: 26 }], undefined],
		[[{ path: "/boundaries/0/condition/temperatureC", value: 27 }], undefined],
		[[{ path: "/materials/copper/name", value: "Reviewed copper" }], "domains"],
		[[{ path: "/fluidDomain/ports/0/xMm", value: -29 }], "ports"],
		[[{ path: "/interfaces/0/resistance/m2KPerW", value: 0.00002 }], "interfaces"],
		[[{ path: "/mesh/resolution", value: "fine" }], "mesh"],
		[[{ path: "/geometry/units", value: "m" }], "inspection"],
		[[{ path: "/materials/copper/name", value: "Copper final" }, { path: "/mesh/resolution", value: "coarse" }, { path: "/fluidDomain/ports/0/xMm", value: -28 }], "domains"],
	] as Array<[Array<{ path: string; value: string | number }>, ModelReviewStep | undefined]>) {
		const count = events.filter(event => event.kind === "openModelReview").length;
		let turn = 0;
		internal.agent.session.agent.streamFunction = model => {
			const first = turn++ === 0;
			const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: first ? [{ type: "toolCall", id: `edit-${calls++}`, name: "update_spec", arguments: { changes: changes.map(change => ({ ...change, source: "user", rationale: "Offline operation navigation regression" })) } }]
					: [{ type: "text", text: "已更新草案，等待原生审查。" }], stopReason: first ? "toolUse" : "stop",
				usage: { input: 100, output: 20, totalTokens: 120, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } };
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(); });
			return stream;
		};
		await host.prompt("按本次输入更新设置，并保留原生确认。");
		const navigation = events.filter(event => event.kind === "openModelReview");
		assert.equal(navigation.length, count + (step ? 1 : 0));
		if (step) assert.deepEqual(navigation.at(-1), { kind: "openModelReview", project: "default", taskId, identity: internal.workflow.modelReview.view()!.identity, step });
	}
	internal.agent.state.restoreDraft(spec);
	assert.equal(internal.agent.state.hash(), originalHash);
	// Exercise the host's successful action-return boundary with a new view identity, without native calculations.
	const originalAct = internal.workflow.act, originalCad = internal.workflow.actCad;
	const operation = async () => { internal.agent.state.restoreDraft({ ...internal.agent.state.draft, title: `Native action ${calls++}` }); return undefined; };
	internal.workflow.act = operation;
	internal.workflow.actCad = operation;
	for (const [action, step] of [
		[{ kind: "cad-adopt", planId: "x", reviewId: "y", reviewedSettings: true }, "domains"],
		[{ kind: "model-review-edit", identity: selectedIdentity, edit: { kind: "region", regionId: "coldPlate", role: "solid", material: "copper" } }, "domains"],
		[{ kind: "model-review-edit", identity: selectedIdentity, edit: { kind: "swap-ports", first: "inlet", second: "outlet" } }, "ports"],
		[{ kind: "prepare", revision: 1, specHash: "a".repeat(64) }, "mesh"],
		[{ kind: "case-preparation-approve-mesh", id: "x", revision: 1, specHash: "a".repeat(64) }, "mesh"],
		[{ kind: "cad-prepare-mesh", planId: "x", meshRevision: 1, specHash: "a".repeat(64) }, "mesh"],
	] as Array<[WorkflowAction, ModelReviewStep]>) {
		const previous = internal.workflow.modelReview.view()!.identity;
		const view = await host.simulationWorkflowAction({ project: "default", taskId }, action);
		assert.notEqual(view.modelReview!.identity, previous);
		assert.deepEqual(events.filter(event => event.kind === "openModelReview").at(-1), { kind: "openModelReview", project: "default", taskId, identity: view.modelReview!.identity, step });
	}
	internal.workflow.act = originalAct;
	internal.workflow.actCad = originalCad;
	internal.agent.state.restoreDraft(spec);
	// An actual Pi inspection populates native evidence once; confirmation uses that same check.
	let inspections = 0;
	const reviewControl = internal.workflow.modelReview as unknown as { engine: { inspectGeometry(file: string): Promise<GeometryReport> };
		investigate(): Promise<void>; guided(): undefined };
	reviewControl.investigate = async () => {};
	reviewControl.guided = () => undefined;
	const inspectionEngine = { inspectGeometry: async () => { inspections++; return fixture; } };
	reviewControl.engine = inspectionEngine;
	const inspector = internal.agent.session.getToolDefinition("inspect_geometry")!;
	assert.equal(internal.workflow.modelReview.view()!.steps[0].status, "blocked");
	const inspected = await inspector.execute("native-inspection", { file: selectedReview.geometryFile }, undefined, undefined, context());
	assert.deepEqual(inspected.details, fixture);
	assert.equal(inspections, 1);
	assert.equal(internal.workflow.modelReview.view()!.steps[0].status, "pending", "The matching Pi inspection is ready for native user confirmation.");
	assert.deepEqual(events.filter(event => event.kind === "openModelReview").at(-1), {
		kind: "openModelReview", project: "default", taskId, identity: selectedIdentity, step: "inspection",
	});
	const navigationBeforeConfirm = events.filter(event => event.kind === "openModelReview").length;
	await host.simulationWorkflowAction({ project: "default", taskId }, { kind: "model-review-confirm", identity: selectedIdentity, step: "inspection" });
	assert.equal(events.filter(event => event.kind === "openModelReview").length, navigationBeforeConfirm, "Confirmation itself never repeats navigation or starts a following operation.");
	assert.equal(internal.workflow.modelReview.view()!.steps[0].status, "confirmed");
	assert.equal(inspections, 1, "The native confirm action must reuse Pi's check without repeating inspection.");
	assert.equal(nativeActionReviewStep({ kind: "model-review-confirm", identity: selectedIdentity, step: "inspection" }), undefined);
	assert.equal(nativeActionReviewStep({ kind: "cad-adopt", planId: "x", reviewId: "y", reviewedSettings: true }), "domains");
	assert.equal(nativeActionReviewStep({ kind: "model-review-edit", identity: selectedIdentity, edit: { kind: "region", regionId: "coldPlate", role: "solid", material: "copper" } }), "domains");
	assert.equal(nativeActionReviewStep({ kind: "model-review-edit", identity: selectedIdentity, edit: { kind: "swap-ports", first: "inlet", second: "outlet" } }), "ports");
	assert.equal(nativeActionReviewStep({ kind: "prepare", revision: 1, specHash: "a".repeat(64) }), "mesh");
	const confirmedReceipt = readFileSync(receipt, "utf8");
	const alias = internal.workflow.store.get().model!.projectFile;
	assert.notEqual(alias, selectedReview.geometryFile);
	assert.deepEqual((await inspector.execute("frozen-source-alias", { file: alias }, undefined, undefined, context())).details, fixture);
	assert.equal(inspections, 2);
	assert.equal(readFileSync(receipt, "utf8"), confirmedReceipt, "A verified same-SHA frozen alias preserves the same native confirmation evidence.");
	const fallbackInspector = createThermalTools({ state: internal.agent.state, engine: inspectionEngine as unknown as SimulationEngine,
		ui: (host as unknown as { ui(): AppUi }).ui() }).find(row => row.name === "inspect_geometry")!;
	await fallbackInspector.execute("other-source", { file: "other.step" }, undefined, undefined, context());
	assert.equal(inspections, 3, "Another source uses the original engine inspection fallback.");
	assert.equal(readFileSync(receipt, "utf8"), confirmedReceipt, "Another source cannot replace or confirm the selected model review.");
	const previousEvents = events.filter(event => event.kind === "openModelReview").length;
	await assert.rejects(tool().execute("approve", { step: "mesh", confirmed: true }, undefined, undefined, context()), /approvals are native user actions/);
	await assert.rejects(tool().execute("unknown", { step: "solve" }, undefined, undefined, context()), /Invalid/);
	await assert.rejects(tool().execute("stale", { step: "domains", identity: "f".repeat(64) }, undefined, undefined, context()), /review changed/);
	writeFileSync(join(home.projects, "default", internal.workflow.store.get().model!.projectFile), bytes + "changed");
	await assert.rejects(tool().execute("tampered", { step: "ports" }, undefined, undefined, context()), /STEP or task changed/);
	assert.equal(events.filter(event => event.kind === "openModelReview").length, previousEvents);
	assert.equal(approvals, 0); assert.equal(operations, 0); assert.equal(network, 0);
	assert.equal(existsSync(join(home.projects, "default", "cases")), false);
	console.log("ok  Explicit geometry/domain/port/interface/mesh prompts dispatch actual Pi navigation tool; matching inspect_geometry shares native evidence ready for user confirmation without a repeated check; other-source fallback preserves the selected review; stale/self-approval rejected; no meshing, solver or provider calls");
} finally { await host.dispose(); rmSync(scratch, { recursive: true, force: true }); }
