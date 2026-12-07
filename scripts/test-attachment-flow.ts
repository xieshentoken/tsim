/** Real AgentHost/Pi orchestration and persistence with only the external stream replaced. */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ExcelJS from "exceljs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import { chatHistory } from "../src/app/main/chat-history.ts";
import { ATTACHMENT_MESSAGE_TYPE, promptHash } from "../src/app/main/attachment-prompt.ts";
import type { AgentEvent } from "../src/app/shared/api.ts";
import type { createThermalAgent } from "../src/agent/session.ts";

process.env.PI_OFFLINE = "1";
let networkRequests = 0;
globalThis.fetch = async () => { networkRequests++; throw new Error("Network is forbidden in attachment-flow tests."); };
const scratch = mkdtempSync(join(tmpdir(), "thermal-attachment-flow-"));
const home = homeLayout(join(scratch, "home"));
ensureHome(home);
const model = { id: "plain", name: "Offline attachment fixture", reasoning: false, contextWindow: 128000, maxTokens: 4096 };
writeFileSync(join(home.agent, "models.json"), JSON.stringify({ providers: {
	fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-placeholder", models: [model] },
	unconfigured: { api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [model] },
} }));
const events: AgentEvent[] = [];
const resources = { ...resolveResources(false, "", resolve(".")), computerUse: undefined };
const make = () => new AgentHost(home, resources, { agentEvent: event => events.push(event), view() {}, reviewRequest() {}, meshRequest() {} });
type Agent = Awaited<ReturnType<typeof createThermalAgent>>;
const currentAgent = (host: AgentHost) => (host as unknown as { agent: Agent }).agent;
let host = make();

function response(agent: Agent, content: (step: number, context: string) => AssistantMessage["content"]) {
	let streams = 0;
	agent.session.agent.streamFunction = (selected, context) => {
		const body = content(++streams, JSON.stringify(context));
		const stream = createAssistantMessageEventStream();
		const stopReason = body.some(part => part.type === "toolCall") ? "toolUse" : "stop";
		const message: AssistantMessage = {
			role: "assistant", api: selected.api, provider: selected.provider, model: selected.id,
			timestamp: Date.now(), content: body, stopReason,
			usage: { input: 1000, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 1030, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: stopReason, message }); stream.end(); });
		return stream;
	};
	return () => streams;
}

