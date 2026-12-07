import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { chatGPTConnection } from "../src/app/main/collaboration/connection.ts";
import type { ConnectionChild } from "../src/app/main/collaboration/connection-processes.ts";
import { collaborationSession } from "../src/app/main/collaboration/session.ts";
import { connectionActions } from "../src/app/main/collaboration/connection-actions.ts";
import type { ChatGPTConnectionConfig } from "../src/app/shared/collaboration.ts";
import type { RequestBinding } from "../src/collaboration/contracts.ts";
import { createOAuthVerifier, handoffScopes, OAuthSetupError } from "../src/integrations/chatgpt/oauth.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";

const home = collaborationTestHome();
const config: ChatGPTConnectionConfig = {
	tunnelId: `tunnel_${"a".repeat(32)}`, resourceUrl: "https://mcp.example.test/mcp",
	issuer: "https://issuer.example.test/", ownerSubject: "test|synthetic-user", clientId: "synthetic-client",
};
const origin = new URL(config.issuer).origin;
const signing = await generateKeyPair("RS256");
const otherKey = (await generateKeyPair("RS256")).privateKey;
const kid = "synthetic-test-key";
const jwk = { ...await exportJWK(signing.publicKey), kid, alg: "RS256", use: "sig" };
const metadata = {
	issuer: config.issuer,
	authorization_endpoint: origin + "/authorize",
	token_endpoint: origin + "/token",
	jwks_uri: origin + "/jwks.json",
	code_challenge_methods_supported: ["S256"],
	response_types_supported: ["code"],
};
const discovery = (overrides = {}, keys: unknown = [jwk], oidcOnly = false): typeof fetch => async (url, request) => {
	assert.equal(request?.redirect, "error");
	assert.ok(request?.signal instanceof AbortSignal);
	if (url === origin + "/jwks.json") return Response.json({ keys });
	if (url === origin + "/.well-known/oauth-authorization-server" && oidcOnly) return new Response(null, { status: 404 });
	assert.ok(url === origin + "/.well-known/oauth-authorization-server" || url === origin + "/.well-known/openid-configuration");
	return Response.json({ ...metadata, ...overrides });
};
const now = () => Math.floor(Date.now() / 1000);
const token = (overrides: JWTPayload = {}, privateKey = signing.privateKey) => new SignJWT({
	iss: config.issuer, aud: config.resourceUrl, sub: config.ownerSubject,
	iat: now(), exp: now() + 300, azp: config.clientId, scope: handoffScopes.join(" "), ...overrides,
}).setProtectedHeader({ alg: "RS256", kid }).sign(privateKey);
const control = new AbortController();
const verify = await createOAuthVerifier(config, control.signal, discovery({}, [jwk], true));
const check = async (value: string, scope = handoffScopes[0] as typeof handoffScopes[number]) => (await verify(value, scope, new AbortController().signal)).status;
const both = await token();
const read = await token({ scope: handoffScopes[0] });
assert.equal(await check(both), "authorized");
assert.equal(await check(read, handoffScopes[1]), "insufficient_scope");
assert.equal(await check(await token({ scope: handoffScopes[1] })), "insufficient_scope");
for (const other of [
	await token({ iss: origin }), await token({ aud: config.resourceUrl + "-other" }),
	await token({ resource: config.resourceUrl + "-other" }), await token({ sub: "wrong-owner" }),
	await token({ azp: "wrong-client" }), await token({ client_id: "wrong-client" }),
	await token({ exp: now() - 1 }), await token({ nbf: now() + 10 }), await token({ iat: now() + 10 }),
	await token({}, otherKey), "not-a-token",
]) assert.equal(await check(other), "invalid");
await assert.rejects(createOAuthVerifier(config, control.signal, discovery({ code_challenge_methods_supported: ["plain"] })), /S256/);
await assert.rejects(createOAuthVerifier(config, control.signal, discovery({ jwks_uri: "https://other.example.test/jwks" })), /HTTPS origin/);
await assert.rejects(createOAuthVerifier(config, control.signal, discovery({}, [])), /signing keys/);
control.abort();
assert.equal(await check(both), "unavailable");
console.log("ok real JWT signatures, issuer/resource/user/client, read and submit scopes, expiry, discovery and cancellation");

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { resolve, promise };
}
class TestChild implements ConnectionChild {
	messages: object[] = [];
	handlers: Array<(message: unknown) => void> = [];
	finished = deferred();
	exited = this.finished.promise;
	stopFailure = false;
	send(message: object) {
		this.messages.push(structuredClone(message));
	}
	onMessage(handler: (message: unknown) => void) { this.handlers.push(handler); }
	receive(message: object) { for (const handler of this.handlers) handler(message); }
	async stop() {
		this.finished.resolve();
		if (this.stopFailure) throw new Error("Synthetic unconfirmed teardown");
	}
}
async function until(predicate: () => boolean) {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return;
		await delay(10);
	}
	assert.fail("Connection transition did not complete.");
}
const testKey = "sk-synthetic-test-value";
const binding: RequestBinding = {
	schemaVersion: 1, requestId: randomUUID(), requestRevision: 1,
	projectId: "1".repeat(64), taskId: "2".repeat(64), baseFingerprint: "3".repeat(64),
};
const target = { project: "synthetic", taskId: "synthetic-task" };
const children: TestChild[] = [];
let revoked = 0;
let dispatches = 0;
let failProvider = false;
let pauseAuth: Promise<void> | undefined;
const transport = chatGPTConnection({
	startChild() { const child = new TestChild(); children.push(child); return child; },
	async authorize(settings, signal) {
		if (failProvider) throw new OAuthSetupError("metadata");
		const verifier = await createOAuthVerifier(settings, signal, discovery());
		return async (...args) => { await pauseAuth; return verifier(...args); };
	},
	grant(selected, version) {
		assert.deepEqual(selected, target);
		assert.deepEqual(version, binding);
		return {
			dispatch() { dispatches++; return { handoffs: [{ binding, kind: "note", createdAt: "2025-01-01T00:00:00.000Z" }] }; },
			revoke() { revoked++; },
		};
	},
});
const session = collaborationSession(home, async () => {}, transport);
session.configure({ destination: "home", remote: config });
assert.throws(() => session.connect("sk-synthetic\ntest-value"), /on one line/);
assert.equal(children.length, 0);
async function connect() {
	const offset = children.length;
	assert.equal(session.connect(`\u00a0 ${testKey} \u00a0`).status, "starting");
	await until(() => children.length === offset + 1);
	const worker = children[offset];
	assert.ok(!JSON.stringify(worker.messages).includes(testKey));
	worker.receive({ type: "ready", url: "http://127.0.0.1:54000/mcp" });
	await until(() => children.length === offset + 2);
	const tunnel = children[offset + 1];
	assert.equal((tunnel.messages[0] as { input: { runtimeKey: string } }).input.runtimeKey, testKey);
	tunnel.receive({ type: "ready" });
	await until(() => session.state().status === "awaitingAuthorization");
	return { worker, tunnel };
}

