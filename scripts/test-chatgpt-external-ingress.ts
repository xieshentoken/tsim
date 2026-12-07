import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chatGPTConnection } from "../src/app/main/collaboration/connection.ts";
import { startConnectionChild } from "../src/app/main/collaboration/connection-processes.ts";
import { collaborationSession } from "../src/app/main/collaboration/session.ts";
import { verifyExternalIngress } from "../src/integrations/chatgpt/external-ingress.ts";
import { handoffScopes } from "../src/integrations/chatgpt/oauth.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const home = homeLayout(collaborationTestHome());
ensureHome(home);
const workerDir = join(import.meta.dirname, "../dist/app");
const incumbent = createServer((_request, response) => response.end("incumbent fixture"));
incumbent.listen(0, "127.0.0.1");
await once(incumbent, "listening");
const address = incumbent.address();
assert.ok(address && typeof address !== "string");
const config = {
	tunnelId: "", externalMcpUrl: "https://ingress.example.test/mcp", externalLoopbackPort: address.port,
	resourceUrl: "https://audience.example.test/mcp", issuer: "https://issuer.example.test/",
	ownerSubject: "synthetic-test", clientId: "synthetic-client",
};
const local = `http://127.0.0.1:${address.port}`;
const metadataPath = "/.well-known/oauth-protected-resource/mcp";
let proxyOffline = false;
const discovery: typeof fetch = (url, options) => {
	assert.equal(url, "https://ingress.example.test" + metadataPath);
	assert.equal(options?.redirect, "error");
	assert.equal(new Headers(options?.headers).has("authorization"), false);
	return proxyOffline ? Promise.resolve(new Response(null, { status: 502 })) : fetch(local + metadataPath, options);
};
const portable = (metadata: unknown) => async () => Response.json(metadata);
const expected = { resource: config.externalMcpUrl, authorization_servers: [config.issuer], scopes_supported: handoffScopes };
await verifyExternalIngress(config, AbortSignal.timeout(1000), portable(expected));
for (const altered of [
	{ ...expected, resource: config.resourceUrl },
	{ ...expected, authorization_servers: [config.issuer + "wrong"] },
	{ ...expected, scopes_supported: ["handoffs:read"] },
	{ ...expected, additional: "x".repeat(4097) },
]) await assert.rejects(verifyExternalIngress(config, AbortSignal.timeout(1000), portable(altered)));

const roles: string[] = [];
let verified = 0;
const createTransport = () => chatGPTConnection({
	startChild(role) {
		roles.push(role);
		assert.equal(role, "mcp", "external ingress must never start or stop a tunnel");
		return startConnectionChild(role, home.root, workerDir);
	},
	async authorize() { return async () => { verified++; return { status: "authorized", expiresAt: Date.now() + 60_000 }; }; },
	grant() { throw new Error("No grant is expected for this session."); },
	checkExternalIngress: (options, signal) => verifyExternalIngress(options, signal, discovery),
});
const stateAfterStart = async (session: ReturnType<typeof collaborationSession>) => {
	const signal = AbortSignal.timeout(7000);
	while (session.state().status === "starting") await delay(20, undefined, { signal });
	return session.state();
};
const session = collaborationSession(home.root, async () => {}, createTransport());
try {
	session.configure({ destination: "home", remote: config });
	session.connect("");
	const occupied = await stateAfterStart(session);
	assert.equal(occupied.status, "error");
	assert.match(occupied.message ?? "", /loopback port is already in use/);
	assert.equal(await (await fetch(local)).text(), "incumbent fixture");
	await session.disconnect();

	await new Promise<void>((resolve, reject) => incumbent.close(error => error ? reject(error) : resolve()));
	proxyOffline = true;
	session.connect("");
	const unreachable = await stateAfterStart(session);
	assert.equal(unreachable.status, "error");
	assert.match(unreachable.message ?? "", /external HTTPS ingress/);
	await session.disconnect();

	const reopened = collaborationSession(home.root, async () => {}, createTransport());
	try {
		assert.deepEqual(reopened.state(), { status: "disconnected", config: { destination: "home", remote: config } });
		proxyOffline = false;
		reopened.connect("");
		assert.equal((await stateAfterStart(reopened)).status, "awaitingAuthorization");
		assert.equal(verified, 0, "public discovery must not count as OAuth authorization");
		assert.equal((await fetch(local + "/mcp", { method: "POST" })).status, 401);
		assert.equal((await reopened.disconnect()).status, "disconnected");
		await assert.rejects(fetch(local + metadataPath));
	} finally { await reopened.dispose(); }
	assert.deepEqual(roles, ["mcp", "mcp", "mcp"]);
	console.log("PASS external fixed port, same-origins discovery, incumbent preservation, explicit reconnect and disconnect");
} finally {
	await session.dispose();
	if (incumbent.listening) incumbent.close();
}