try {
	await host.open("default");
	await host.selectModel("fixture", "plain", "off");
	const taskId = host.tasks().activeId;
	const source = join(scratch, "model-part-parameters.xlsx");
	const privateValue = "LOCAL_ATTACHMENT_BODY_SENTINEL_8f31";
	const workbook = new ExcelJS.Workbook();
	const sheet = workbook.addWorksheet("Part physical properties");
	sheet.addRows([["Part", "Conductivity", "Density"], ["Cold plate", 398, 8960], ["TIM", 4.2, 2500], [privateValue, "Confirm body-to-CAD mapping"]]);
	sheet.getCell("B2").numFmt = '0.0 "W/(m·K)"';
	sheet.getCell("C2").numFmt = '0 "kg/m³"';
	await workbook.xlsx.writeFile(source);
	const original = readFileSync(source);
	const stepPath = join(scratch, "robot-arm.STEP");
	const cadSentinel = "CAD_BYTES_STAY_LOCAL_4ac2";
	writeFileSync(stepPath, `ISO-10303-21;\n/* ${cadSentinel} */\nEND-ISO-10303-21;\n`);
	const agent = currentAgent(host);
	const specBefore = structuredClone(agent.state.draft);
	const added = await host.importAttachments(taskId, [source, stepPath]);
	assert.deepEqual(added.errors, []);
	assert.equal(added.attachments.length, 2);
	const file = added.attachments[0]!, cad = added.attachments[1]!;
	assert.ok(cad.geometry?.projectFile && cad.status === "pending");
	assert.equal(file.status, "pending");
	assert.deepEqual(readFileSync(source), original);
	assert.deepEqual(readFileSync(join(home.projects, "default", cad.geometry.projectFile)), readFileSync(stepPath));
	assert.deepEqual(agent.state.draft, specBefore, "Attachment intake must leave the simulation setup unchanged.");
	assert.equal(host.history().length, 0);
	assert.ok(!events.some(event => event.kind === "user"), "Import alone must never send a prompt.");
	assert.ok(agent.session.getActiveToolNames().includes("list_attachments"));
	assert.ok(agent.session.getActiveToolNames().includes("read_attachment"));
	const pendingReader = agent.session.getToolDefinition("read_attachment")!;
	await assert.rejects(pendingReader.execute("pending-read", { id: file.id }, undefined, undefined, agent.session.extensionRunner.createToolContext("pending-read", undefined)), /not been sent/);
	await assert.rejects(pendingReader.execute("pending-cad-read", { id: cad.id }, undefined, undefined, agent.session.extensionRunner.createToolContext("pending-cad-read", undefined)), /not been sent/);
	const cancelledSend = host.prompt("Cancel before sending.", { taskId, ids: [cad.id] });
	const rejectedSend = assert.rejects(cancelledSend, /cancel|stopped|abort/i);
	await host.abort();
	await rejectedSend;
	assert.ok(host.chatAttachments(taskId).attachments.every(item => item.status === "pending"));
	assert.equal(host.history().length, 0);
	console.log("ok real host attaches STEP and Excel together, with pending sources unavailable before Send");

	const streamCount = response(agent, (step, context) => {
		assert.ok(context.includes(file.id), "The selected attachment ID must reach the real model context.");
		assert.ok(context.includes(cad.id) && !context.includes(cadSentinel), "STEP bytes must stay local after Send and tool calls.");
		if (step === 1) {
			assert.ok(!context.includes(privateValue), "The initial prompt must contain the manifest, not the document body.");
			return [{ type: "toolCall", id: "fixture-list", name: "list_attachments", arguments: {} }];
		}
		if (step === 2) {
			assert.ok(!context.includes(privateValue), "Listing documents must not expose the body.");
			assert.ok(context.includes("model-part-parameters.xlsx"));
			return [{ type: "toolCall", id: "fixture-read", name: "read_attachment", arguments: { id: file.id, maxCharacters: 20_000 } }];
		}
		assert.ok(context.includes(privateValue), "The actual read_attachment tool must supply the source text.");
		assert.ok(context.includes("Part physical properties") && context.includes("B2") && context.includes("398"));
		assert.ok(context.includes("W/(m·K)"));
		if (step === 3) return [{ type: "toolCall", id: "fixture-cad", name: "read_attachment", arguments: { id: cad.id } }];
		assert.equal(step, 4, "The fixture must make one list call and read both sources.");
		assert.ok(context.includes(cad.geometry!.projectFile) && context.includes(cad.geometry!.sha256));
		return [{ type: "text", text: "The workbook identifies the cold plate and TIM. Confirm their CAD body mapping before using these physical parameters." }];
	});
	await host.prompt("Read the parameter table and identify missing model data.", { taskId, ids: [file.id, cad.id] });
	assert.equal(streamCount(), 4);
	assert.deepEqual(agent.state.draft, specBefore, "Reading documents must not automatically modify the simulation setup.");
	assert.equal(host.chatAttachments(taskId).attachments[0]!.status, "sent");
	const user = host.history().find(item => item.kind === "user");
	assert.ok(user?.kind === "user");
	assert.equal(user.text, "Read the parameter table and identify missing model data.");
	assert.deepEqual(user.attachments?.map(item => [item.id, item.name, item.status]), [[file.id, file.name, "sent"], [cad.id, cad.name, "sent"]]);
	assert.ok(!user.text.includes(file.id), "Manifest internals must not replace the displayed user message.");
	assert.ok(events.some(event => event.kind === "user" && event.attachments?.[0]?.id === file.id));
	assert.ok(events.some(event => event.kind === "toolEnd" && event.name === "read_attachment" && !event.isError));
	console.log("ok actual Pi orchestration pages the workbook only through read_attachment, with sheet/cell/units and no setup mutation");

	const transcriptFile = agent.session.sessionManager.getSessionFile()!;
	const transcript = readFileSync(transcriptFile, "utf8");
	assert.ok(transcript.includes(ATTACHMENT_MESSAGE_TYPE));
	await host.dispose();
	host = make();
	await host.open("default");
	assert.equal(host.tasks().activeId, taskId);
	const restored = host.history().find(item => item.kind === "user");
	assert.ok(restored?.kind === "user");
	assert.deepEqual(restored.attachments, user.attachments);
	assert.equal(restored.text, user.text);
	assert.equal(readFileSync(transcriptFile, "utf8"), transcript, "Opening the task must not rewrite the prior transcript.");
	await host.taskAction({ kind: "create", title: "Independent attachment task" });
	const otherTask = host.tasks().activeId;
	assert.notEqual(otherTask, taskId);
	assert.deepEqual(host.chatAttachments(otherTask).attachments, []);
	assert.throws(() => host.chatAttachments(taskId), /task changed/i);
	await assert.rejects(host.importAttachments(taskId, [source]), /task changed/i);
	assert.throws(() => host.removeAttachment(taskId, file.id), /task changed/i);
	await assert.rejects(host.prompt("stale send", { taskId, ids: [file.id] }), /task changed/i);
	const foreignReader = currentAgent(host).session.getToolDefinition("read_attachment")!;
	await assert.rejects(foreignReader.execute("foreign-read", { id: file.id }, undefined, undefined, currentAgent(host).session.extensionRunner.createToolContext("foreign-read", undefined)), /not been sent/);
	console.log("ok sent attachment history survives a real host restart while stale-task routes and cross-task tool reads are rejected");

	const smallFile = join(scratch, "pending-parameters.txt");
	writeFileSync(smallFile, "Thermal contact resistance: confirm units before applying.\n");
	const pending = (await host.importAttachments(otherTask, [smallFile])).attachments[0]!;
	const failedDraft = "Keep this draft because credentials are missing.";
	const noAuthAgent = currentAgent(host);
	const unconfigured = noAuthAgent.modelRuntime.getModel("unconfigured", "plain");
	assert.ok(unconfigured);
	// A saved selected model can outlive removal of its credentials. Exercise the
	// SDK's real authentication preflight with that state, without mocking auth.
	noAuthAgent.session.agent.state.model = unconfigured;
	let forbiddenStreams = 0;
	noAuthAgent.session.agent.streamFunction = () => { forbiddenStreams++; throw new Error("A rejected prompt must not start a model stream."); };
	await assert.rejects(host.prompt(failedDraft, { taskId: otherTask, ids: [pending.id] }), /API key|Authentication|auth/i);
	assert.equal(forbiddenStreams, 0);
	assert.equal(host.chatAttachments(otherTask).attachments[0]!.status, "pending");
	assert.deepEqual(host.history().filter(item => item.kind === "user"), []);
	noAuthAgent.session.agent.state.model = { ...unconfigured, provider: "unknown" };
	await assert.rejects(host.prompt(failedDraft, { taskId: otherTask, ids: [pending.id] }), /No AI model/);
	assert.equal(host.chatAttachments(otherTask).attachments[0]!.status, "pending");
	assert.deepEqual(host.history().filter(item => item.kind === "user"), []);
	await host.selectModel("fixture", "plain", "off");
	const attachmentOnly = response(currentAgent(host), (_step, context) => {
		assert.ok(context.includes("Please read the attached files and summarise their contents."));
		return [{ type: "text", text: "Attachment-only send accepted by offline fixture." }];
	});
	await host.prompt("", { taskId: otherTask, ids: [pending.id] });
	assert.equal(attachmentOnly(), 1);
	assert.equal(host.chatAttachments(otherTask).attachments[0]!.status, "sent");
	console.log("ok real auth/no-model rejection retains pending files and accepts no user message; attachment-only Send works after configuration");

	const cancelling = host.importAttachments(otherTask, [source]);
	const cancelled = assert.rejects(cancelling, /cancel|abort/i);
	await assert.rejects(host.taskAction({ kind: "switch", id: taskId }), /Wait/);
	await assert.rejects(host.prompt("Cannot send while reading"), /Wait/);
	await host.abort();
	await cancelled;
	await host.taskAction({ kind: "switch", id: taskId });
	assert.equal(host.tasks().activeId, taskId, "Cancellation must release the task-switch lock.");
	console.log("ok attachment import locks task changes and prompt sends; Stop cancels reading and releases the lock");

	await host.taskAction({ kind: "create", title: "Attachment acceptance write failure" });
	const writeTask = host.tasks().activeId;
	const toRetry = (await host.importAttachments(writeTask, [smallFile])).attachments[0]!;
	const writeAgent = currentAgent(host);
	const writtenStreams = response(writeAgent, () => [{ type: "text", text: "Accepted after restoring writable task storage." }]);
	const attachmentDirectory = join(home.projects, "default", ".thermal", "attachments", writeTask);
	chmodSync(attachmentDirectory, 0o500);
	try {
		await assert.rejects(host.prompt("Keep the draft when acceptance cannot be saved.", { taskId: writeTask, ids: [toRetry.id] }), /EACCES|permission|denied/i);
	} finally { chmodSync(attachmentDirectory, 0o700); }
	assert.equal(writtenStreams(), 0, "A failed local acceptance must not reach the model stream.");
	assert.equal(host.chatAttachments(writeTask).attachments[0]!.status, "pending");
	assert.equal(writeAgent.session.isStreaming, false, "A failed acceptance write must leave the real Pi session idle and retryable.");
	await host.prompt("Retry after storage is writable.", { taskId: writeTask, ids: [toRetry.id] });
	assert.equal(writtenStreams(), 1);
	assert.equal(host.chatAttachments(writeTask).attachments[0]!.status, "sent");
	console.log("ok failed local acceptance rejects before any model request, retains pending files and permits retry after storage recovery");

	const metadataDir = join(scratch, "metadata-sessions");
	mkdirSync(metadataDir);
	const manager = SessionManager.create(metadataDir, metadataDir);
	const raw = "[App note: Reference document manifest]\n\nSelected message";
	manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { hash: promptHash(raw), files: user.attachments });
	manager.appendMessage({ role: "user", content: "An unrelated intervening message", timestamp: Date.now() });
	manager.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { hash: promptHash("Another message"), files: [{ ...user.attachments![0], status: "pending" }] });
	manager.appendMessage({ role: "user", content: [{ type: "text", text: raw }], timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "Another message", timestamp: Date.now() });
	const associated = chatHistory(manager);
	assert.ok(associated[0]?.kind === "user" && !associated[0].attachments);
	assert.ok(associated[1]?.kind === "user" && associated[1].attachments?.[0]?.id === file.id);
	assert.equal(associated[1].text, "Selected message");
	assert.ok(associated[2]?.kind === "user" && !associated[2].attachments, "Malformed pending metadata must not attach to a persisted message.");
	const reopened = SessionManager.open(manager.getSessionFile()!, metadataDir, metadataDir);
	assert.deepEqual(chatHistory(reopened), associated);
	assert.equal(networkRequests, 0);
	console.log("ok transcript metadata binds by exact prompt hash, survives unrelated messages and restart, and ignores invalid records");
	console.log(JSON.stringify({ passed: true, groups: 7, scratch, networkRequests }));
} finally { await host.dispose(); }
