/** Loads only the application's pinned extension; no Pi resource discovery or model is created. */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { createJiti } from "jiti";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isComputerUseTool, isRecord, type ComputerUseRequest, type ComputerUseResponse, type ComputerUseWorkerConfig } from "./protocol.ts";
import { ComputerUseTargetPolicy } from "./target-policy.ts";
import { guardHelperCancellation, helperMatches, stopOwnedHelper } from "./helper-transport.ts";

const runFile = promisify(execFile);
const config = JSON.parse(process.env.THERMAL_COMPUTER_USE_WORKER_CONFIG ?? "null") as ComputerUseWorkerConfig | null;
if (!config || ![config.projectDir, config.agentDir, config.helperPath, config.homeRoot, config.socketPath].every(value => typeof value === "string" && value.length > 0)) throw new Error("Missing application computer-use worker configuration.");
const workerConfig = config;
const policy = new ComputerUseTargetPolicy(workerConfig.forbiddenPids);
const tools = new Map<string, ToolDefinition>();
const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
const operations = new Map<string, AbortController>();
const selections = new Map<string, { resolve(value?: string): void; cleanup(): void }>();
let helperOwned = false;
let helperLaunched = false;
let helperStarting: Promise<void> | undefined;
let nextMessage = 0;
let shuttingDown: Promise<void> | undefined;

function send(message: ComputerUseResponse): void {
	if (process.connected) process.send?.(message);
}

async function matchingHelper(signal?: AbortSignal): Promise<boolean> {
	return await helperMatches(workerConfig.socketPath, workerConfig.helperPath, signal);
}

async function startHelper(signal: AbortSignal): Promise<void> {
	if (process.platform !== "darwin") throw new Error("This application's bundled computer-use helper currently supports macOS only.");
	await access(join(workerConfig.helperPath, "Contents", "MacOS", "bridge"), constants.X_OK);
	signal.throwIfAborted();
	helperLaunched = true;
	send({ type: "helperLaunch" });
	await runFile("/usr/bin/open", ["-n", "-g", workerConfig.helperPath, "--args", "serve", "--socket", workerConfig.socketPath], { signal, timeout: 15_000, maxBuffer: 16_384 });
	for (let attempt = 0; attempt < 30; attempt++) {
		signal.throwIfAborted();
		try {
			if (!(await matchingHelper(signal))) throw new Error("Computer-use helper executable does not match the application's bundle.");
			helperOwned = true;
			return;
		} catch (error) {
			if (signal.aborted || attempt === 29) throw error;
			await new Promise<void>((resolve, reject) => {
				const aborted = () => { clearTimeout(timer); reject(new Error("Computer-use operation aborted.")); };
				const timer = setTimeout(() => { signal.removeEventListener("abort", aborted); resolve(); }, 100);
				signal.addEventListener("abort", aborted, { once: true });
			});
		}
	}
}

async function ensureHelper(signal: AbortSignal): Promise<void> {
	if (helperOwned) return;
	helperStarting ??= startHelper(signal).finally(() => { helperStarting = undefined; });
	await helperStarting;
}

function context(requestId: string, signal: AbortSignal): ExtensionContext {
	return {
		cwd: workerConfig.projectDir,
		hasUI: true,
		mode: "rpc",
		signal,
		sessionManager: { getBranch: () => [] },
		ui: {
			select: async (title: string, options: string[]) => {
				if (signal.aborted) return undefined;
				const id = `select-${++nextMessage}`;
				return await new Promise<string | undefined>(resolve => {
					const aborted = () => { selections.delete(id); cleanup(); resolve(undefined); };
					const cleanup = () => signal.removeEventListener("abort", aborted);
					selections.set(id, { resolve, cleanup }); signal.addEventListener("abort", aborted, { once: true });
					send({ type: "select", id, requestId, title, options });
				});
			},
			notify: (message: string) => send({ type: "notify", message }),
		},
	} as unknown as ExtensionContext;
}

