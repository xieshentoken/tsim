import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { ColabCpuShape, ColabRuntimeChoice } from "../../shared/colab-runtime.ts";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runColabResultStream, type ColabStreamRequest } from "./colab-download-stream.ts";

export interface ColabSelector { cliPath: string; session: string }

const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

interface ColabSessionRow { session: string; endpoint: string; shape?: ColabCpuShape }

function sessionRows(output: string): ColabSessionRow[] {
	return output.split(/\r?\n/).flatMap(line => {
		const row = line.match(/^\[([^\]\r\n]{1,512})\] ([^ |\s]{1,512}) \| Hardware: ([^|]+?) \| Shape: ([^|]+?) \| Variant: ([^|]+?)(?: \| Status: .*)?$/);
		if (!row) return [];
		const [, session, endpoint, hardware, shape, variant] = row;
		const cpuShape = hardware === "CPU" && variant === "DEFAULT"
			? shape === "Standard" ? "standard" : shape === "High-RAM" ? "high-ram" : undefined
			: undefined;
		return [{ session, endpoint, shape: cpuShape }];
	});
}

function assignmentOf(row: ColabSessionRow): ColabRuntimeChoice | undefined {
	if (!row.shape || !SESSION_NAME.test(row.session)) return undefined;
	const assignment = createHash("sha256").update(JSON.stringify([row.session, row.endpoint, row.shape])).digest("hex");
	return { session: row.session, shape: row.shape, assignment };
}

const MAX_OUTPUT = 8 * 1024 ** 2;
const sessionQueue = new Map<string, Promise<unknown>>();

export function checkedColabSelector(config: ColabSelector): ColabSelector {
	if (!isAbsolute(config.cliPath) || config.cliPath.length > 2048 || /[\u0000-\u001f]/.test(config.cliPath)) {
		throw new Error("Select the absolute path to the installed Google Colab CLI executable.");
	}
	if (!SESSION_NAME.test(config.session)) {
		throw new Error("Enter the exact named Colab session using letters, numbers, dots, hyphens, or underscores.");
	}
	return { cliPath: config.cliPath, session: config.session };
}

export async function colabExecutable(path: string): Promise<string> {
	try {
		const executable = await realpath(path);
		await access(executable, constants.X_OK);
		if (!(await stat(executable)).isFile()) throw new Error();
		return executable;
	} catch {
		throw new Error("The Google Colab CLI executable is unavailable. Install google-colab-cli 0.8 or later and select its colab executable.");
	}
}

export class ColabAllocationRefused extends Error {}

function safeFailure(output: string): Error {
	if (output.split(/\r?\n/).some(line => line.startsWith("[colab] Allocation refused (precondition failed)."))) {
		return new ColabAllocationRefused("Google Colab refused the allocation. Check account capacity or quota before requesting another runtime.");
	}
	if (/enter the authorization code|authorize colab-cli|failed to (?:read|refresh).*oauth|invalid_grant|client oauth config|reauthentication/i.test(output)) {
		return new Error("Authenticate the Google Colab CLI in your terminal with colab sessions, then connect the named runtime.");
	}
	if (/session .*not found|session .*appears to be lost|no active sessions/i.test(output)) {
		return new Error("The named Colab session is unavailable. Check colab sessions in your terminal and reconnect the existing runtime.");
	}
	return new Error("The Colab CLI operation failed. Check the existing runtime and network before reconnecting.");
}

/** Use the official CLI without a shell. Provider stdout/stderr can contain proxy and OAuth tokens. */
function invoke(path: string, args: string[], signal: AbortSignal, timeoutMs: number): Promise<string> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(path, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
		let size = 0, failure: Error | undefined, kill: NodeJS.Timeout | undefined;
		const stdout: Buffer[] = [], stderr: Buffer[] = [];
		const stop = (error: Error) => {
			if (failure) return;
			failure = error;
			child.kill("SIGTERM");
			kill = setTimeout(() => child.kill("SIGKILL"), 1000);
			kill.unref();
		};
		const onAbort = () => stop(new DOMException("The Colab operation was interrupted.", "AbortError"));
		const timer = setTimeout(() => stop(new Error("The Colab CLI did not respond in time. Reconnect the same job to check its state.")), timeoutMs);
		timer.unref();
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]] as const) {
			stream?.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_OUTPUT) stop(new Error("The Colab CLI response exceeded the supported size."));
				else chunks.push(chunk);
			});
		}
		child.on("error", () => { failure ??= new Error("Cannot start the Google Colab CLI. Verify the selected executable in your terminal."); });
		child.on("close", code => {
			clearTimeout(timer);
			if (kill) clearTimeout(kill);
			signal.removeEventListener("abort", onAbort);
			const output = Buffer.concat(stdout).toString("utf8");
			if (failure) reject(failure);
			else if (code !== 0) reject(safeFailure(output + Buffer.concat(stderr).toString("utf8")));
			else resolve(output);
		});
	});
}

