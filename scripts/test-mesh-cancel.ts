/** Real host + Pi orchestration with an offline stream and a bounded mesh-estimate fixture. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import { createThermalTools } from "../src/agent/tools.ts";
import type { createThermalAgent } from "../src/agent/session.ts";
import type { AgentEvent, MeshRequest, ReviewRequest } from "../src/app/shared/api.ts";
import type { AppUi, MeshOptionsReport, SimulationEngine } from "../src/engine/types.ts";
import { GeometryWorkerError } from "../src/engine/cad/worker-process.ts";

process.env.PI_OFFLINE = "1";
let network = 0, solverCalls = 0, streams = 0;
globalThis.fetch = async () => { network++; throw new Error("No network in mesh-cancellation tests."); };
const home = homeLayout(mkdtempSync(join(tmpdir(), "thermal-mesh-cancel-"))); ensureHome(home);
writeFileSync(join(home.agent, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-placeholder", models: [{ id: "plain", name: "Offline fixture", reasoning: false, contextWindow: 32000, maxTokens: 1024 }] } } }));
const events: AgentEvent[] = [];
let meshReceived: ((r: MeshRequest) => void) | undefined;
let reviewReceived: ((r: ReviewRequest) => void) | undefined;
const host = new AgentHost(home, resolveResources(false, "", resolve(".")), { agentEvent: e => events.push(e), view() {}, meshRequest: r => meshReceived?.(r), reviewRequest: r => reviewReceived?.(r) });
type Session = Awaited<ReturnType<typeof createThermalAgent>>;
const internal = host as unknown as { agent: Session; engine: SimulationEngine; activateTask(id: string): Promise<void>; ui(): AppUi };
const report: MeshOptionsReport = {
	memoryBudgetGB: 8, notes: [], options: [],
	machine: { cpu: "Offline fixture", performanceCores: 1, memoryGB: 16 } as MeshOptionsReport["machine"],
	timing: { source: "offline fixture", speedup: [1] } as MeshOptionsReport["timing"],
};
const forbidden = () => { solverCalls++; throw new Error("No mesh generation or solver starts in this test."); };
const engine = { meshOptions: async () => report, generateCase: forbidden, meshCase: forbidden, startRun: forbidden } as unknown as SimulationEngine;
function limited<T>(promise: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Cancellation did not settle within 3 seconds.")), 3000); })]).finally(() => clearTimeout(timer));
}
function nextMesh() { return new Promise<MeshRequest>(resolve => { meshReceived = resolve; }); }
function nextReview() { return new Promise<ReviewRequest>(resolve => { reviewReceived = resolve; }); }
function chooseResponse(tool: "choose_mesh" | "review_spec" | "generate_case" | "mesh_case", count = 1) {
	streams = 0;
	internal.agent.session.agent.streamFunction = (model) => {
		streams++;
		const stream = createAssistantMessageEventStream();
		const arguments_: Record<string, string> = tool === "choose_mesh" || tool === "review_spec" ? { summary: "Offline setup confirmation" } : {};
		const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content: streams === 1 ? Array.from({ length: count }, (_, i) => ({ type: "toolCall" as const, id: `offline-${tool}-${i}`, name: tool, arguments: arguments_ })) : [{ type: "text", text: "Please describe the changes you want." }], stopReason: streams === 1 ? "toolUse" : "stop", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
		queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(); });
		return stream;
	};
}
const cold = JSON.parse(readFileSync(new URL("../examples/cold-plate.spec.json", import.meta.url), "utf8"));
try {
	await host.open("default");
	internal.engine = engine;
	await internal.activateTask(host.tasks().activeId);
	await host.selectModel("fixture", "plain", "off");
	internal.agent.state.restoreDraft(cold);
	chooseResponse("choose_mesh");
	let request = nextMesh(); let running = host.prompt("Offline mesh back test");
	const first = await limited(request);
	const before = structuredClone(internal.agent.state.draft);
	await assert.rejects(host.taskAction({ kind: "create", title: "Blocked while choosing" }), /Wait/);
	await limited(host.respondMesh(first.id, { cancelled: true, returnToSetup: true }));
	await limited(running);
	assert.equal(streams, 1, "Back must not make a continuation model request");
	assert.deepEqual(internal.agent.state.draft, before);
	assert.match(internal.agent.state.gate("review_spec", {}) ?? "", /choose_mesh/, "cancel does not approve mesh choice");
	assert.ok(events.some(e => e.kind === "settled" && e.aborted));
	await assert.rejects(host.respondMesh(first.id, { cancelled: true, returnToSetup: true }), /no longer waiting/);
	console.log("ok  Back settles the actual Pi tool without another stream, spec mutation, mesh approval or stale-response acceptance");

	chooseResponse("choose_mesh"); request = nextMesh(); running = host.prompt("Offline stop during mesh choice");
	await limited(request); await limited(host.abort()); await limited(running);
	assert.equal(streams, 1);
	assert.deepEqual(internal.agent.state.draft, before);
	console.log("ok  general Stop releases a pending mesh Promise instead of deadlocking");

	chooseResponse("choose_mesh", 2);
	const both = new Promise<MeshRequest[]>(resolve => { const requests: MeshRequest[] = []; meshReceived = r => { requests.push(r); if (requests.length === 2) resolve(requests); }; });
	running = host.prompt("Offline parallel mesh cancellation");
	const pair = await limited(both);
	await limited(host.respondMesh(pair[1].id, { cancelled: true, returnToSetup: true })); await limited(running);
	assert.equal(streams, 1);
	await assert.rejects(host.respondMesh(pair[0].id, { cancelled: true }), /no longer waiting/);
	assert.deepEqual(internal.agent.state.draft, before);
	console.log("ok  Back releases every pending tool in a parallel mesh batch and prevents a continuation request");

	chooseResponse("choose_mesh"); request = nextMesh(); running = host.prompt("Offline feedback continuation");
	const feedback = await limited(request);
	await host.respondMesh(feedback.id, { cancelled: true, feedback: "Please simplify the geometry first." });
	await limited(running);
	assert.equal(streams, 2, "explicit feedback retains the existing continuation behavior");
	assert.deepEqual(internal.agent.state.draft, before);
	console.log("ok  explicit feedback cancellation still returns to the assistant without choosing or approving a mesh");

	internal.agent.state.restoreDraft(JSON.parse(readFileSync(new URL("../tutorials/01-tim-stack/spec.json", import.meta.url), "utf8")));
	chooseResponse("review_spec"); const review = nextReview(); running = host.prompt("Offline stop during review");
	await limited(review); await limited(host.abort()); await limited(running);
	assert.equal(streams, 1);
	assert.ok(internal.agent.state.gate("generate_case", {}), "stopped review never confirms a setup");
	console.log("ok  general Stop also releases setup review without approving a simulation");

	const controller = new AbortController(); let shown = 0;
	const tools = createThermalTools({ state: internal.agent.state, engine: { ...engine, meshOptions: async () => { controller.abort(); return report; } }, ui: { chooseMesh: async () => { shown++; return { cancelled: true }; } } as unknown as AppUi });
	await assert.rejects(tools.find(t => t.name === "choose_mesh")!.execute("aborted-estimate", { summary: "Offline" } as never, controller.signal, undefined, {} as never), /stopped/);
	assert.equal(shown, 0, "a late estimate cannot open a new dialog after Stop");
	await host.taskAction({ kind: "create", title: "Unlocked after cancellation" });
	assert.equal(host.tasks().tasks.find(t => t.id === host.tasks().activeId)?.title, "Unlocked after cancellation");
	console.log("ok  stopped estimates cannot reopen selection; task switching unlocks");

	let mode: "success" | "timeout" | "cancel" = "success";
	let enteringNativeCall: () => void = () => {};
	const generateCase: SimulationEngine["generateCase"] = async (_spec, options) => {
		options?.onProgress?.({ phase: "mesh-partition", elapsedMs: 0, details: {} });
		options?.onProgress?.({ phase: "mesh-generate", elapsedMs: 1, details: { attempt: 2, attempts: 4, note: "Trying a different mesh size" } });
		if (mode === "timeout") throw new GeometryWorkerError("Mesh worker timed out", "timeout", "mesh", "mesh-generate", "fixture");
		if (mode === "cancel") {
			await new Promise((_, reject) => {
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				enteringNativeCall();
			});
		}
		return { caseDir: join(home.projects, "default", "mesh-fixture"), files: [] };
	};
	const mesh: SimulationEngine["mesh"] = async (_case, _signal, progress) => {
		progress?.({ phase: "mesh-check", elapsedMs: 0, details: {} });
		return { cells: 100, regions: [], checkMeshPassed: false, problems: ["Fixture quality failure"] };
	};
	internal.engine = { ...engine, generateCase, mesh };
	await internal.activateTask(host.tasks().activeId);
	internal.agent.state.restoreDraft(JSON.parse(readFileSync(new URL("../tutorials/01-tim-stack/spec.json", import.meta.url), "utf8")));
	internal.agent.state.markConfirmed();
	const phasesAfter = (index: number) => events.slice(index).flatMap(e => e.kind === "meshProgress" ? [e.progress.phase] : []);
	let after = events.length;
	chooseResponse("generate_case"); await limited(host.prompt("Generate the offline fixture case"));
	assert.deepEqual(phasesAfter(after), ["mesh-partition", "mesh-generate"]);
	const retry = events.slice(after).findLast(e => e.kind === "meshProgress");
	assert.ok(retry?.kind === "meshProgress" && retry.id === "offline-generate_case-0" && retry.progress.attempt === 2 && retry.progress.attempts === 4);
	chooseResponse("mesh_case"); await limited(host.prompt("Check the offline fixture mesh"));
	assert.ok(events.slice(after).some(e => e.kind === "toolEnd" && e.name === "mesh_case" && e.meshOutcome === "quality-failed"));
	assert.ok(host.history().some(item => item.kind === "tool" && item.name === "mesh_case" && item.meshOutcome === "quality-failed" && item.state === "failed"));
	assert.match(internal.agent.state.gate("run_solver", { action: "start" }) ?? "", /Fixture quality failure/);

	after = events.length; mode = "timeout";
	chooseResponse("generate_case"); await limited(host.prompt("Time out during the offline mesh"));
	assert.deepEqual(phasesAfter(after), ["mesh-partition", "mesh-generate", "mesh-timeout"]);
	after = events.length; mode = "cancel";
	const started = new Promise<void>(resolve => { enteringNativeCall = resolve; });
	chooseResponse("generate_case"); running = host.prompt("Stop during the offline mesh");
	await limited(started);
	assert.deepEqual(phasesAfter(after), ["mesh-partition", "mesh-generate"], "native phase is visible while the tool is still running");
	await limited(host.abort()); await limited(running);
	assert.deepEqual(phasesAfter(after), ["mesh-partition", "mesh-generate", "mesh-cancelled"]);
	assert.equal(streams, 1, "cancelled progress must not start a second model stream");
	assert.equal(network, 0); assert.equal(solverCalls, 0);
	console.log("ok  actual Pi tool events report native phases and retries, quality failure, timeout and Stop; no provider or solver calls");
} finally { await host.dispose(); rmSync(home.root, { recursive: true, force: true }); }
