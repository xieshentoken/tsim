import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { strictObject } from "../../../collaboration/contracts.ts";
import { checkJson } from "../../../collaboration/json.ts";
import { parseWorkerConfig } from "../../../integrations/chatgpt/mcp/rpc.ts";
import { handoffScopes, publicHttps } from "../../../integrations/chatgpt/oauth.ts";
import type { CollaborationConfig, CollaborationConnection } from "../../shared/collaboration.ts";
import type { chatGPTConnection } from "./connection.ts";

const chatGptHome = "https://chatgpt.com/";
const conversationPattern = /^https:\/\/chatgpt\.com\/c\/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![\s\S])/;
const remote = Type.Optional(strictObject({
	tunnelId: Type.String({ pattern: "^(?:tunnel_[a-f0-9]{32})?(?![\\s\\S])" }),
	resourceUrl: Type.String({ maxLength: 1024 }),
	issuer: Type.String({ minLength: 1, maxLength: 1024 }),
	ownerSubject: Type.String({ maxLength: 256, pattern: "^[A-Za-z0-9_.|:@-]*(?![\\s\\S])" }),
	clientId: Type.String({ maxLength: 256, pattern: "^[A-Za-z0-9_./:-]*(?![\\s\\S])" }),
	externalMcpUrl: Type.Optional(Type.String({ maxLength: 1024 })),
	externalLoopbackPort: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65535 })),
}));
const configSchema = Type.Union([
	strictObject({ destination: Type.Literal("home"), remote }),
	strictObject({ destination: Type.Literal("conversation"), conversationUrl: Type.String({ maxLength: 120, pattern: conversationPattern.source }), remote }),
]);
const storedConfig = strictObject({ version: Type.Literal(1), config: configSchema });
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const notFound = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

function parseConfig(value: unknown): CollaborationConfig {
	let config: CollaborationConfig;
	try { config = checkJson(configSchema, value); }
	catch { throw new Error("Check the ChatGPT conversation URL and tunnel settings. Use the exact values shown by ChatGPT and your OAuth provider."); }
	if (config.remote) {
		const { issuer, resourceUrl, clientId, ownerSubject, externalMcpUrl, externalLoopbackPort } = config.remote;
		if (resourceUrl) publicHttps(resourceUrl);
		publicHttps(issuer);
		if (externalMcpUrl) publicHttps(externalMcpUrl);
		if (!parseWorkerConfig({ resourceUrl, authorizationServer: issuer, scopes: handoffScopes,
			...(externalMcpUrl === undefined && externalLoopbackPort === undefined ? {} : { externalMcpUrl, externalLoopbackPort }) })) {
			throw new Error("Check the OAuth issuer, audience, and MCP ingress settings.");
		}
		if (externalMcpUrl ? (!clientId || !ownerSubject || !!config.remote.tunnelId) : !config.remote.tunnelId) {
			throw new Error("Enter the OpenAI tunnel ID or provide complete settings for an external MCP endpoint.");
		}
		if (/^sk-/.test(ownerSubject) || /^sk-/.test(clientId) ||
			(clientId.includes("/") && !/^https:\/\/chatgpt\.com\/oauth\/(?:[A-Za-z0-9_-]+\/)?client\.json$/.test(clientId))) {
			throw new Error("Enter the OAuth user ID and ChatGPT OAuth client ID. Keep credentials out of these fields.");
		}
	}
	return config;
}

function directory(path: string, device: number): void {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.dev !== device ||
		(stat.mode & 0o022) !== 0 || realpathSync(path) !== path) throw new Error("The collaboration settings folder is not private.");
}