export class ColabCli {
	readonly selector: ColabSelector;

	constructor(selector: ColabSelector) { this.selector = checkedColabSelector(selector); }

	private async queued<T>(invokeOperation: (path: string) => Promise<T>): Promise<T> {
		const path = await colabExecutable(this.selector.cliPath);
		// Parallel CLI writers can collide in the official CLI's per-user session metadata.
		const operation = (sessionQueue.get(path) ?? Promise.resolve()).catch(() => undefined)
			.then(() => invokeOperation(path));
		sessionQueue.set(path, operation);
		try { return await operation; }
		finally { if (sessionQueue.get(path) === operation) sessionQueue.delete(path); }
	}

	run(args: string[], signal: AbortSignal, timeoutMs = 90_000): Promise<string> {
		return this.queued(path => invoke(path, args, signal, timeoutMs));
	}

	downloadResultStream(request: ColabStreamRequest, signal: AbortSignal, onChunk: (index: number) => void): Promise<boolean> {
		return this.queued(path => runColabResultStream(path, this.selector.session, request, signal, onChunk));
	}

	async checkVersion(signal: AbortSignal): Promise<void> {
		const output = await this.run(["version"], signal, 15_000);
		const match = output.match(/^Version:\s*(\d+)\.(\d+)\.\d+[^\n]*$/m);
		if (!match || (Number(match[1]) === 0 && Number(match[2]) < 8)) {
			throw new Error("Select the official Google Colab CLI version 0.8 or later. Verify it with colab version.");
		}
	}

	async sessions(signal: AbortSignal): Promise<ColabSessionRow[]> {
		const output = await this.run(["sessions"], signal, 30_000);
		const rows = sessionRows(output);
		if (!rows.length && !output.split(/\r?\n/).includes("[colab] No active sessions found on server.")) {
			throw safeFailure(output);
		}
		return rows;
	}

	async cpuRuntime(signal: AbortSignal, expectedShape?: ColabCpuShape): Promise<ColabRuntimeChoice> {
		const output = await this.run(["status", "-s", this.selector.session], signal, 30_000);
		const rows = sessionRows(output).filter(row => row.session === this.selector.session);
		if (rows.length !== 1) throw safeFailure(output);
		const assignment = assignmentOf(rows[0]);
		if (!assignment || (expectedShape && assignment.shape !== expectedShape)) {
			throw new Error("Select a matching Google Colab Standard CPU or High-RAM CPU session.");
		}
		return assignment;
	}

	async createCpuRuntime(shape: ColabCpuShape, signal: AbortSignal): Promise<void> {
		const args = ["new", "-s", this.selector.session];
		if (shape === "high-ram") args.push("--high-mem");
		const output = await this.run(args, signal, 120_000);
		if (!output.split(/\r?\n/).includes("[colab] Session READY.")) {
			throw new Error("The Colab CLI did not confirm the new session.");
		}
	}

	static cpuChoices(rows: ColabSessionRow[]): ColabRuntimeChoice[] {
		return rows.flatMap(row => {
			const choice = assignmentOf(row);
			return choice ? [choice] : [];
		});
	}

	/** Colab reports account-wide usage. Retain only the capacity rate and assignment count. */
	async accountUsage(signal: AbortSignal): Promise<{ computeUnitsPerHour: number; activeAssignments: number; observedAt: string } | undefined> {
		try {
			const lines = (await this.run(["usage"], signal, 12_000)).split(/\r?\n/);
			const rate = lines.flatMap(line => line.match(/^Usage rate: (\d+(?:\.\d+)?)\/hr$/)?.slice(1) ?? []);
			const assignments = lines.flatMap(line => line.match(/^Active assignments: (\d+)$/)?.slice(1) ?? []);
			const computeUnitsPerHour = Number(rate[0]), activeAssignments = Number(assignments[0]);
			if (rate.length !== 1 || assignments.length !== 1 ||
				!Number.isFinite(computeUnitsPerHour) || !Number.isSafeInteger(activeAssignments)) return undefined;
			return { computeUnitsPerHour, activeAssignments, observedAt: new Date().toISOString() };
		} catch {
			signal.throwIfAborted();
			return undefined;
		}
	}

	async execute(code: string, signal: AbortSignal, timeoutMs: number): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), "thermal-colab-request-"));
		try {
			const file = join(directory, "request.py");
			await writeFile(file, code, { flag: "wx", mode: 0o600, signal });
			return await this.run(["exec", "-s", this.selector.session, "--timeout", String(Math.ceil(timeoutMs / 1000)), "-f", file], signal, timeoutMs + 15_000);
		} finally { await rm(directory, { recursive: true, force: true }); }
	}
}
