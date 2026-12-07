import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { publicHttps } from "./oauth.ts";
import { readTunnelHealth } from "./tunnel-health.ts";

const executableDigest = "ea217729ecb82987c599b4eb7192ed0ec011a528dbbde33a8c94d9d6d59cf975";
// The control plane may hold the first poll for its normal 30 seconds.
export const tunnelStartupLimit = 40_000;
const privatePath = (path: string) => {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || realpathSync(path) !== path) {
		throw new Error("The tunnel needs a private work directory.");
	}
};

export function loopbackMcpUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(value);
	return !!match && Number(match[1]) <= 65535;
}

export function isRuntimeKey(value: unknown): value is string {
	return typeof value === "string" && /^sk-[A-Za-z0-9_-]{12,512}(?![\s\S])/.test(value);
}

export const tunnelFaultMessages = {
	client: "The verified OpenAI tunnel client is missing, damaged or unsupported on this computer.",
	local: "Could not start the tunnel in its local work folder.",
	timeout: "The OpenAI tunnel did not become ready. Check the tunnel ID, runtime key, workspace access and OAuth discovery.",
	offline: "The OpenAI tunnel stopped responding. Check your network and reconnect.",
	exit: "The OpenAI tunnel client exited. Check the runtime key, permissions and network connection.",
	authentication: "OpenAI rejected the tunnel runtime key. Check that the key is current and belongs to the tunnel’s organization.",
	permission: "OpenAI denied the tunnel poll. Check Tunnels Read and Use permissions and the tunnel’s organization.",
	tunnelNotFound: "OpenAI could not find the tunnel for this key. Check the tunnel ID and organization.",
	network: "The tunnel client could not reach OpenAI. Check the network and reconnect.",
	discovery: "The tunnel client could not discover OAuth metadata. Check the issuer and its discovery settings.",
	mcp: "The tunnel client could not reach the local MCP service. Reconnect to restart the local service.",
} as const;
type Fault = keyof typeof tunnelFaultMessages;
class TunnelFault extends Error {
	readonly fault: Fault;
	constructor(fault: Fault) { super(tunnelFaultMessages[fault]); this.fault = fault; }
}
type TunnelEvent = { type: "ready" | "stopped" } | { type: "fault"; fault: Fault };
export interface TunnelStart {
	tunnelId: string;
	issuer: string;
	localUrl: string;
	runtimeKey: string;
}

async function verifiedClient(repo: string, signal: AbortSignal): Promise<string> {
	const file = join(repo, ".chatgpt-tools", "tunnel-client-v0.0.20", "tunnel-client");
	const stat = lstatSync(file);
	if (process.platform !== "darwin" || process.arch !== "arm64" || !stat.isFile() || stat.nlink !== 1 ||
		stat.uid !== process.getuid?.() || (stat.mode & 0o022) || !(stat.mode & 0o100) ||
		stat.size !== 24628978 || realpathSync(file) !== file ||
		createHash("sha256").update(await readFile(file, { signal })).digest("hex") !== executableDigest) {
		throw new Error("The verified OpenAI tunnel client is unavailable.");
	}
	return file;
}

export function tunnelClientArgs(tunnelId: string, localUrl: string, issuerOrigin: string, socketPath: string): string[] {
	return [
		"run", "--control-plane.tunnel-id", tunnelId, "--control-plane.api-key", "env:CONTROL_PLANE_API_KEY",
		"--control-plane.base-url", "https://api.openai.com", "--mcp.server-url", `channel=main,url=${localUrl}`,
		"--mcp.oauth-trusted-origin", issuerOrigin, "--health.unix-socket", socketPath,
		// v0.0.20 needs plaintext HTTP for its loopback PRM registration.
		"--harpoon.allow-plaintext-http", "--harpoon.hosts-include-private=false",
		"--mcp.max-concurrent-requests", "6", "--control-plane.max-inflight", "6",
		"--control-plane.initial-poll-timeout", "5s", "--log.level", "warn", "--log.format", "json",
		"--forward-request-id", "none",
	];
}

