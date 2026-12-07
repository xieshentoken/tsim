/** Real Electron main/preload/renderer and local MCP worker; OAuth/ingress are synthetic. */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const root = realpathSync(join(import.meta.dirname, ".."));
const temp = realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");
const evidence = process.env.THERMAL_GUI_EVIDENCE && resolve(process.env.THERMAL_GUI_EVIDENCE);
if (evidence) mkdirSync(evidence, { recursive: true });
const { _electron } = await import(process.env.THERMAL_PLAYWRIGHT_MODULE || "playwright");
const home = mkdtempSync(join(temp, "thermal-chatgpt-composer-"));
const free = createServer();
await new Promise((done, fail) => free.once("error", fail).listen({ host: "127.0.0.1", port: 0 }, done));
const port = free.address().port;
await new Promise((done, fail) => free.close(error => error ? fail(error) : done()));
const loopback = `http://127.0.0.1:${port}`;
const issuer = "https://issuer.example.test/";
const endpoint = "https://ingress.example.test/mcp";
const oldConversation = "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111";
const scopes = ["handoffs:read", "handoffs:submit"];
const clientId = "fixture-client";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const kid = "fixture-composer-key";
const key = { ...await exportJWK(publicKey), kid, alg: "RS256", use: "sig" };
const metadata = { issuer, jwks_uri: issuer + "jwks.json", authorization_endpoint: issuer + "authorize", token_endpoint: issuer + "token",
	code_challenge_methods_supported: ["S256"], response_types_supported: ["code"] };
const authToken = subject => new SignJWT({ client_id: clientId, scope: scopes.join(" ") })
	.setProtectedHeader({ alg: "RS256", kid }).setIssuer(issuer).setAudience(endpoint).setSubject(subject)
	.setIssuedAt().setExpirationTime("5m").sign(privateKey);
const firstToken = await authToken("fixture-old-identity");
const secondToken = await authToken("fixture-new-identity");
let requests = 0;
const completions = createHttpServer(async (request, response) => {
	let input = "";
	for await (const bytes of request) input += bytes;
	const body = JSON.parse(input);
	requests++;
	assert.equal(request.url, "/v1/chat/completions");
	const sentCall = body.messages.some(message => message.role === "tool");
	if (!sentCall) assert.ok(body.tools.some(tool => tool.function.name === "manage_chatgpt_connection"));
	const chunk = (delta, finish_reason = null) => "data: " + JSON.stringify({
		id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-chatgpt",
		choices: [{ index: 0, delta, finish_reason }],
	}) + "\n\n";
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.end(chunk(sentCall ? { role: "assistant", content: "The connection needs configuration." } : {
		role: "assistant", tool_calls: [{ index: 0, id: "fixture-tool", type: "function",
			function: { name: "manage_chatgpt_connection", arguments: JSON.stringify({ action: "connect" }) } }],
	}, sentCall ? "stop" : "tool_calls") + "data: [DONE]\n\n");
});
await new Promise((done, fail) => completions.once("error", fail).listen({ host: "127.0.0.1", port: 0 }, done));
const entry = join(home, "launch.mjs");
writeFileSync(entry, `
	import { shell } from "electron";
	import { writeFileSync } from "node:fs";
	const fetchLoopback = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		if ((typeof url === "string" ? url : url.url ?? url.href) === ${JSON.stringify(`http://127.0.0.1:${completions.address().port}/v1/chat/completions`)}) return fetchLoopback(url, init);
		if (url === ${JSON.stringify(issuer + ".well-known/oauth-authorization-server")}) return Response.json(${JSON.stringify(metadata)});
		if (url === ${JSON.stringify(metadata.jwks_uri)}) return Response.json({ keys: [${JSON.stringify(key)}] });
		if (url === "https://ingress.example.test/.well-known/oauth-protected-resource/mcp") {
			return fetchLoopback(${JSON.stringify(loopback + "/.well-known/oauth-protected-resource/mcp")}, init);
		}
		throw new Error("Nonfixture network access blocked.");
	};
	shell.openExternal = async url => writeFileSync(${JSON.stringify(join(home, "opened-url"))}, url);
	await import(${JSON.stringify(pathToFileURL(join(root, "dist/app/main.mjs")).href)});
