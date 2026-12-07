import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { TaskContinuation } from "../src/app/main/collaboration/continuation.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { TaskStore } from "../src/agent/task-store.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import { createThermalAgent } from "../src/agent/session.ts";
import { hashJson } from "../src/collaboration/json.ts";
import { openCollaboration } from "../src/collaboration/service.ts";
import { caseDirectory, initializeCaseDirectory } from "../src/engine/case-directory.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import type { Engines } from "../src/engine/engines.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

const repo = resolve(import.meta.dirname, "..");
const home = homeLayout(collaborationTestHome());
ensureHome(home);
const project = "p5-test", projectDir = join(home.projects, project);
const fixture = JSON.parse(readFileSync(join(repo, "examples/cold-plate.spec.json"), "utf8"));
mkdirSync(join(projectDir, "cad"), { recursive: true });
writeFileSync(join(projectDir, fixture.geometry.file), "Synthetic CAD fixture; no geometry operation allowed.");
const tasks = new TaskStore(projectDir);
const original = tasks.active.id;
const alternate = tasks.create("Independent task");
tasks.checkpoint({ draft: fixture }, original);
tasks.checkpoint({ draft: { ...fixture, title: "Independent task" } }, alternate);
const target = { project, taskId: original };
const host = new AgentHost(home, resolveResources(false, "", repo), {
	agentEvent() {}, reviewRequest() {}, meshRequest() {}, view() {},
});
assert.equal(findRuntime(home), undefined);
await host.open(project);
assert.equal((await host.status()).runtime.openfoam, undefined);
assert.equal(host.collaboration.tasks().activeId, original);
assert.throws(() => host.continuation.assertReady(target), /OpenFOAM runtime/);
console.log("ok no runtime leaves the task and collaboration available while continuation is blocked");

