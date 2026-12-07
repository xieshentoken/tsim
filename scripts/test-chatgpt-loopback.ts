import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { identifyStepBytes } from "../src/collaboration/step-artifact.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { TaskStore } from "../src/agent/task-store.ts";
import { AgentHost } from "../src/app/main/agent-host.ts";
import { chatGPTConnection } from "../src/app/main/collaboration/connection.ts";
import { connectionChildEnvironment, type ConnectionChild } from "../src/app/main/collaboration/connection-processes.ts";
import { collaborationCoordinator } from "../src/app/main/collaboration/coordinator.ts";
import { remoteHandoffs } from "../src/app/main/collaboration/remote.ts";
import { resolveResources } from "../src/app/main/resources.ts";
import { createOAuthVerifier, handoffScopes } from "../src/integrations/chatgpt/oauth.ts";
import { collaborationTestHome } from "./lib/collaboration-test-home.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const repo = resolve(import.meta.dirname, "..");
const home = homeLayout(collaborationTestHome());
ensureHome(home);
const project = "default", projectDir = join(home.projects, project);
const draft = JSON.parse(readFileSync(join(repo, "examples/cold-plate.spec.json"), "utf8")) as SimulationSpec;
assert.equal(draft.geometry.kind, "cad");
const cad = join(projectDir, draft.geometry.file);
mkdirSync(dirname(cad), { recursive: true });
assert.equal(draft.geometry.format, "step");
const sourceStep = readFileSync(join(repo, "scripts/fixtures/collaboration/p6-source-plate.step"));
const returnedStep = readFileSync(join(repo, "scripts/fixtures/collaboration/p6-plate-20mm-planar.step"));
writeFileSync(cad, sourceStep);
const tasks = new TaskStore(projectDir);
const taskId = tasks.active.id;
tasks.checkpoint({ draft }, taskId);
const host = new AgentHost(home, resolveResources(false, "", repo), {
	agentEvent() {}, reviewRequest() {}, meshRequest() {}, view() {},
});
const desktop = collaborationCoordinator(host.collaboration);
let downloads = 0;
const file = { download_url: "https://files.oaiusercontent.com/generated.step", file_id: "loopback-file-id" };
const remote = remoteHandoffs(host.collaboration, async url => {
	downloads++;
	assert.equal(String(url), file.download_url);
	return new Response(new Uint8Array(returnedStep));
});
const issuer = "https://issuer.example.test/";
const resourceUrl = "https://mcp.example.test/mcp";
const subject = "synthetic-owner", clientId = "synthetic-client";
const config = { issuer, resourceUrl, ownerSubject: subject, clientId, tunnelId: `tunnel_${"d".repeat(32)}` };
const { publicKey, privateKey } = await generateKeyPair("RS256");
const kid = "loopback-fixture-signing-key";
const jwk = { ...await exportJWK(publicKey), kid, alg: "RS256", use: "sig" };
const accessToken = await new SignJWT({ scope: handoffScopes.join(" "), client_id: clientId })
	.setProtectedHeader({ alg: "RS256", kid }).setIssuer(issuer).setAudience(resourceUrl).setSubject(subject)
	.setIssuedAt().setExpirationTime("5m").sign(privateKey);
const jwksUrl = issuer + "jwks.json";
const issuerMetadata = {
	issuer, jwks_uri: jwksUrl, authorization_endpoint: issuer + "authorize", token_endpoint: issuer + "token",
	code_challenge_methods_supported: ["S256"], response_types_supported: ["code"],
};
const provider: typeof fetch = async url => {
	if (url === jwksUrl) return Response.json({ keys: [jwk] });
	assert.equal(url, issuer + ".well-known/oauth-authorization-server");
	return Response.json(issuerMetadata);
};

