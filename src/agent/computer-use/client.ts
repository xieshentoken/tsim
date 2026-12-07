import { fork, type ChildProcess } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isRecord, type ComputerUseRequest, type ComputerUseResponse, type ComputerUseToolDescription, type ComputerUseResult, type ComputerUseWorkerConfig } from "./protocol.ts";
import { stopOwnedHelper } from "./helper-transport.ts";

export interface ComputerUseOptions {
	projectDir: string;
	agentDir: string;
	workerPath: string;
	helperPath: string;
	homeRoot: string;
	onSelect?: (title: string, options: string[], signal: AbortSignal) => Promise<string | undefined>;
	onNotify?: (message: string) => void;
	/** Reject roots/states that directly target these processes; this is not a desktop sandbox. */
	forbiddenPids?: number[];
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: Error): void;
	controller: AbortController;
	cleanup(): void;
}

/** An extension process has its own package state, HOME, configuration and native helper. */
export class ComputerUseClient {
	private readonly child: ChildProcess;
	private readonly socketDirectory: string;
	private readonly pending = new Map<string, PendingRequest>();
	private sequence = 0;
	private stderr = "";
	private closing = false;
	private ended = false;
	private disposing?: Promise<void>;
	private helperLaunched = false;
	private readonly exited: Promise<void>;
	private readonly options: ComputerUseOptions;

