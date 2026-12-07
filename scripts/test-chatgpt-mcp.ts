import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { maxJsonBytes } from "../src/collaboration/contracts.ts";
import {
	maxRpcInFlight, parseWorkerConfig, parseWorkerMessage, type ParentMessage, type WorkerConfig, type WorkerMessage,
} from "../src/integrations/chatgpt/mcp/rpc.ts";
import { listenHandoffMcp } from "../src/integrations/chatgpt/mcp/server.ts";
import { runWorker } from "../src/integrations/chatgpt/mcp/worker.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

collaborationTestHome();
const config: WorkerConfig = {
	resourceUrl: "https://api.openai.com/v1/mcp/tunnel_0123456789abcdef0123456789abcdef",
	authorizationServer: "https://auth.example.invalid/tenant/",
	scopes: ["handoff:read", "handoff:submit"],
};
const binding = {
	schemaVersion: 1, projectId: "a".repeat(64), taskId: "b".repeat(64), requestId: randomUUID(),
	requestRevision: 1, baseFingerprint: "c".repeat(64),
};
const note = {
	...binding, idempotencyKey: "request-key-001",
	proposal: { kind: "note", markdown: "A local review candidate.", evidence: [], assumptions: [], unresolvedIssues: [] },
};
const syntheticReceipt = { resultId: randomUUID(), validationStatus: "ready" };
let markReady!: (url: string) => void;
let markStopped!: (fault?: Error) => void;
const ready = new Promise<string>(resolve => { markReady = resolve; });
const stopped = new Promise<Error | undefined>(resolve => { markStopped = resolve; });
const messages: WorkerMessage[] = [];
const stalled = new Set<string>();
let receive: (message: unknown) => void;
let parentClosed: () => void;
let revoked = false;
let stall = false;
let noteCalls = 0;
const tell = (message: ParentMessage) => queueMicrotask(() => receive(structuredClone(message)));

// Exercise the production message interface with a synthetic parent. Provider
// token verification and durable business writes are tested at their own boundaries.
runWorker({
	onMessage(handler) { receive = handler; },
	onClose(handler) { parentClosed = handler; },
	send(raw) {
		const message = parseWorkerMessage(structuredClone(raw));
		if (!message) throw new Error("Worker emitted an invalid IPC message.");
		messages.push(message);
		switch (message.type) {
			case "ready": markReady(message.url); break;
			case "stopped": markStopped(); break;
			case "fault": markStopped(new Error("The MCP worker failed.")); break;
			case "verify": {
				const status = message.token === "no-scope" ? "insufficient_scope"
					: revoked || (message.token !== "valid-read" && message.token !== "valid-submit") ? "invalid"
					: "authorized";
				tell({ type: "verified", rpcId: message.rpcId, status });
				break;
			}
			case "cancel": stalled.delete(message.rpcId); break;
			case "tool": {
				const { rpcId, token, call } = message;
				if (stall) { stalled.add(rpcId); break; }
				if (call.name === "submit_handoff_note") {
					if (token === "valid-read") tell({ type: "result", rpcId, result: { ok: false, code: "INSUFFICIENT_SCOPE" } });
					else {
						noteCalls++;
						assert.deepEqual(call.input, note);
						tell({ type: "result", rpcId, result: { ok: true, value: syntheticReceipt } });
					}
				} else if (call.name === "list_handoffs") {
					tell({ type: "result", rpcId, result: { ok: true, value: { handoffs: [binding] } } });
				} else {
					tell({ type: "result", rpcId, result: { ok: false, code: "NOT_SHARED" } });
				}
				break;
			}
		}
	},
});
tell({ type: "init", config });

async function until(check: () => boolean) {
	const deadline = AbortSignal.timeout(3500);
	while (!check()) await delay(10, undefined, { signal: deadline });
}

async function connect(url: URL, token: string, modern = false) {
	const client = new Client({ name: "thermalsim-local-mcp-test", version: "1.0.0" }, {
		versionNegotiation: { mode: modern ? { pin: "2026-07-28" } : "legacy" },
	});
	const transport = new StreamableHTTPClientTransport(url, {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	});
	try { await client.connect(transport, { timeout: 3000 }); }
	catch (error) { await transport.close(); throw error; }
	return client;
}