let worker: ChildProcess | undefined;
let localUrl: URL | undefined;
let tunnelClosed = false;
const connection = chatGPTConnection({
	grant: remote.grant,
	authorize: (settings, signal) => createOAuthVerifier(settings, signal, provider),
	startChild(role): ConnectionChild {
		if (role === "mcp") {
			const binary = join(repo, "node_modules", "electron", "dist",
				process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
			assert.equal(realpathSync(binary), binary);
			const child = spawn(binary, [join(repo, "dist", "app", "chatgpt-mcp.mjs")], {
				cwd: home.root, shell: false,
				env: connectionChildEnvironment(home.root),
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			worker = child;
			const exited = new Promise<void>(done => {
				child.once("exit", () => done());
				child.once("error", () => done());
			});
			return {
				send: message => { if (child.connected) child.send(message, () => {}); },
				onMessage: handler => { child.on("message", handler); },
				exited,
				async stop() {
					if (child.connected) child.disconnect();
					const timeout = setTimeout(() => child.kill("SIGKILL"), 2500);
					try { await exited; }
					finally { clearTimeout(timeout); }
				},
			};
		}
		// Substitute the remote tunnel only. No OpenAI or IdP network calls.
		let onMessage: (message: object) => void;
		let closed!: () => void;
		const exited = new Promise<void>(done => { closed = done; });
		return {
			send(message) {
				const input = (message as { input: { localUrl: string } }).input;
				localUrl = new URL(input.localUrl);
				queueMicrotask(() => onMessage({ type: "ready" }));
			},
			onMessage(handler) { onMessage = handler; },
			exited,
			async stop() { tunnelClosed = true; closed(); },
		};
	},
});

const client = new Client({ name: "isolated-thermalsim-loopback", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
let stage = "host";
const limit = setTimeout(() => {
	console.error(`Loopback fixture timed out at ${stage} (worker exit ${worker?.exitCode ?? worker?.signalCode ?? "pending"}).`);
	process.exit(1);
}, 20_000);
try {
	await host.open(project);
	stage = "reference import";
	const referencePath = join(home.tmp, "share.txt");
	writeFileSync(referencePath, "Visible excerpt. Private suffix.");
	const imported = await host.importAttachments(taskId, [referencePath]);
	assert.deepEqual(imported.errors, []);
	const referenceId = imported.attachments[0].id;
	const target = { project, taskId };
	const binding = desktop.publish(desktop.preview({
		target, kind: "setup", instructions: "Review the synthetic heater.",
		settings: [{ kind: "heatSourcePower", id: "gpuPower" }], materialIds: [],
		references: [{ id: referenceId, startCharacter: 0, maxCharacters: 16 }],
	}).id);
	connection.connect(config, "sk-synthetic-loopback-test-key");
	stage = "worker startup";
	const startup = AbortSignal.timeout(5500);
	while (connection.state().status === "starting") await delay(25, undefined, { signal: startup });
	assert.equal(connection.state().status, "awaitingAuthorization", connection.state().message ?? "");
	assert.ok(localUrl);
	stage = "OAuth challenge";
	assert.equal((await fetch(localUrl, { method: "POST", signal: AbortSignal.timeout(3000) })).status, 401);
	await client.connect(new StreamableHTTPClientTransport(localUrl, {
		requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
	}), { timeout: 3000 });
	stage = "tool descriptions";
	const { tools } = await client.listTools();
	assert.deepEqual(tools.map(tool => tool.name), [
		"list_handoffs", "get_handoff", "read_handoff_reference", "submit_material_proposal", "submit_setup_proposal",
		"submit_handoff_note", "submit_cad_proposal", "get_handoff_result", "get_handoff_step", "submit_handoff_step",
		"submit_browser_step", "get_browser_step_status",
	]);
	for (const name of ["submit_handoff_step", "submit_browser_step"]) {
		assert.deepEqual(tools.find(tool => tool.name === name)?._meta?.["openai/fileParams"], ["file"]);
	}
	assert.equal(connection.state().status, "awaitingAuthorization");
	stage = "authorized list";
	assert.deepEqual((await client.callTool({ name: "list_handoffs" })).structuredContent, { handoffs: [] });
	assert.equal(connection.state().status, "connected");
	connection.share(target, binding);
	stage = "read";
	const selected = await client.callTool({ name: "get_handoff", arguments: binding });
	assert.equal(selected.isError, undefined);
	assert.doesNotMatch(JSON.stringify(selected), /Private suffix|\/private\//);
	const excerpt = await client.callTool({ name: "read_handoff_reference", arguments: { ...binding, referenceId, excerptIndex: 0 } });
	assert.deepEqual((excerpt.structuredContent as { text?: string } | undefined)?.text, "Visible excerpt.");
	const submission = {
		...binding, idempotencyKey: "loopback-setup-001",
		proposal: {
			kind: "setup", markdown: "For local review.", evidence: [], assumptions: [], unresolvedIssues: [],
			changes: [{ kind: "heatSourcePower", heatSourceId: "gpuPower", powerW: 170 }],
		},
	};
	const submit = () => client.callTool({ name: "submit_setup_proposal", arguments: submission });
	stage = "submit";
	const candidate = (await submit()).structuredContent as { validationStatus?: string; receipt?: { resultId: string } } | undefined;
	assert.equal(candidate?.validationStatus, "ready");
	assert.ok(candidate?.receipt);
	const { resultId } = candidate.receipt;
	assert.deepEqual((await submit()).structuredContent, candidate);
	const result = await client.callTool({ name: "get_handoff_result", arguments: { ...binding, resultId } });
	const state = result.structuredContent as { adoptionStatus?: string; continuationStatus?: string } | undefined;
	assert.equal(state?.adoptionStatus, "not_adopted");
	assert.equal(state?.continuationStatus, "not_requested");
	const stored = desktop.result(target, binding.requestId, resultId);
	assert.ok(stored.validation);
	assert.equal(stored.validation.validation.status, "ready");
	assert.equal(desktop.details(target, binding.requestId).candidates.length, 1);
	assert.deepEqual(new TaskStore(projectDir).get(taskId).draft, draft);
	stage = "CAD source authorization";
	const stepBinding = desktop.publish(desktop.preview({
		target, kind: "cad", instructions: "Review a separate revision of the test STEP.",
		settings: [], materialIds: [], references: [],
	}).id);
	connection.share(target, stepBinding);
	const readStep = () => client.callTool({ name: "get_handoff_step", arguments: stepBinding });
	assert.equal((await readStep()).isError, true);
	connection.share(target, stepBinding, true);
	const exported = (await readStep()).structuredContent as { sha256: string; sizeBytes: number; gzipBase64: string };
	assert.deepEqual(gunzipSync(Buffer.from(exported.gzipBase64, "base64")), sourceStep);
	assert.deepEqual({ sha256: exported.sha256, sizeBytes: exported.sizeBytes }, identifyStepBytes(sourceStep));

	stage = "CAD file submission";
	const stepSubmit = () => client.callTool({ name: "submit_handoff_step", arguments: {
		...stepBinding, idempotencyKey: "loopback-step-001", file,
		proposal: { kind: "cad", markdown: "For local CAD review.", assumptions: [], unresolvedIssues: [], evidence: [],
			cad: { kind: "downloadedStep", fileName: "plate.step", ...identifyStepBytes(returnedStep),
				automatic: { sourceSha256: exported.sha256, sourceSizeBytes: exported.sizeBytes } } },
	} });
	const stepResponse = await stepSubmit();
	assert.notEqual(stepResponse.isError, true, JSON.stringify(stepResponse.content));
	const stepReceipt = stepResponse.structuredContent as { receipt: { resultId: string }; received: ReturnType<typeof identifyStepBytes> };
	assert.deepEqual(stepReceipt.received, identifyStepBytes(returnedStep));
	assert.deepEqual((await stepSubmit()).structuredContent, stepResponse.structuredContent);
	assert.equal(downloads, 1);
	assert.equal(connection.state().shared?.autoStepStatus?.resultId, stepReceipt.receipt.resultId);
	assert.equal(desktop.result(target, stepBinding.requestId, stepReceipt.receipt.resultId).validation, undefined);
	assert.deepEqual(readFileSync(cad), sourceStep);
	stage = "SDK close";
	await client.close();
	stage = "worker EOF";
	await connection.disconnect();
	assert.equal(connection.state().status, "disconnected");
	assert.equal(connection.state().shared, undefined);
	assert.equal(tunnelClosed, true);
	assert.equal(worker?.exitCode, 0);
	stage = "closed listener";
	await assert.rejects(fetch(localUrl, { method: "POST", signal: AbortSignal.timeout(1500) }));
	console.log("ok compiled Electron Node worker + JWT verifier + real AgentHost over SDK loopback: authenticate, read excerpt, submit, query, scoped STEP read/receive, deduplicate, disconnect");
} finally {
	stage = "SDK cleanup";
	await client.close().catch(() => {});
	stage = "process cleanup";
	await connection.disconnect();
	stage = "host cleanup";
	await host.dispose();
	clearTimeout(limit);
}
