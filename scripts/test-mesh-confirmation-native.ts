/** Isolated acceptance against a frozen, reproducible extruded-mesh failure. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { NATIVE_MESH_RECEIPT } from "../src/app/main/simulation-workflow/pi-feedback.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { createThermalAgent } from "../src/agent/session.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

const [sourceProject, expectedTag] = process.argv.slice(2);
assert.ok(sourceProject && Number.isSafeInteger(Number(expectedTag)), "Pass the frozen project and expected Gmsh face tag.");
process.env.PI_OFFLINE = "1";
const scratch = realpathSync(mkdtempSync("/private/tmp/thermal-mesh-confirmation-"));
console.log("Acceptance evidence:", scratch);
const home = { ...homeLayout(join(scratch, "home")), runtime: homeLayout(join(import.meta.dirname, "..", ".thermal-home")).runtime };
ensureHome(home);
const project = basename(sourceProject);
const source = realpathSync(sourceProject);
const target = join(home.projects, project);
const taskIndex = JSON.parse(readFileSync(join(source, ".thermal/tasks.json"), "utf8"));
const taskId = taskIndex.activeId as string;
const scope = { project, taskId };
const stored = taskIndex.tasks[taskId];
const relativeSource = stored.draft.geometry.file as string;
assert.ok(relativeSource.startsWith(`.thermal/attachments/${taskId}/`));
const files = [
	".thermal/tasks.json", `.thermal/attachments/${taskId}`, `.thermal/workflow-drafts/${taskId}.json`,
	`.thermal/sessions/${basename(stored.file)}`, ".thermal/geometry/feature-evidence",
];
for (const file of files) cpSync(join(source, file), join(target, file), { recursive: true, preserveTimestamps: true });
const sourceBytes = readFileSync(join(target, relativeSource));
const sourceSha256 = createHash("sha256").update(sourceBytes).digest("hex");
writeFileSync(join(home.agent, "models.json"), JSON.stringify({ providers: {
	fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-placeholder",
		models: [{ id: "receipt", name: "Offline receipt fixture", reasoning: false, contextWindow: 1000000, maxTokens: 4096 }] },
} }));
const events: AgentEvent[] = [];
const resources = { ...resolveResources(false, "", join(import.meta.dirname, "..")), computerUse: undefined };
const host = new AgentHost(home, resources, { agentEvent: event => events.push(event), view() {}, reviewRequest() {}, meshRequest() {} });
type LocalAgent = Awaited<ReturnType<typeof createThermalAgent>>;
const currentAgent = () => (host as unknown as { agent: LocalAgent }).agent;
let turns = 0;
let network = 0;
globalThis.fetch = async input => {
	if (String(input) === "http://127.0.0.1:11434/api/ps") return new Response("", { status: 503 });
	network++;
	throw new Error("No external network is used by this acceptance.");
};

async function settledAfter(turn: number) {
	for (let i = 0; i < 100; i++) {
		if (turns === turn && events.at(-1)?.kind === "settled") return;
		await delay(20);
	}
	assert.fail(`Pi did not finish receipt turn ${turn}.`);
}

try {
	await host.open(project);
	assert.equal(host.tasks().activeId, taskId);
	await host.selectModel("fixture", "receipt", "off");
	const { session } = currentAgent();
	const previousTools = session.getActiveToolNames();
	const savedSpec = structuredClone(currentAgent().state.spec());
	const initialUserMessages = host.history().filter(item => item.kind === "user").length;
	session.agent.streamFunction = (model, context) => {
		turns++;
		assert.deepEqual(session.getActiveToolNames(), [], "A receipt turn has no active tools.");
		const data = JSON.stringify(context.messages.at(-1));
		assert.match(data, /ThermalSim native receipt/);
		const text = turns === 1
			? `Gmsh 面 ${expectedTag} 的边界只有两个节点。请在 Simulation Setup 审批一次局部补点重试。`
			: "已收到同一任务的局部重试回执。网格验收和求解启动按应用内检查执行。";
		if (turns === 1) {
			assert.ok(data.includes(`"tag":${expectedTag}`) || data.includes(`\\"tag\\":${expectedTag}`));
			assert.match(data, /centroidMm/);
			assert.match(data, /localRefinement/);
			assert.match(data, /\.gmsh\.log/);
		}
		const message: AssistantMessage = {
			role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
			content: [{ type: "text", text }], stopReason: "stop",
			usage: { input: 2000, output: 40, totalTokens: 2040, cacheRead: 0, cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
		});
		return stream;
	};
	const before = await host.simulationWorkflow(scope);
	assert.ok(before.setup);
	const revision = before.draft.revision;
	const specHash = before.setup.hash;
	await assert.rejects(host.simulationWorkflowAction(scope, { kind: "prepare", revision: revision + 1, specHash }), /changed/);
	assert.equal(turns, 0, "Stale settings must not dispatch a Pi turn.");
	const failed = await host.simulationWorkflowAction(scope, { kind: "prepare", revision, specHash });
	assert.equal(failed.execution?.stage, "failed");
	const evidence = failed.execution?.meshFailure?.gmsh;
	const face = evidence?.surfaces?.find(row => row.tag === Number(expectedTag));
	assert.ok(evidence?.log && face?.twoShortArcs);
	assert.equal(face.nodeCount, 2);
	assert.equal(face.elementCount, 0);
	assert.equal(evidence.sourceSha256, sourceSha256);
	assert.equal(createHash("sha256").update(readFileSync(join(target, evidence.log.file))).digest("hex"), evidence.log.sha256);
	assert.match(readFileSync(join(target, evidence.log.file), "utf8"), new RegExp(`surface ${expectedTag} skipped`));
	const proposal = failed.preparation?.meshRepair;
	assert.equal(failed.preparation?.stage, "mesh_repair_review");
	assert.ok(proposal?.localRefinement);
	assert.ok(proposal.localRefinement.surfaces.some(row => row.tag === face.tag));
	await settledAfter(1);
	assert.deepEqual(session.getActiveToolNames(), previousTools);
	assert.equal(host.history().filter(item => item.kind === "user").length, initialUserMessages);
	const latest = host.history().at(-1);
	assert.ok(latest?.kind === "assistant" && latest.text.includes(`面 ${expectedTag}`));
	assert.ok(events.some(event => event.kind === "text" && event.delta.includes(`面 ${expectedTag}`)));
	assert.ok(session.sessionManager.getEntries().some(entry => entry.type === "custom_message" && entry.customType === NATIVE_MESH_RECEIPT));
	assert.deepEqual(currentAgent().state.spec(), savedSpec);
	assert.deepEqual(readdirSync(join(target, "cases")), []);
	console.log("Confirmed original failure, log, face, coordinates, saved Pi reply, and pending native approval", JSON.stringify(face));

	if (process.argv.includes("--approve-retry")) {
		await assert.rejects(host.simulationWorkflowAction(scope, { kind: "case-preparation-approve-mesh", id: "wrong", revision, specHash }), /approval/);
		assert.equal(turns, 1);
		const retried = await host.simulationWorkflowAction(scope, { kind: "case-preparation-approve-mesh", id: proposal.id, revision, specHash });
		await settledAfter(2);
		assert.notEqual(retried.execution?.attemptId, failed.execution?.attemptId);
		assert.deepEqual(currentAgent().state.spec(), savedSpec);
		assert.ok(retried.execution?.stage === "mesh_ready" || retried.execution?.stage === "failed");
		assert.equal(retried.execution?.run, undefined);
		assert.ok(retried.execution.stage !== "mesh_ready" || retried.execution.mesh?.checkMeshPassed === true);
		console.log("Approved retry", JSON.stringify({ stage: retried.execution.stage, message: retried.execution.message,
			mesh: retried.execution.mesh && { cells: retried.execution.mesh.cells, checkMeshPassed: retried.execution.mesh.checkMeshPassed } }));
	}
	assert.equal(network, 0);
	assert.deepEqual(readFileSync(join(target, relativeSource)), sourceBytes);
	assert.equal(events.filter(event => event.kind === "user").length, 0);
	mkdirSync(join(scratch, "final"), { recursive: true });
	writeFileSync(join(scratch, "final", "history-tail.json"), JSON.stringify(host.history().slice(-5), null, 2));
} finally {
	await host.dispose();
}