function http(url: URL, method: string, headers: Record<string, string> = {}, body?: string) {
	return new Promise<number>((resolve, reject) => {
		const client = request(url, { method, headers, signal: AbortSignal.timeout(3500) }, response => {
			response.resume();
			response.on("end", () => resolve(response.statusCode!));
			response.on("error", reject);
		});
		client.on("error", reject);
		if (body !== undefined) client.write(body);
		client.end();
	});
}

const startupTimeout = delay(3500, undefined, { ref: false }).then(() => { throw new Error("MCP worker did not start."); });
const stoppedBeforeReady = stopped.then(fault => { throw fault ?? new Error("The MCP worker stopped before opening."); });
const url = new URL(await Promise.race([ready, startupTimeout, stoppedBeforeReady]));
const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const tool = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_handoffs", arguments: {} } };
const body = JSON.stringify(tool);
const bearer = (token: string) => ({ ...jsonHeaders, Authorization: `Bearer ${token}` });
const toolRequests = () => messages.filter(message => message.type === "tool");

try {
	assert.equal(url.hostname, "127.0.0.1");
	const challenge = await fetch(url, { method: "POST", headers: { Accept: "application/json" } });
	assert.equal(challenge.status, 401);
	const metadataUrl = challenge.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/)?.[1];
	assert.equal(metadataUrl, new URL("/.well-known/oauth-protected-resource/mcp", url).href);
	assert.deepEqual(await (await fetch(metadataUrl!)).json(), {
		resource: url.href, authorization_servers: [config.authorizationServer],
		bearer_methods_supported: ["header"], scopes_supported: config.scopes,
	});
	assert.equal(await http(url, "POST", bearer("expired"), body), 401);
	assert.equal(await http(url, "POST", bearer("no-scope"), body), 403);
	assert.equal(toolRequests().length, 0);
	console.log("ok unauthenticated, expired and insufficient read scope requests cannot reach handoff tools");

	const legacy = await connect(url, "valid-read");
	try {
		assert.match(legacy.getNegotiatedProtocolVersion()!, /^2025-/);
		const { tools } = await legacy.listTools();
		assert.deepEqual(tools.map(tool => [tool.name, tool.annotations?.readOnlyHint]), [
			["list_handoffs", true], ["get_handoff", true], ["read_handoff_reference", true],
			["submit_material_proposal", false], ["submit_setup_proposal", false], ["submit_handoff_note", false], ["submit_cad_proposal", false],
			["get_handoff_result", true], ["get_handoff_step", true], ["submit_handoff_step", false],
			["submit_browser_step", false], ["get_browser_step_status", true],
		]);
		for (const entry of tools) {
			assert.equal(entry.inputSchema.additionalProperties, false);
			assert.deepEqual(entry._meta?.securitySchemes, [{
				type: "oauth2", scopes: entry.annotations?.readOnlyHint ? [config.scopes[0]] : config.scopes,
			}]);
		}
		assert.match(JSON.stringify(tools.find(tool => tool.name === "submit_material_proposal")?.inputSchema), /"prefixItems":/);
		assert.deepEqual(tools.find(tool => tool.name === "submit_handoff_step")?._meta?.["openai/fileParams"], ["file"]);
		assert.equal(tools.find(tool => tool.name === "submit_handoff_step")?.annotations?.openWorldHint, true);
		assert.deepEqual(tools.find(tool => tool.name === "submit_browser_step")?._meta?.["openai/fileParams"], ["file"]);
		const read = await legacy.callTool({ name: "list_handoffs" });
		assert.deepEqual(read.structuredContent, { handoffs: [binding] });
		assert.deepEqual(JSON.parse((read.content[0] as { text: string }).text), read.structuredContent);
		const before = toolRequests().length;
		const path = await legacy.callTool({ name: "get_handoff", arguments: { ...binding, path: "/private/not-shared" } });
		assert.equal(path.isError, true);
		assert.doesNotMatch(JSON.stringify(path.content), /private|not-shared/);
		const wrongKind = await legacy.callTool({ name: "submit_setup_proposal", arguments: note });
		assert.equal(wrongKind.isError, true);
		assert.equal(toolRequests().length, before);
		const denied = await legacy.callTool({ name: "submit_handoff_note", arguments: note });
		assert.equal(denied.isError, true);
		assert.match(JSON.stringify(denied._meta?.["mcp/www_authenticate"]), /insufficient_scope.*error_description/);
		assert.equal(noteCalls, 0);
	} finally { await legacy.close(); }

	const modern = await connect(url, "valid-submit", true);
	try {
		assert.equal(modern.getNegotiatedProtocolVersion(), "2026-07-28");
		const saved = await modern.callTool({ name: "submit_handoff_note", arguments: note });
		assert.deepEqual(saved.structuredContent, syntheticReceipt);
		assert.equal(noteCalls, 1);
	} finally { await modern.close(); }
	revoked = true;
	assert.equal(await http(url, "POST", bearer("valid-submit"), body), 401);
	revoked = false;
	console.log("ok real legacy and modern SDK clients, strict tool schemas, write scope challenge, and revalidation");

	assert.equal(await http(url, "POST", { ...jsonHeaders, Host: "example.invalid" }, body), 403);
	assert.equal(await http(url, "POST", { ...jsonHeaders, Origin: "https://example.invalid" }, body), 403);
	assert.equal(await http(new URL("/other", url), "POST", jsonHeaders, body), 404);
	assert.equal(await http(url, "GET", jsonHeaders), 405);
	assert.equal(await http(url, "POST", bearer("valid-read"), JSON.stringify([tool, tool])), 400);
	const oversized = JSON.stringify({ payload: "x".repeat(maxJsonBytes) });
	assert.equal(await http(url, "POST", { ...jsonHeaders, "Content-Length": String(oversized.length) }, oversized), 413);
	assert.equal(await http(url, "POST", jsonHeaders, oversized), 413);
	console.log("ok Host, Origin, path, method, batch, and body bounds");

	stall = true;
	const disconnects = Array.from({ length: maxRpcInFlight }, () => new AbortController());
	const inFlight = disconnects.map(({ signal }) =>
		fetch(url, { method: "POST", headers: bearer("valid-read"), body, signal }).catch(() => undefined));
	await until(() => stalled.size === maxRpcInFlight);
	assert.equal(await http(url, "POST", bearer("valid-read"), body), 503);
	disconnects[0].abort();
	await until(() => stalled.size === maxRpcInFlight - 1);
	parentClosed!();
	assert.equal(await stopped, undefined);
	await Promise.all(inFlight);
	assert.equal(stalled.size, 0);
	await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1500) }));
	console.log("ok bounded concurrent RPC, client cancellation and listener teardown after parent loss");
} finally {
	tell({ type: "close" });
	assert.equal(await stopped, undefined);
}

