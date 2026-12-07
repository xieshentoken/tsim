/** Real Pi registration/dispatch and desktop task boundaries, with an isolated measured-issue adapter. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { resolveResources } from "../src/app/main/resources.ts";
import { chatHistory } from "../src/app/main/chat-history.ts";
import { CAD_PREPROCESSING_NOTICE, deliverCadPreprocessingFeedback } from "../src/app/main/simulation-workflow/cad-preprocessing-feedback.ts";
import type { ConversationSimulation } from "../src/app/main/simulation-workflow/host.ts";
import type { createThermalAgent } from "../src/agent/session.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { CadPreprocessingView } from "../src/app/shared/cad-preprocessing.ts";
import type { GeometryReport } from "../src/engine/types.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

// Match the application's text loader for bundled notebooks while exercising source modules directly.
const notebookLoader = registerHooks({ load(url, context, nextLoad) {
	if (url.endsWith(".ipynb")) return { format: "module", source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};`, shortCircuit: true };
	return nextLoad(url, context);
} });
const { AgentHost } = await import("../src/app/main/agent-host.ts");
notebookLoader.deregister();

process.env.PI_OFFLINE = "1";
let network = 0, approvals = 0, computations = 0;
globalThis.fetch = async () => { network++; throw new Error("No provider or network request in CAD Pi acceptance."); };
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cad-pi-")));
const home = homeLayout(join(scratch, "home")); ensureHome(home);
writeFileSync(join(home.agent, "models.json"), JSON.stringify({ providers: { fixture: {
	api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-placeholder",
	models: [{ id: "cad-review", name: "Offline CAD review", reasoning: false, contextWindow: 1000000, maxTokens: 1024 }],
} } }));
const events: AgentEvent[] = [];
const host = new AgentHost(home, { ...resolveResources(false, "", resolve(".")), computerUse: undefined }, {
	agentEvent: event => events.push(event), view() {}, reviewRequest() { approvals++; }, meshRequest() { approvals++; },
});
type Agent = Awaited<ReturnType<typeof createThermalAgent>>;
const internal = host as unknown as { agent: Agent; workflow: ConversationSimulation };
const fixture: GeometryReport = { format: "step", lengthUnit: "mm", bodyCount: 1, families: [], overlaps: [], notes: [], mesher: "gmsh",
	overlapCheck: { complete: true, testedPairs: 0 },
	bodies: [{ cadName: "COLDPLATE_CU", minMm: [0, 0, 0], maxMm: [10, 10, 2], volumeMm3: 200, thinnestMm: 2, boxShaped: true }] };
function streamReply(model: Parameters<Agent["session"]["agent"]["streamFunction"]>[0], content: AssistantMessage["content"]) {
	const stopReason = content.some(item => item.type === "toolCall") ? "toolUse" : "stop";
	const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
		timestamp: Date.now(), content, stopReason,
		usage: { input: 100, output: 20, totalTokens: 120, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } };
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: stopReason, message }); stream.end(); });
	return stream;
}
try {
	await host.open("default"); await host.selectModel("fixture", "cad-review", "off");
	const taskId = host.tasks().activeId;
	const bytes = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
	const source = join(scratch, "fixture.step"); writeFileSync(source, bytes);
	const imported = host.importModels([source]);
	(internal.workflow.engineerSetup as unknown as { engine: object }).engine = { inspectGeometry: async () => fixture };
	await host.simulationWorkflowAction({ project: "default", taskId }, { kind: "engineer-bind-project", revision: 0, file: imported.paths[0]! });
	const spec = JSON.parse(readFileSync(new URL("../examples/cold-plate.spec.json", import.meta.url), "utf8"));
	spec.geometry.file = imported.paths[0]!; internal.agent.state.restoreDraft(spec);
	const review = internal.workflow.modelReview.view()!;
	const view: CadPreprocessingView = {
		identity: review.identity, sourceSha256: review.sourceSha256, taskId, settingsSha256: "b".repeat(64),
		issues: [{ id: "fixture:conflict", title: "Fixture material conflict", kind: "material-conflict", severity: "error", regions: ["coldPlate"],
			precision: "point", pointMm: [1, 2, 0.5], actualMaterials: ["copper", "air"], expectedMaterial: "copper",
			evidence: { label: "Controlled fixture witness", sourceSha256: review.sourceSha256, scope: "Synthetic point only" },
			protection: ["Preserve positive air gaps"] }],
	};
	const issue = view.issues[0];
	issue.boundsMm = { min: [0, 1, 0.1], max: [2, 3, 0.9] }; issue.toleranceMm = 0.001;
	issue.face = { bodyIndex: 0, faceIndex: 12, trianglesMm: Array(90_000).fill(123456789.125) };
	issue.evidence.file = "/Users/private-person/large-source.step";
	issue.proposal = { operation: "junction", parameters: { window: { regions: ["coldPlate", "fixtureCover"], minMm: [0, 1, 0.1], maxMm: [2, 3, 0.9] },
		owner: "coldPlate", meshSizeMm: 0.1, witnesses: [{ pointMm: [1, 2, 0.7], expectedRegion: "air" }] } };
	view.candidate = { id: "fixture-candidate", issueId: issue.id, runId: "fixture-run", status: "blocked", canAdopt: false,
		message: "Inspect /Users/private-person/local/candidate.step in the native review.",
		blockers: ["Unverified correspondence at /private/tmp/native-output/receipt.json", "Pending /srv/custom/probe.json"], bindings: [], scope: "Controlled local fixture only" };
	(view as unknown as Record<string, unknown>).unrelatedGeometry = Array(30_000).fill(987654321);
	const calls: string[] = [];
	// The geometry/evidence service is tested separately with real receipts. This adapter isolates Pi policy and handoff.
	const adapter = internal.workflow.cadPreprocessing as unknown as { view: (...args: any[]) => Promise<CadPreprocessingView>; select: (...args: any[]) => Promise<CadPreprocessingView>; prepare: (...args: any[]) => Promise<CadPreprocessingView> };
	adapter.view = async () => { calls.push("list"); return structuredClone(view); };
	adapter.select = async (identity: string, issueId: string) => {
		assert.equal(identity, view.identity); assert.equal(issueId, view.issues[0].id); calls.push("select"); view.selectedIssueId = issueId; return structuredClone(view);
	};
	adapter.prepare = async (identity: string, issueId: string) => {
		assert.equal(identity, view.identity); assert.equal(issueId, view.issues[0].id); calls.push("prepare"); return structuredClone(view);
	};
	const noCompute = () => { computations++; throw new Error("Pi issue handoff cannot run geometry, mesh or solver work."); };
	(internal.workflow.modelReview as unknown as { engine: object }).engine = { inspectGeometry: noCompute, generateCase: noCompute, mesh: noCompute, startRun: noCompute };
	const session = internal.agent.session, tool = session.getToolDefinition("cad_preprocessing")!;
	assert.ok(tool && session.getActiveToolNames().includes("cad_preprocessing"));
	const context = () => session.extensionRunner.createToolContext("test", undefined);
	const modelReview = session.getToolDefinition("open_model_review")!;
	await modelReview.execute("occt-navigation", { step: "inspection", targetId: "occt-heal" }, undefined, undefined, context());
	assert.deepEqual(events.findLast(event => event.kind === "openModelReview"), {
		kind: "openModelReview", project: "default", taskId, identity: review.identity, step: "inspection", targetId: "occt-heal",
	});
	await assert.rejects(modelReview.execute("occt-no-inventory", { step: "inspection", targetId: "occt-heal:0" },
		undefined, undefined, context()), /assembly inventory/);
	const paired = { receiptFile: ".thermal/paired-result.json", receiptSha256: "b".repeat(64) };
	const updateSpec = session.getToolDefinition("update_spec")!;
	for (const [path, value] of [["/mesh/pairedReplacement", paired], ["/mesh", { pairedReplacement: paired }]] as const)
		await assert.rejects(updateSpec.execute("paired-bypass", { changes: [{ path, value, source: "user", rationale: "Attempt to bypass the native CAD review." }] }, undefined, undefined, context()), /native CAD review controls/);
	const selected = { identity: view.identity, issueId: view.issues[0].id };
	assert.ok(Value.Check(tool.parameters, { action: "prepare", ...selected }));
	for (const invalid of [{ action: "adopt", ...selected }, { action: "generate", ...selected }, { action: "prepare" },
		{ action: "prepare", ...selected, confirmed: true }, { action: "select", ...selected, pointMm: [0, 0, 0] }]) {
		assert.equal(Value.Check(tool.parameters, invalid), false);
	}
	let turn = 0;
	session.agent.streamFunction = (model, input) => {
		assert.ok(JSON.stringify(input.messages).includes("检查 J6 壳体与罩体，保留气隙"));
		for (const result of input.messages) {
			if (result.role !== "toolResult" || result.toolName !== "cad_preprocessing") continue;
			const body = result.content.filter(part => part.type === "text").map(part => part.text).join("");
			const summary = JSON.parse(body);
			assert.deepEqual(JSON.parse(JSON.stringify(result.details)), summary, "Tool details contain the same compact evidence, never native geometry buffers.");
			assert.ok(body.length < 6000, "Only bounded CAD evidence reaches Pi, even with large native triangle buffers.");
			assert.equal(summary.identity, view.identity); assert.equal(summary.issues[0].id, issue.id);
			assert.equal(summary.units.length, "mm"); assert.deepEqual(summary.issues[0].pointMm, issue.pointMm);
			assert.deepEqual(summary.issues[0].boundsMm, issue.boundsMm); assert.equal(summary.issues[0].toleranceMm, 0.001);
			assert.deepEqual(summary.issues[0].face, { bodyIndex: 0, faceIndex: 12 });
			assert.deepEqual(summary.issues[0].protection, issue.protection);
			assert.deepEqual(summary.issues[0].nextActions, ["select", "prepare"]);
			assert.equal(summary.issues[0].proposal.owner, "coldPlate");
			assert.equal(summary.candidate.canAdopt, false); assert.ok(summary.candidate.blockers[0].includes("Unverified correspondence"));
			assert.doesNotMatch(body, /trianglesMm|123456789|987654321|unrelatedGeometry|\/Users\/|\/private\/|\/srv\//);
		}
		const action = ["list", "select", "prepare"][turn++];
		return streamReply(model, action ? [{ type: "toolCall", id: `cad-${turn}`, name: "cad_preprocessing",
			arguments: action === "list" ? { action } : { action, ...selected } }] : [{ type: "text", text: "已定位证据并准备原生参数审查，等待用户确认。" }]);
	};
	await host.prompt("检查 J6 壳体与罩体，保留气隙");
	assert.equal(turn, 4); assert.deepEqual(calls, ["list", "select", "prepare"]);
	assert.deepEqual(events.filter(event => event.kind === "openModelReview").slice(-2), ["select", "prepare"].map(() => ({
		kind: "openModelReview", project: "default", taskId, identity: view.identity, step: "inspection", targetId: selected.issueId,
	})));
	assert.equal(approvals, 0); assert.equal(computations, 0);
	await assert.rejects(tool.execute("stale", { action: "select", ...selected, identity: "f".repeat(64) }, undefined, undefined, context()), /changed/);
	await assert.rejects(tool.execute("self-approve", { action: "prepare", ...selected, confirmed: true }, undefined, undefined, context()), /native user actions/);
	assert.equal(calls.length, 3);
	const selectedSource = join(home.projects, "default", review.geometryFile), originalBytes = readFileSync(selectedSource);
	try {
		writeFileSync(selectedSource, Buffer.concat([originalBytes, Buffer.from("changed")]));
		await assert.rejects(tool.execute("changed-source", { action: "list" }, undefined, undefined, context()), /source or setup changed/);
	} finally { writeFileSync(selectedSource, originalBytes); }
	assert.equal(calls.length, 3, "Changed source content is rejected before the CAD service can act.");
	// Native choices persist into the same Pi context and readable history, once each, without a reporting model turn.
	const beforeFeedback = events.filter(event => event.kind === "openModelReview").length;
	const originalAct = internal.workflow.act, originalView = internal.workflow.view.bind(internal.workflow);
	internal.workflow.view = async scope => ({ ...await originalView(scope), cadPreprocessing: structuredClone(view) });
	internal.workflow.act = async action => {
		assert.ok(action.kind.startsWith("cad-preprocessing-"));
		const nativeAction = action.kind === "cad-preprocessing-bind" ? "binding" : action.kind === "cad-preprocessing-reject" ? "rejected" : "adopted";
		view.feedback = { id: `feedback-${nativeAction}`, identity: view.identity, sourceSha256: view.sourceSha256,
			settingsSha256: view.settingsSha256, taskId, candidateId: "fixture-candidate", issueId: selected.issueId,
			action: nativeAction, message: `User ${nativeAction} the controlled candidate.`, createdAt: new Date().toISOString(),
			...(nativeAction === "binding" ? { bindingId: "heat:heater", region: "coldPlate" } : {}) };
		return undefined;
	};
	for (const action of [
		{ kind: "cad-preprocessing-bind" as const, identity: view.identity, candidateId: "fixture-candidate", bindingId: "heat:heater", region: "coldPlate" },
		{ kind: "cad-preprocessing-reject" as const, identity: view.identity, candidateId: "fixture-candidate" },
		{ kind: "cad-preprocessing-adopt" as const, identity: view.identity, candidateId: "fixture-candidate", reviewId: "fixture-review" },
	]) await host.simulationWorkflowAction({ project: "default", taskId }, action);
	assert.equal(turn, 4, "Native decisions do not call a provider or create a model turn.");
	const notices = () => session.sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === CAD_PREPROCESSING_NOTICE);
	assert.equal(notices().length, 3);
	assert.equal(await deliverCadPreprocessingFeedback(session, taskId, view.sourceSha256, view.feedback), undefined);
	assert.equal(await deliverCadPreprocessingFeedback(session, "other-task", view.sourceSha256, { ...view.feedback!, id: "foreign-feedback" }), undefined);
	assert.equal(await deliverCadPreprocessingFeedback(session, taskId, "f".repeat(64), { ...view.feedback!, id: "other-source" }), undefined);
	assert.equal(notices().length, 3);
	assert.equal(chatHistory(session.sessionManager).filter(item => item.kind === "notice" && item.text.startsWith("CAD review")).length, 3);
	assert.equal(events.filter(event => event.kind === "openModelReview").length, beforeFeedback, "Native feedback cannot take focus from a manually selected view.");
	session.agent.streamFunction = (model, input) => {
		assert.ok(JSON.stringify(input.messages).includes('"bindingId":"heat:heater"'));
		assert.ok(JSON.stringify(input.messages).includes('"action":"adopted"'));
		return streamReply(model, [{ type: "text", text: "已收到原生绑定与采用决定。" }]);
	};
	await host.prompt("继续读取刚才的原生决定。");
	internal.workflow.act = originalAct;
	// A saved tool from an old task cannot discover or mutate the newly opened task, even with action list.
	await host.taskAction({ kind: "create", title: "Other controlled task" });
	await assert.rejects(tool.execute("old-session", { action: "list" }, undefined, undefined, context()), /task changed/);
	await host.taskAction({ kind: "switch", id: taskId });
	assert.equal(chatHistory(internal.agent.session.sessionManager).filter(item => item.kind === "notice" && item.text.startsWith("CAD review")).length, 3);
	assert.equal(network, 0); assert.equal(approvals, 0); assert.equal(computations, 0);
	console.log("ok actual Pi CAD issue list/select/prepare dispatch; source/task guards; native binding/reject/adopt persisted in original context and reopen history; no geometry computation, approvals, solver or provider requests");
} finally { await host.dispose(); rmSync(scratch, { recursive: true, force: true }); }