	constructor(options: ComputerUseOptions) {
		this.options = options;
		const ownHome = join(options.homeRoot, "data", "computer-use", "home");
		const ownTmp = join(options.homeRoot, "data", "computer-use", "tmp");
		mkdirSync(ownHome, { recursive: true });
		mkdirSync(ownTmp, { recursive: true });
		// macOS AF_UNIX paths cannot accommodate arbitrary application-folder lengths.
		const socketBase = process.platform === "darwin" ? "/private/tmp" : tmpdir();
		this.socketDirectory = mkdtempSync(join(socketBase, `thermal-cu-${process.getuid?.() ?? "user"}-`));
		chmodSync(this.socketDirectory, 0o700);
		const stat = lstatSync(this.socketDirectory);
		if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error("Computer-use socket directory is not owned by this user.");
		const env: NodeJS.ProcessEnv = {};
		for (const key of ["PATH", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) {
			if (process.env[key] !== undefined) env[key] = process.env[key];
		}
		const config: ComputerUseWorkerConfig = { projectDir: options.projectDir, agentDir: options.agentDir, helperPath: options.helperPath, homeRoot: options.homeRoot, socketPath: join(this.socketDirectory, "bridge.sock"), forbiddenPids: options.forbiddenPids };
		Object.assign(env, {
			HOME: ownHome, TMPDIR: ownTmp, TMP: ownTmp, TEMP: ownTmp,
			XDG_CACHE_HOME: join(ownHome, ".cache"), XDG_CONFIG_HOME: join(ownHome, ".config"),
			PI_CODING_AGENT_DIR: options.agentDir, PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1",
			PI_COMPUTER_USE_HELPER_APP_PATH: options.helperPath, PI_CU_SOCKET_PATH: config.socketPath,
			ELECTRON_RUN_AS_NODE: "1", THERMAL_COMPUTER_USE_WORKER_CONFIG: JSON.stringify(config),
		});
		try {
			this.child = fork(options.workerPath, [], { cwd: options.projectDir, env, execArgv: [], serialization: "advanced", detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe", "ipc"] });
		} catch (error) {
			rmSync(this.socketDirectory, { recursive: true, force: true });
			throw error;
		}
		this.child.stderr?.on("data", (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString()).slice(-16_384); });
		this.child.on("message", (message: unknown) => { void this.receive(message); });
		this.child.on("error", error => this.fail(error));
		this.exited = new Promise(resolve => this.child.once("close", (code, signal) => {
			this.ended = true;
			this.fail(new Error(`Computer-use worker exited (${signal ?? code ?? "unknown"}).${this.stderr ? ` ${this.stderr.trim()}` : ""}`));
			void (async () => {
				if (this.helperLaunched) {
					for (let attempt = 0; attempt < 10; attempt++) {
						if (await stopOwnedHelper(config.socketPath, options.helperPath)) break;
						await new Promise(done => setTimeout(done, 100));
					}
				}
			})().finally(() => { rmSync(this.socketDirectory, { recursive: true, force: true }); resolve(); });
		}));
	}

	private send(message: ComputerUseRequest): void {
		if (!this.child.connected) return;
		try { this.child.send(message, error => { if (error) this.fail(error); }); }
		catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
	}

	private fail(error: Error): void {
		for (const entry of this.pending.values()) {
			entry.controller.abort(); entry.cleanup(); entry.reject(error);
		}
		this.pending.clear();
	}

	private async receive(raw: unknown): Promise<void> {
		if (!isRecord(raw) || typeof raw.type !== "string") return;
		const message = raw as unknown as ComputerUseResponse;
		if (message.type === "helperLaunch") { this.helperLaunched = true; return; }
		if (message.type === "notify") {
			if (typeof message.message === "string") this.options.onNotify?.(message.message);
			return;
		}
		if (message.type === "select") {
			const pending = this.pending.get(message.requestId);
			if (!pending || typeof message.id !== "string" || typeof message.title !== "string" || !Array.isArray(message.options) || !message.options.every(option => typeof option === "string")) return;
			let value: string | undefined;
			try { value = await this.options.onSelect?.(message.title, message.options, pending.controller.signal); }
			catch { value = undefined; }
			if (!pending.controller.signal.aborted) this.send({ type: "selectResult", id: message.id, value: message.options.includes(value ?? "") ? value : undefined });
			return;
		}
		if (typeof message.id !== "string") return;
		const entry = this.pending.get(message.id);
		if (!entry) return;
		this.pending.delete(message.id); entry.cleanup(); entry.controller.abort();
		if (message.type === "result") entry.resolve(message.value);
		else if (message.type === "error") entry.reject(new Error(message.message));
		else entry.reject(new Error("Unexpected computer-use worker response."));
	}

	private request(type: "describe" | "execute", fields: { tool?: string; args?: unknown }, signal?: AbortSignal): Promise<unknown> {
		if (this.closing || this.ended) return Promise.reject(new Error("Computer-use session is closed."));
		if (signal?.aborted) return Promise.reject(new Error("Computer-use operation aborted."));
		const id = `cu-${++this.sequence}`;
		return new Promise((resolve, reject) => {
			const controller = new AbortController();
			const stop = (message: string) => {
				if (!this.pending.delete(id)) return;
				controller.abort(); cleanup(); this.send({ type: "cancel", id }); reject(new Error(message));
			};
			const aborted = () => stop("Computer-use operation aborted.");
			const timer = setTimeout(() => stop("Computer-use operation timed out."), type === "describe" ? 30_000 : 180_000);
			const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); };
			this.pending.set(id, { resolve, reject, controller, cleanup });
			signal?.addEventListener("abort", aborted, { once: true });
			this.send(type === "describe" ? { type, id } : { type, id, tool: fields.tool!, args: fields.args });
		});
	}

	async describe(): Promise<ComputerUseToolDescription[]> {
		return await this.request("describe", {}) as ComputerUseToolDescription[];
	}

	async execute(tool: string, args: unknown, signal?: AbortSignal): Promise<ComputerUseResult> {
		return await this.request("execute", { tool, args }, signal) as ComputerUseResult;
	}

	dispose(): Promise<void> {
		return this.disposing ??= this.close();
	}

	private async close(): Promise<void> {
		this.closing = true;
		this.fail(new Error("Computer-use session closed."));
		if (this.ended) return;
		this.send({ type: "shutdown", id: `cu-${++this.sequence}` });
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (process.platform !== "win32" && this.child.pid) process.kill(-this.child.pid, signal);
				else this.child.kill(signal);
			} catch { /* The owned process group already exited. */ }
		};
		const timer = setTimeout(() => kill("SIGTERM"), 4_000);
		const force = setTimeout(() => kill("SIGKILL"), 6_000);
		await this.exited;
		clearTimeout(timer); clearTimeout(force);
	}
}