const loaded = (async () => {
	const require = createRequire(import.meta.url);
	const entry = require.resolve("@injaneity/pi-computer-use/extensions/computer-use.ts");
	// Cache modules only inside this dedicated process, preserving the extension's singleton imports.
	const jiti = createJiti(import.meta.url, { moduleCache: true, fsCache: false });
	const factory = await jiti.import<(pi: unknown) => void>(entry, { default: true });
	if (process.platform === "darwin") {
		const native = await jiti.import<{ macosHelper: Parameters<typeof guardHelperCancellation>[0] & { launchDaemon(signal?: AbortSignal): Promise<void> } }>(require.resolve("@injaneity/pi-computer-use/src/platform/macos/helper.ts"));
		guardHelperCancellation(native.macosHelper);
		// An external socket disables upstream's launcher. Recheck must restart our bundled helper.
		native.macosHelper.launchDaemon = signal => startHelper(signal ?? new AbortController().signal);
	}
	await factory({
		registerTool: (tool: ToolDefinition) => {
			if (!isComputerUseTool(tool.name) || tools.has(tool.name)) throw new Error(`Unexpected computer-use tool '${tool.name}'.`);
			tools.set(tool.name, tool);
		},
		registerCommand: () => {},
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			const existing = handlers.get(event) ?? []; existing.push(handler); handlers.set(event, existing);
		},
	});
})();

async function shutdown(): Promise<void> {
	return shuttingDown ??= (async () => {
		for (const controller of operations.values()) controller.abort();
		await loaded.catch(() => {});
		// A cancelled launch can already have created the daemon before ownership was confirmed.
		if (helperLaunched) {
			await helperStarting?.catch(() => {});
			for (let attempt = 0; attempt < 10; attempt++) {
				if (await stopOwnedHelper(workerConfig.socketPath, workerConfig.helperPath)) break;
				await new Promise(resolve => setTimeout(resolve, 100));
			}
		}
		for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, context("shutdown", new AbortController().signal));
	})();
}

async function receive(raw: unknown): Promise<void> {
	if (!isRecord(raw) || typeof raw.type !== "string" || typeof raw.id !== "string") return;
	const request = raw as unknown as ComputerUseRequest;
	if (request.type === "cancel") { operations.get(request.id)?.abort(); return; }
	if (request.type === "selectResult") {
		const selection = selections.get(request.id);
		if (selection) { selections.delete(request.id); selection.cleanup(); selection.resolve(typeof request.value === "string" ? request.value : undefined); }
		return;
	}
	if (request.type === "shutdown") {
		await shutdown().catch(error => send({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) }));
		process.exit(0);
	}
	if (shuttingDown) { send({ type: "error", id: request.id, message: "Computer-use session is closing." }); return; }
	const controller = new AbortController(); operations.set(request.id, controller);
	try {
		await loaded;
		controller.signal.throwIfAborted();
		if (request.type === "describe") {
			const descriptions = [...tools.values()].map(({ name, label, description, parameters, promptSnippet, promptGuidelines }) => ({ name, label, description, parameters, promptSnippet, promptGuidelines }));
			send({ type: "result", id: request.id, value: descriptions });
		} else if (request.type === "execute") {
			const tool = tools.get(request.tool);
			if (!tool) throw new Error(`Unknown computer-use tool '${request.tool}'.`);
			const args = validateToolArguments(tool, { type: "toolCall", id: request.id, name: tool.name, arguments: request.args as Parameters<typeof validateToolArguments>[1]["arguments"] });
			policy.before(tool.name, args);
			await ensureHelper(controller.signal);
			controller.signal.throwIfAborted();
			const result = await tool.execute(request.id, args, controller.signal, undefined, context(request.id, controller.signal) as Parameters<ToolDefinition["execute"]>[4]);
			controller.signal.throwIfAborted();
			policy.after(tool.name, args, result);
			send({ type: "result", id: request.id, value: result });
		}
	} catch (error) { send({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) }); }
	finally { operations.delete(request.id); }
}

process.on("message", message => { void receive(message); });
process.on("disconnect", () => { void shutdown().finally(() => process.exit(0)); });
process.on("SIGTERM", () => { void shutdown().finally(() => process.exit(0)); });