const tool = (worker: TestChild, value = both) => {
	const rpcId = randomUUID();
	worker.receive({ type: "tool", rpcId, token: value, call: { name: "list_handoffs", input: {} } });
	return rpcId;
};
const response = (worker: TestChild, id: string) => worker.messages.find(message => (message as { rpcId?: string }).rpcId === id);
const first = await connect();
const authId = randomUUID();
first.worker.receive({ type: "verify", rpcId: authId, token: both });
await until(() => !!response(first.worker, authId));
assert.equal(session.state().status, "awaitingAuthorization");
const noGrant = tool(first.worker);
await until(() => !!response(first.worker, noGrant));
assert.deepEqual(response(first.worker, noGrant), { type: "result", rpcId: noGrant, result: { ok: true, value: { handoffs: [] } } });
assert.equal(session.state().status, "connected");
transport.share(target, binding);
assert.deepEqual(session.state().shared, { requestId: binding.requestId, requestRevision: 1 });
const grantCall = tool(first.worker, read);
await until(() => !!response(first.worker, grantCall));
assert.equal(dispatches, 1);

const barrier = deferred();
pauseAuth = barrier.promise;
const inFlight = tool(first.worker);
const stop = session.disconnect();
assert.equal(session.state().status, "disconnected");
assert.equal(revoked, 1);
barrier.resolve();
pauseAuth = undefined;
await stop;
await delay(10);
assert.equal(response(first.worker, inFlight), undefined);
assert.equal(dispatches, 1);

