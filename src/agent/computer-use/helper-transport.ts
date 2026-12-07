import { realpath } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { isRecord } from "./protocol.ts";

interface NativeHelperRequests {
	daemonCommand<T>(command: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T>;
}

/** Upstream 0.5.1 only observes future abort events; reject already-cancelled retries too. */
export function guardHelperCancellation(helper: NativeHelperRequests): void {
	const original = helper.daemonCommand.bind(helper);
	helper.daemonCommand = async <T>(command: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
		signal?.throwIfAborted();
		return await original<T>(command, args, timeoutMs, signal);
	};
}

export function helperCommand(socketPath: string, command: string, signal?: AbortSignal, timeoutMs = 2_000): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(socketPath);
		let buffer = "";
		let complete = false;
		const finish = (error?: Error, value?: unknown) => {
			if (complete) return;
			complete = true; clearTimeout(timer); signal?.removeEventListener("abort", aborted); socket.destroy();
			if (error) reject(error); else resolve(value);
		};
		const aborted = () => finish(new Error("Computer-use operation aborted."));
		const timer = setTimeout(() => finish(new Error(`Computer-use helper '${command}' timed out.`)), timeoutMs);
		signal?.addEventListener("abort", aborted, { once: true });
		if (signal?.aborted) { aborted(); return; }
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ id: `thermal-${process.pid}`, cmd: command })}\n`));
		socket.on("data", chunk => {
			buffer += String(chunk);
			if (buffer.length > 1_048_576) { finish(new Error("Computer-use helper response exceeds its limit.")); return; }
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			try {
				const response = JSON.parse(buffer.slice(0, end));
				if (response.ok === true) finish(undefined, response.result);
				else finish(new Error(typeof response.error?.message === "string" ? response.error.message : `Computer-use helper '${command}' failed.`));
			} catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
		});
		socket.on("error", error => finish(error));
		socket.on("end", () => finish(new Error("Computer-use helper closed without a response.")));
	});
}

/** Both orderly shutdown and worker-crash recovery verify the private daemon's executable. */
export async function helperMatches(socketPath: string, helperPath: string, signal?: AbortSignal): Promise<boolean> {
	const diagnostics = await helperCommand(socketPath, "diagnostics", signal);
	if (!isRecord(diagnostics) || typeof diagnostics.executablePath !== "string") return false;
	const expected = await realpath(join(helperPath, "Contents", "MacOS", "bridge"));
	return await realpath(diagnostics.executablePath).catch(() => "") === expected;
}

export async function stopOwnedHelper(socketPath: string, helperPath: string): Promise<boolean> {
	if (!(await helperMatches(socketPath, helperPath).catch(() => false))) return false;
	try { await helperCommand(socketPath, "shutdown"); return true; }
	catch { return !(await helperMatches(socketPath, helperPath).catch(() => false)); }
}