`, { mode: 0o600 });

let app;
async function withClient(token, run) {
	const client = new Client({ name: "fixture-chatgpt-composer", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
	try {
		await client.connect(new StreamableHTTPClientTransport(new URL(loopback + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }), { timeout: 2500 });
		return await run(client);
	} finally { await client.close(); }
}

try {
	app = await _electron.launch({
		args: [entry], executablePath: join(root, "node_modules/electron/dist", process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron"),
		env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, THERMAL_HOME: home, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" },
		timeout: 25_000,
	});
	const page = await app.firstWindow();
	const input = page.getByRole("textbox", { name: "Message the assistant", exact: true });
	const send = page.getByRole("button", { name: "Send", exact: true });
	const panel = page.getByRole("complementary", { name: "ChatGPT collaboration", exact: true });
	const open = page.getByRole("button", { name: "ChatGPT collaboration", exact: true });
	const close = () => panel.getByRole("button", { name: "Close ChatGPT collaboration" }).click();
	const screenshot = name => evidence && page.screenshot({ path: join(evidence, name) });
	const command = async value => { await input.fill("/chatgpt " + value); await input.press("Enter"); };
	const readStatus = () => page.evaluate(() => window.thermal.status());
	const baseline = await readStatus();
	assert.equal(baseline.home, home);
	assert.equal(baseline.model, undefined);
	assert.equal(baseline.runtime.openfoam, undefined);
	await input.fill("/");
	const menu = page.getByRole("listbox", { name: "Chat commands" });
	await menu.getByRole("option", { name: /chatgpt connect/ }).waitFor();
	assert.deepEqual(await menu.getByRole("option").locator("code").allTextContents(), [
		"/chatgpt", "/chatgpt connect", "/chatgpt reconnect", "/chatgpt disconnect", "/chatgpt switch-account",
	]);
	await screenshot("fresh-slash-no-model.png");
	await input.fill("/chatgpt connect fixture-not-a-key");
	await input.press("Enter");
	await page.getByRole("alert").filter({ hasText: "Use /chatgpt" }).waitFor();
	assert.equal(await input.inputValue(), "/chatgpt connect fixture-not-a-key");
	assert.deepEqual(await page.evaluate(() => window.thermal.history()), []);

	const ref = join(home, "fixture.txt");
	writeFileSync(ref, "Local pending reference stays in the composer.");
	await page.evaluate(async ({ ref, task }) => window.thermal.importAttachments(task, [ref]), { ref, task: baseline.taskId });
	await page.reload();
	await page.getByText("fixture.txt", { exact: true }).waitFor();
	await input.fill("/chatgpt connect");
	assert.equal(await send.isEnabled(), true);
	await send.click();
	await panel.getByText("Not configured", { exact: true }).waitFor();
	await page.getByText("Configure the existing OAuth connection", { exact: false }).waitFor();
	await screenshot("fresh-configuration-handoff.png");
	const config = { destination: "conversation", conversationUrl: oldConversation, remote: {
		tunnelId: "", externalMcpUrl: endpoint, externalLoopbackPort: port, issuer, resourceUrl: endpoint, ownerSubject: "fixture-old-identity", clientId,
	} };
	await page.evaluate(config => window.thermal.collaboration.configure(config), config);
	await panel.getByText("Disconnected", { exact: true }).waitFor();
	await command("connect");
	await panel.getByText("Awaiting authorization", { exact: true }).waitFor();
	await screenshot("awaiting-authorization.png");
	await withClient(firstToken, async client => {
		await client.listTools();
		assert.equal(await page.evaluate(async () => (await window.thermal.collaboration.connectionState()).status), "awaitingAuthorization");
		const call = await client.callTool({ name: "list_handoffs" });
		assert.deepEqual(call.structuredContent, { handoffs: [] });
	});
	await panel.getByText("Connected", { exact: true }).waitFor();
	await page.evaluate(async ({ task }) => {
		const api = window.thermal.collaboration;
		const target = { project: "default", taskId: task };
		const preview = await api.preview({ target, kind: "note", instructions: "Share the isolated fixture note.", settings: [], materialIds: [], references: [] });
		await api.shareConnection(target, await api.publish(preview.id));
	}, { task: baseline.taskId });
	await panel.getByText(/Sharing revision 1/).waitFor();
	await close();
	await command("reconnect");
	await panel.getByText("Awaiting authorization", { exact: true }).waitFor();
	assert.equal(await page.evaluate(async () => (await window.thermal.collaboration.connectionState()).shared), undefined);
	await withClient(firstToken, async client => assert.deepEqual((await client.callTool({ name: "list_handoffs" })).structuredContent, { handoffs: [] }));
	await close();
	await command("switch-account");
	await panel.getByText("Disconnected", { exact: true }).waitFor();
	await page.getByText("ThermalSim disconnected and cleared the saved conversation", { exact: false }).waitFor();
	const parked = await page.evaluate(() => window.thermal.collaboration.connectionState());
	assert.deepEqual(parked.config, { destination: "home", remote: config.remote });
	assert.equal(parked.shared, undefined);
	await assert.rejects(fetch(loopback + "/mcp", { signal: AbortSignal.timeout(1500) }));
	await panel.getByRole("button", { name: "Open ChatGPT", exact: true }).click();
	const opened = join(home, "opened-url");
	await page.waitForFunction(() => !document.querySelector(".handoff-connection button[disabled]"));
	assert.ok(existsSync(opened));
	assert.equal(readFileSync(opened, "utf8"), "https://chatgpt.com/");
	await screenshot("account-switch-handoff.png");

	await close();
	await page.evaluate(config => window.thermal.collaboration.configure(config), { ...parked.config, remote: { ...config.remote, ownerSubject: "fixture-new-identity" } });
	await command("connect");
	await panel.getByText("Awaiting authorization", { exact: true }).waitFor();
	await assert.rejects(withClient(firstToken, () => assert.fail("Old OAuth identity was accepted.")), error => error?.data?.status === 401);
	await panel.getByText("Awaiting authorization", { exact: true }).waitFor();
	await withClient(secondToken, async client => assert.deepEqual((await client.callTool({ name: "list_handoffs" })).structuredContent, { handoffs: [] }));
	await panel.getByText("Connected", { exact: true }).waitFor();
	await screenshot("new-oauth-identity-verified.png");
	await close();
	await command("disconnect");
	await page.getByText("Your browser stays signed in", { exact: false }).waitFor();
	await assert.rejects(fetch(loopback + "/mcp", { signal: AbortSignal.timeout(1500) }));
	await open.click();
	await panel.getByText("Disconnected", { exact: true }).waitFor();
	assert.equal((await readStatus()).taskId, baseline.taskId);
	assert.equal((await readStatus()).model, undefined);
	assert.deepEqual(await page.evaluate(() => window.thermal.history()), []);
	await page.getByText("fixture.txt", { exact: true }).waitFor();
	assert.deepEqual(JSON.parse(readFileSync(join(home, "data/agent/auth.json"), "utf8")), {});
	console.log("PASS no-model composer, attachment/transcript preservation, OAuth gate, reconnect drops share, browser handoff clears old target, new OAuth subject accepts its own tokens only, local disconnect.");
	assert.equal(requests, 0, "slash commands must not call an inference endpoint");
	await close();
	await page.evaluate(async modelPort => {
		const api = window.thermal;
		await api.collaboration.configure({ destination: "home" });
		await api.addEndpoint({ provider: "fixture", baseUrl: `http://127.0.0.1:${modelPort}/v1`, modelId: "fixture-chatgpt" });
		await api.selectModel("fixture", "fixture-chatgpt");
	}, completions.address().port);
	await page.reload();
	await page.getByText("fixture.txt", { exact: true }).waitFor();
	// Remove the pending fixture before this natural-language request to keep
	// the test about the connection tool rather than normal attachment sends.
	await page.getByRole("button", { name: "Remove fixture.txt", exact: true }).click();
	await input.fill("请帮我连接 ThermalSim 和 ChatGPT。");
	await input.press("Enter");
	await panel.getByRole("button", { name: "Edit configuration", exact: true }).waitFor().catch(async error => {
		throw new Error(`Pi handoff panel was not shown after ${requests} fixture requests. ${await page.locator(".chat-log").innerText()}`, { cause: error });
	});
	await page.getByText("The connection needs configuration.", { exact: true }).waitFor();
	assert.equal(requests, 2);
	await screenshot("pi-tool-opens-configuration.png");
	console.log("PASS local synthetic streaming model dispatches real Pi tool and main process opens the setup panel in the renderer.");
} finally {
	try { await app?.close(); }
	finally {
		completions.closeAllConnections();
		await new Promise(done => completions.close(done));
		rmSync(home, { recursive: true, force: true });
	}
}