const service = openCollaboration(host.collaboration.resolve(target).context);
const runner = new TaskContinuation();
let promptCount = 0;
let solverClaims = 0;
let failBeforePrompt = false;
const fakeEngine = {
	waitForRun: async () => ({ state: "converged" }),
	verify: async () => [{ name: "Synthetic evidence", status: "pass", detail: "Fixture only" }],
} as unknown as Engines;
const state = new ProjectState(projectDir, "v2512");
writeFileSync(join(home.agent, "models.json"), JSON.stringify({ providers: { fixture: {
	api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-placeholder", models: [{ id: "read-only" }],
} } }), { mode: 0o600 });
const agent = await createThermalAgent({
	projectDir, agentDir: home.agent, skillsDir: join(repo, "skills"), runtimeVersion: "v2512", engine: fakeEngine,
	ui: {
		reviewSpec: async () => { throw new Error("No spec approval is requested by this persistence fixture."); },
		chooseMesh: async () => { throw new Error("No mesh is requested by this persistence fixture."); },
		showView: async () => undefined,
	},
	sessionManager: tasks.manager(original), state,
});
const realPrompt = agent.session.prompt.bind(agent.session);
const simulatedRunPrompt: typeof agent.session.prompt = async (text, options) => {
	promptCount++;
	if (failBeforePrompt) throw new Error("Fixture: rejected before Pi accepted or persisted the prompt.");
	assert.match(text, /Continue the adopted ThermalSim candidate/);
	assert.match(text, /explanation\.md.*SHA-256/);
	assert.match(text, /Local setup instructions from the user:\nSet up the fixture only\./);
	if (text.includes("Follow the corrected instructions below.")) {
		assert.equal(state.hasCurrentMeshChoice(), false);
		assert.match(state.gate("generate_case", {}) ?? "", /not confirmed/);
		assert.match(state.gate("mesh_case", {}) ?? "", /missing or older/);
		assert.match(state.gate("run_solver", { action: "start" }) ?? "", /missing or older/);
		assert.ok(state.caseDir?.endsWith("/preserved-case"));
	}
	options?.preflightResult?.("started");
	agent.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
	const tools = runner.tools()!;
	tools.onStage?.("choose_mesh");
	const spec = state.spec()!;
	const oldCase = caseDirectory(projectDir, spec);
	initializeCaseDirectory(oldCase);
	writeFileSync(join(oldCase, "previous-result"), "kept");
	const dir = caseDirectory(projectDir, spec, tools.caseKey);
	initializeCaseDirectory(dir, tools.caseKey);
	assert.throws(() => initializeCaseDirectory(dir, tools.caseKey), /EEXIST/);
	const records = join(dir, ".thermal");
	mkdirSync(records);
	writeFileSync(join(records, "case.json"), JSON.stringify({ spec }));
	tools.claimRun(dir, spec);
	solverClaims++;
	assert.throws(() => tools.claimRun(dir, spec), { code: "REVISION_CONFLICT" });
	const runId = `${dir.split("/").at(-1)}@100`;
	tools.onRunStarted(runId);
	writeFileSync(join(records, "run.json"), JSON.stringify({ runId, state: "converged" }));
	assert.equal(readFileSync(join(oldCase, "previous-result"), "utf8"), "kept");
};
agent.session.prompt = simulatedRunPrompt;
let linked: string | undefined;
const continuation = {
	assertReady() {}, isActive: runner.isActive,
	start(request: Parameters<TaskContinuation["start"]>[0]) {
		const saved = new TaskStore(projectDir).get(original).draft!;
		if (!request.previousAttemptId) state.restoreDraft(saved);
		runner.start(request, {
			session: agent.session, state, engine: fakeEngine,
			checkpointRun: runId => { linked = runId; }, onPromptStarted() {}, onSettled() {}, notice() {},
		});
	},
};
const desktop = collaborationCoordinator(host.collaboration, undefined, continuation);
async function candidate(powerW: number) {
	const binding = desktop.publish(desktop.preview({ target, kind: "setup", instructions: "Review only GPU input.",
		settings: [{ kind: "heatSourcePower", id: "gpuPower" }], materialIds: [], references: [] }).id);
	const snapshot = service.getShared(binding);
	const receipt = service.submit({ ...binding, idempotencyKey: randomUUID(), proposal: {
		kind: "setup", markdown: "Fixture proposal.", evidence: [], assumptions: [], unresolvedIssues: [],
		changes: [{ kind: "heatSourcePower", heatSourceId: "gpuPower", powerW }],
	} }, host.collaboration.basis(target, snapshot.shared));
	await desktop.validate(target, binding, receipt.resultId);
	return { binding, id: receipt.resultId };
}