/** Parent IPC is also the watchdog: EOF closes the owned client even if Electron exits abruptly. */
export function superviseTunnel(repo: string) {
	const stop = new AbortController();
	let started = false;
	let child: ChildProcess | undefined;
	let exited: Promise<void> | undefined;
	let folder: string | undefined;
	let closing: Promise<void> | undefined;
	const send = (message: TunnelEvent) => {
		if (process.connected) process.send?.(message, () => {});
	};

	function close() {
		stop.abort();
		return closing ??= (async () => {
			if (child && exited && child.exitCode === null && child.signalCode === null) {
				child.kill("SIGTERM");
				const escalation = setTimeout(() => child?.kill("SIGKILL"), 2500);
				try { await exited; }
				finally { clearTimeout(escalation); }
			}
			if (folder) rmSync(folder, { force: true, recursive: true });
			send({ type: "stopped" });
			if (process.connected) process.disconnect?.();
		})().catch(() => {
			send({ type: "fault", fault: "local" });
			if (process.connected) process.disconnect?.();
			process.exitCode = 1;
		});
	}

	async function start(input: TunnelStart) {
		if (!/^tunnel_[a-f0-9]{32}$/.test(input.tunnelId) || !loopbackMcpUrl(input.localUrl) || !isRuntimeKey(input.runtimeKey)) {
			throw new Error("Invalid tunnel configuration.");
		}
		const issuer = publicHttps(input.issuer);
		let file: string;
		try { file = await verifiedClient(repo, stop.signal); }
		catch { throw new TunnelFault("client"); }
		stop.signal.throwIfAborted();
		// Keep the Unix socket short and the spawned client's keys and caches private.
		folder = mkdtempSync(join(realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp"), "thermal-tunnel-"));
		privatePath(folder);
		const socketPath = join(folder, "ready.sock");
		child = spawn(file, tunnelClientArgs(input.tunnelId, input.localUrl, issuer.origin, socketPath), {
			cwd: folder, stdio: "ignore", shell: false,
			env: {
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: folder, TMPDIR: folder,
				XDG_CONFIG_HOME: join(folder, "config"), XDG_CACHE_HOME: join(folder, "cache"),
				CONTROL_PLANE_API_KEY: input.runtimeKey,
			},
		});
		input.runtimeKey = "";
		exited = new Promise(resolve => {
			child!.once("exit", () => resolve());
			child!.once("error", () => resolve());
		});
		const fault = () => {
			if (!stop.signal.aborted) {
				send({ type: "fault", fault: "exit" });
				void close();
			}
		};
		child.once("error", fault);
		child.once("exit", fault);
		const deadline = Date.now() + tunnelStartupLimit;
		for (;;) {
			const health = await readTunnelHealth(socketPath, stop.signal);
			if (health.ready) break;
			if (health.fault === "authentication" || health.fault === "permission" || health.fault === "tunnelNotFound") {
				throw new TunnelFault(health.fault);
			}
			if (Date.now() >= deadline) throw new TunnelFault(health.fault ?? "timeout");
			await delay(250, undefined, { signal: stop.signal });
		}
		stop.signal.throwIfAborted();
		send({ type: "ready" });
		let failures = 0;
		while (!stop.signal.aborted) {
			await delay(3000, undefined, { signal: stop.signal });
			const health = await readTunnelHealth(socketPath, stop.signal);
			failures = health.ready ? 0 : failures + 1;
			if (failures >= 3) throw new TunnelFault(health.fault ?? "offline");
		}
	}

	process.on("disconnect", () => void close());
	process.on("SIGTERM", () => void close());
	process.on("SIGINT", () => void close());
	process.on("message", (message: { type?: unknown; input?: TunnelStart } | null) => {
		if (message?.type === "close") return void close();
		if (message?.type !== "start" || started || !message.input) return;
		started = true;
		void start(message.input).catch(error => {
			message.input!.runtimeKey = "";
			if (!stop.signal.aborted) send({ type: "fault", fault: error instanceof TunnelFault ? error.fault : "local" });
			void close();
		});
	});
	if (!process.connected) void close();
}