/** Non-secret destination settings only. A lost session is never silently reconnected. */
function sessionConfig(homeRoot: string) {
	const data = join(homeRoot, "data");
	const folder = join(data, "chatgpt");
	const file = join(folder, "connection.json");
	const maxConfigBytes = 4096;

	function checkedFolder(create: boolean): number {
		const device = lstatSync(homeRoot).dev;
		directory(homeRoot, device);
		directory(data, device);
		if (create) {
			try { mkdirSync(folder, { mode: 0o700 }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		directory(folder, device);
		return device;
	}
	function syncFolder(path: string): void {
		const fd = openSync(path, readFlags | constants.O_DIRECTORY);
		try { fsyncSync(fd); }
		finally { closeSync(fd); }
	}
	function read(): CollaborationConfig | undefined {
		try {
			const device = checkedFolder(false);
			const fd = openSync(file, readFlags);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile() || stat.dev !== device || stat.uid !== process.getuid?.() ||
					stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size < 1 || stat.size > maxConfigBytes) {
					throw new Error("Invalid collaboration settings file.");
				}
				const bytes = Buffer.alloc(maxConfigBytes + 1);
				const length = readSync(fd, bytes);
				if (length !== stat.size) throw new Error("Invalid collaboration settings size.");
				const saved = checkJson(storedConfig, JSON.parse(bytes.toString("utf8", 0, length)));
				return parseConfig(saved.config);
			} finally { closeSync(fd); }
		} catch (cause) {
			if (notFound(cause)) return undefined;
			throw new Error("Could not read the local ChatGPT configuration.", { cause });
		}
	}
	return {
		read,
		write(config: CollaborationConfig): void {
			try {
				checkedFolder(true);
				read(); // Do not silently replace a linked or damaged record.
				const stage = join(folder, `.connection-${randomUUID()}`);
				const fd = openSync(stage, "wx", 0o600);
				try {
					try {
						writeFileSync(fd, JSON.stringify({ version: 1, config }));
						fsyncSync(fd);
					} finally { closeSync(fd); }
					renameSync(stage, file);
					syncFolder(folder);
					syncFolder(data);
				} finally { rmSync(stage, { force: true }); }
			} catch (cause) { throw new Error("Could not save the local ChatGPT configuration.", { cause }); }
		},
	};
}

export function collaborationSession(homeRoot: string, openExternal: (url: string) => Promise<void>, transport: ReturnType<typeof chatGPTConnection>) {
	const config = sessionConfig(homeRoot);
	let stopped = false;
	let changing = false;

	function state(): CollaborationConnection {
		const saved = config.read();
		return saved ? { config: saved, ...transport.state() } : { status: "unconfigured" };
	}
	function assertRunning() {
		if (stopped) throw new Error("ThermalSim is closing.");
		if (changing) throw new Error("Wait for the current ChatGPT connection change to finish.");
	}

	return {
		state,
		configure(value: unknown) {
			assertRunning();
			const desired = parseConfig(value);
			const status = transport.state().status;
			if (status !== "disconnected" && status !== "error") throw new Error("Disconnect this app before changing its ChatGPT settings.");
			config.write(desired);
			transport.resetError();
			return state();
		},
		connect(runtimeKey: unknown) {
			assertRunning();
			const saved = config.read();
			if (!saved?.remote) throw new Error("Configure the ChatGPT tunnel and OAuth issuer first.");
			transport.connect(saved.remote, runtimeKey);
			return state();
		},
		async disconnect() {
			assertRunning();
			await transport.disconnect();
			return state();
		},
		/** A fresh session drops the old grant and never retries a handoff or browser upload. */
		async reconnect(signal?: AbortSignal) {
			assertRunning();
			const saved = config.read();
			if (!saved?.remote?.externalMcpUrl) throw new Error("Reconnect from ChatGPT collaboration with the tunnel runtime key.");
			changing = true;
			try {
				await transport.disconnect();
				if (stopped) throw new Error("ThermalSim is closing.");
				signal?.throwIfAborted();
				transport.connect(saved.remote, "");
				return state();
			} finally { changing = false; }
		},
		/** Use ChatGPT home for the next account. OAuth identity is configured separately. */
		async switchAccount() {
			assertRunning();
			changing = true;
			try {
				await transport.disconnect();
				if (stopped) throw new Error("ThermalSim is closing.");
				const saved = config.read();
				if (saved?.destination === "conversation") {
					config.write({ destination: "home", ...(saved.remote ? { remote: saved.remote } : {}) });
				}
				return state();
			} finally { changing = false; }
		},
		async openChatGPT() {
			const saved = config.read();
			await openExternal(saved?.destination === "conversation" ? saved.conversationUrl : chatGptHome);
		},
		async dispose() {
			stopped = true;
			await transport.disconnect();
		},
	};
}