try {
	const a = await candidate(151);
	await host.taskAction({ kind: "switch", id: alternate });
	assert.throws(() => desktop.adoptAndContinue(target, a.binding, a.id, true), { code: "TARGET_INACTIVE" });
	await host.taskAction({ kind: "switch", id: original });
	assert.throws(() => desktop.continueSimulation(target, a.binding, a.id), /Adopt this candidate/);
	failBeforePrompt = true;
	desktop.adoptAndContinue(target, a.binding, a.id, true);
	await runner.settled();
	assert.equal(desktop.result(target, a.binding.requestId, a.id).continuation?.retryable, true);
	desktop.revoke(target, a.binding);
	failBeforePrompt = false;
	desktop.continueSimulation(target, a.binding, a.id, "Set up the fixture only.");
	desktop.continueSimulation(target, a.binding, a.id, "Must not duplicate.");
	await runner.settled();
	const result = desktop.result(target, a.binding.requestId, a.id);
	assert.equal(result.decision, "applied");
	assert.equal(result.continuation?.runId, linked);
	assert.equal(result.continuation?.runState, "converged", result.continuation?.message ?? "The run did not converge.");
	assert.equal(result.continuation?.runAvailable, true);
	assert.equal(result.continuation?.status, "completed");
	assert.throws(() => desktop.continueSimulation(target, a.binding, a.id, "Must not repeat a finished run.", result.continuation!.attemptId), { code: "REVISION_CONFLICT" });
	assert.equal(promptCount, 2);
	assert.equal(agent.session.sessionManager.getEntries().filter(entry => entry.type === "message" && entry.message.role === "user").length, 1);
	assert.equal(new TaskStore(projectDir).get(alternate).draft?.title, "Independent task");
	console.log("ok offline continue after adoption, original task, one durable prompt and run association, safe explicit retry, prior case preserved");

	const b = await candidate(152);
	desktop.adopt(target, b.binding, b.id, true);
	const adoption = service.getLocalHistory(b.binding.requestId).decisions.get(b.id);
	assert.equal(adoption?.status, "applied");
	if (adoption?.status !== "applied") throw new Error("Expected adoption");
	const attemptId = randomUUID(), recordedAt = new Date().toISOString();
	service.recordContinuation(b.binding, { kind: "continuation_intent", intent: {
		attemptId, resultId: b.id, adoptionId: adoption.intent.adoptionId, promptHash: "a".repeat(64), createdAt: recordedAt,
	} });
	const bind = { attemptId, resultId: b.id, recordedAt };
	service.recordContinuation(b.binding, { kind: "continuation_prompt", ...bind });
	state.restoreDraft(new TaskStore(projectDir).get(original).draft!);
	const spec = state.spec()!;
	const caseDir = caseDirectory(projectDir, spec, attemptId);
	const caseName = caseDir.split("/").at(-1)!;
	const recoveredId = `${caseName}@200`;
	service.recordContinuation(b.binding, { kind: "continuation_claim", ...bind, caseName, specHash: hashJson(spec) });
	mkdirSync(join(caseDir, ".thermal"), { recursive: true });
	writeFileSync(join(caseDir, ".thermal", "case.json"), JSON.stringify({ spec }));
	writeFileSync(join(caseDir, ".thermal", "run.json"), JSON.stringify({ runId: recoveredId, state: "converged" }));
	const recovered = desktop.result(target, b.binding.requestId, b.id).continuation;
	assert.equal(recovered?.status, "uncertain");
	assert.equal(recovered?.runId, recoveredId);
	assert.equal(recovered?.runAvailable, true);
	assert.throws(() => desktop.continueSimulation(target, b.binding, b.id, "Must not correct an uncertain run.", attemptId), { code: "REVISION_CONFLICT" });
	desktop.continueSimulation(target, b.binding, b.id, "Must not replay.");
	assert.equal(promptCount, 2);
	console.log("ok interrupted solver association recovered by allocated path and exact spec; no replay or inferred verification");

	const c = await candidate(153);
	const model = agent.modelRuntime.getModel("fixture", "read-only");
	assert.ok(model);
	await agent.session.setModel(model);
	agent.session.prompt = realPrompt;
	let providerObservation: ReturnType<typeof service.getResultState>["continuation"];
	let requests = 0;
	agent.session.agent.streamFunction = (selected) => {
		requests++;
		providerObservation = service.getResultState(c.binding, c.id).continuation;
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant", api: selected.api, provider: selected.provider, model: selected.id,
			content: [{ type: "text", text: "A setup value is still missing." }], stopReason: "stop", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); });
		return stream;
	};
	desktop.adoptAndContinue(target, c.binding, c.id, true);
	const pending = service.getResultState(c.binding, c.id).continuation!;
	assert.equal(pending.status, "pending");
	assert.throws(() => desktop.continueSimulation(target, c.binding, c.id, "Must not interrupt a pending continuation.", pending.intent.attemptId), { code: "REVISION_CONFLICT" });
	await runner.settled();
	assert.equal(requests, 1);
	assert.equal(providerObservation?.status, "started");
	assert.equal(providerObservation?.stage, "setup");
	assert.equal(providerObservation?.promptSaved, true);
	const declined = desktop.result(target, c.binding.requestId, c.id).continuation;
	assert.equal(declined?.status, "failed");
	assert.equal(declined?.retryable, undefined);
	assert.equal(declined?.canCorrect, true);
	assert.equal(declined?.attemptId, pending.intent.attemptId);
	desktop.continueSimulation(target, c.binding, c.id, "Must not resend a saved instruction.");
	assert.equal(requests, 1);
	console.log("ok real Pi dispatch receipt is durable before the first provider response, even without tool calls");

	const previous = declined.attemptId;
	assert.throws(() => desktop.continueSimulation(target, c.binding, c.id, "   ", previous), /corrected instructions/);
	assert.throws(() => desktop.continueSimulation(target, c.binding, c.id, "Set up the fixture only.", randomUUID()), { code: "REVISION_CONFLICT" });
	const originalState = (host as unknown as { agent: { state: ProjectState } }).agent.state;
	const unchanged = structuredClone(originalState.draft);
	originalState.applyChanges([{ path: "/title", value: "Partly edited setup", source: "user", rationale: "Fixture" }]);
	assert.throws(() => desktop.continueSimulation(target, c.binding, c.id, "Set up the fixture only.", previous), { code: "REVISION_CONFLICT" });
	assert.match(desktop.result(target, c.binding.requestId, c.id).continuationBlockedReason ?? "", /revision changed/);
	originalState.restoreDraft(unchanged);
	assert.equal(service.getResultState(c.binding, c.id).continuation?.intent.attemptId, previous);
	assert.equal(solverClaims, 1);

	const preserved = join(projectDir, "cases", "preserved-case");
	state.markCaseGenerated(preserved);
	state.markMeshChosen();
	state.markConfirmed();
	state.markMeshed();
	state.recordEstimate({ cells: 1000, memoryGB: 0.1, runtimeMinutes: [0, 1], cores: 1, timingSource: "fixture", fitsBudget: true, conflicts: [], notes: [] });
	assert.equal(state.gate("run_solver", { action: "start" }), undefined);
	agent.session.prompt = simulatedRunPrompt;
	const commands = agent.session.sessionManager.getEntries().filter(entry => entry.type === "message" && entry.message.role === "user").length;
	desktop.continueSimulation(target, c.binding, c.id, "Set up the fixture only.", previous);
	assert.throws(() => desktop.continueSimulation(target, c.binding, c.id, "Set up the fixture only.", previous), { code: "REVISION_CONFLICT" });
	await runner.settled();
	const corrected = openCollaboration(host.collaboration.resolve(target).context).getResultState(c.binding, c.id).continuation!;
	assert.equal(corrected.intent.previousAttemptId, previous);
	assert.notEqual(corrected.intent.attemptId, previous);
	assert.equal(corrected.intent.adoptionId, pending.intent.adoptionId);
	assert.equal(corrected.runState, "converged");
	// Successful continuation leaves the current draft with a new mesh and process count.
	// That draft no longer matches either the shared baseline or the adoption checkpoint.
	originalState.applyChanges([
		{ path: "/mesh/mesher", value: "rectilinear", source: "user", rationale: "Selected Box grid." },
		{ path: "/execution", value: { cores: 1 }, source: "user", rationale: "Selected one core." },
	]);
	const completedDetails = desktop.details(target, c.binding.requestId);
	assert.match(completedDetails.blockedReason ?? "", /This revision was adopted/);
	const completed = desktop.result(target, c.binding.requestId, c.id);
	assert.equal(completed.decision, "applied");
	assert.equal(completed.continuation?.status, "completed");
	assert.equal(completed.continuation.runId, corrected.runId);
	assert.equal(completed.continuation.runAvailable, true);
	assert.equal(completed.continuation.active, false);
	await assert.rejects(async () => desktop.validate(target, c.binding, c.id), { code: "REVISION_CONFLICT" });
	desktop.continueSimulation(target, c.binding, c.id, "Must not repeat a completed run.");
	assert.throws(() => desktop.continueSimulation(target, c.binding, c.id, "Must not restart a completed run.", completed.continuation!.attemptId), { code: "REVISION_CONFLICT" });
	assert.equal(solverClaims, 2);
	assert.equal(agent.session.sessionManager.getEntries().filter(entry => entry.type === "message" && entry.message.role === "user").length, commands + 1);
	console.log("ok corrected continuation binds the failed attempt, rejects missing input, drift and duplicates, and starts with fresh approvals");
} finally {
	await agent.dispose();
	await host.dispose();
}