const second = await connect();
const replay = tool(second.worker);
await until(() => !!response(second.worker, replay));
assert.deepEqual(response(second.worker, replay), { type: "result", rpcId: replay, result: { ok: true, value: { handoffs: [] } } });
assert.equal(dispatches, 1);
transport.share(target, binding);
second.tunnel.receive({ type: "fault", fault: "offline" });
assert.equal(session.state().status, "error");
assert.match(session.state().message!, /stopped responding/);
assert.equal(revoked, 2);
await second.tunnel.exited;
await session.disconnect();

failProvider = true;
assert.equal(session.connect(testKey).status, "starting");
await until(() => session.state().status === "error");
assert.equal(children.length, 4);
assert.equal(session.configure({ destination: "home" }).status, "disconnected");
assert.doesNotMatch(readFileSync(join(home, "data", "chatgpt", "connection.json"), "utf8"), /sk-synthetic|runtimeKey/);
failProvider = false;
session.configure({ destination: "home", remote: config });
const third = await connect();
transport.share(target, binding);
third.tunnel.stopFailure = true;
await session.disconnect();
assert.equal(revoked, 3);
assert.equal(session.state().status, "error");
assert.match(session.state().message!, /did not confirm shutdown/);
assert.equal(session.state().shared, undefined);
assert.throws(() => session.connect(testKey), /Restart/);
await session.dispose();
console.log("ok start/auth/connected/error/disconnect, credential boundary, grant revocation, in-flight cancellation and fresh offline scope");

const externalConfig: ChatGPTConnectionConfig = { ...config, tunnelId: "", externalMcpUrl: config.resourceUrl, externalLoopbackPort: 54000 };
const receivers: TestChild[] = [];
let cleared = 0;
let opened: string | undefined;
const external = chatGPTConnection({
	startChild(role) {
		assert.equal(role, "mcp", "external mode must not start a tunnel");
		const child = new TestChild();
		receivers.push(child);
		queueMicrotask(() => child.receive({ type: "ready", url: "http://127.0.0.1:54000/mcp" }));
		return child;
	},
	authorize: (settings, signal) => createOAuthVerifier(settings, signal, discovery()),
	checkExternalIngress: async () => {},
	onClearShare(selected) { assert.deepEqual(selected, binding); cleared++; },
	grant() { return { revoke() {}, dispatch() { return { handoffs: [] }; } }; },
});
const controls = collaborationSession(home, async url => { opened = url; }, external);
const run = connectionActions(controls);
controls.configure({ destination: "conversation", conversationUrl: "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111", remote: externalConfig });
assert.match((await run("connect", undefined, async () => false)).message, /did not approve/);
assert.equal(receivers.length, 0);
const cancelled = new AbortController();
await assert.rejects(run("connect", cancelled.signal, async () => { cancelled.abort(); return true; }), { name: "AbortError" });
assert.equal(receivers.length, 0);
await assert.rejects(run({ action: "connect", key: "not-allowed" }), /Unknown ChatGPT connection command/);
assert.doesNotMatch(JSON.stringify(await run("status")), /synthetic-client|synthetic-user|mcp\.example/);
assert.equal((await run("connect")).status, "starting");
await until(() => controls.state().status === "awaitingAuthorization");
external.share(target, binding);
const held = deferred();
const approved = deferred();
const confirmation = run("reconnect", undefined, async () => { approved.resolve(); await held.promise; return true; });
await approved.promise;
assert.match((await run("disconnect")).message, /waiting for confirmation/);
external.clearShare(binding);
held.resolve();
assert.match((await confirmation).message, /active share changed/);
assert.equal(receivers.length, 1, "an action cannot continue on a changed share");
external.share(target, binding);
assert.equal((await run("reconnect")).status, "starting");
await until(() => controls.state().status === "awaitingAuthorization");
assert.equal(receivers.length, 2);
assert.equal(cleared, 2);
assert.equal(controls.state().shared, undefined);
external.share(target, binding);
assert.equal((await run("switch-account")).status, "disconnected");
assert.deepEqual(controls.state().config, { destination: "home", remote: externalConfig });
assert.equal(cleared, 3);
assert.equal(controls.state().shared, undefined);
await controls.openChatGPT();
assert.equal(opened, "https://chatgpt.com/");
controls.configure({ destination: "home", remote: config });
assert.match((await run("connect")).message, /runtime key in ChatGPT collaboration/);
assert.equal(receivers.length, 2);
await controls.dispose();
console.log("ok connection command approvals, cancellation, changed share guard, credential-free handoff, fresh external receiver, account switch and browser target reset");