const discoveryConfig = parseWorkerConfig({ ...config, resourceUrl: "" });
assert.ok(discoveryConfig);
let discoveryCalls = 0;
const discovery = await listenHandoffMcp(discoveryConfig, {
	async verify() { discoveryCalls++; return "authorized"; },
	async call() { discoveryCalls++; return { ok: true, value: {} }; },
}, () => assert.fail("The metadata listener failed."));
try {
	const discoveryUrl = new URL(discovery.url);
	const challenge = await fetch(discoveryUrl, { method: "POST" });
	assert.equal(challenge.status, 401);
	const metadataUrl = challenge.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/)?.[1];
	assert.equal(metadataUrl, new URL("/.well-known/oauth-protected-resource/mcp", discoveryUrl).href);
	const response = await fetch(metadataUrl!);
	assert.equal(response.status, 200);
	assert.equal((await response.json()).resource, discovery.url);
	for (const method of ["initialize", "tools/list", "tools/call"]) {
		assert.equal(await http(discoveryUrl, "POST", bearer("valid-submit"), JSON.stringify({ ...tool, method })), 401);
	}
	assert.equal(discoveryCalls, 0);
	console.log("ok first-time tunnel discovery exposes OAuth metadata without authorizing any MCP call");
} finally { await discovery.close(); }
