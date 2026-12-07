/** One isolated Python CAD invocation, including cancellation and attributable evidence. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface GeometryProgress {
	phase: string;
	elapsedMs: number;
	details: Record<string, unknown>;
}
export interface WorkerRunOptions {
	/** Coarser display tessellation for the current-task CAD fallback only. */
	previewDetail?: "coarse";
	/** Include all native instances in the GUI component inventory. */
	includeBodyInventory?: boolean;
	/** Budget for this operation; a separate, reported preparation precedes probes/previews. */
	timeoutMs?: number;
	/** Maximum time to prepare a reusable CAD model; defaults to ten minutes. */
	prepareTimeoutMs?: number;
	signal?: AbortSignal;
	onProgress?: (progress: GeometryProgress) => void;
}

export class GeometryWorkerError extends Error {
	readonly code: "timeout" | "aborted" | "resource" | "crash" | "worker-error" | "invalid-output";
	readonly command: string;
	readonly phase: string;
	readonly jobFile: string;
	readonly details: Record<string, unknown>;
	constructor(message: string, code: GeometryWorkerError["code"], command: string, phase: string, jobFile: string, details: Record<string, unknown> = {}) {
		super(message);
		this.name = "GeometryWorkerError";
		this.code = code; this.command = command; this.phase = phase; this.jobFile = jobFile; this.details = details;
	}
}

const PROGRESS_PREFIX = "THERMAL_GEOMETRY_PROGRESS ";
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
const seconds = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;

export async function runGeometryWorker<T>(input: {
	envScript: string; script: string; env: NodeJS.ProcessEnv; command: string;
	job: object; workDir: string; phase: string; budget: number; options: WorkerRunOptions; maxOutputBytes?: number;
}): Promise<T> {
	const { command, options, budget } = input;
	if (!Number.isFinite(budget) || budget <= 0) throw new Error("Geometry worker budget must be a positive finite number.");
	if (options.signal?.aborted) throw new Error(`Stopped before ${input.phase}.`);
	mkdirSync(input.workDir, { recursive: true });
	const runDir = mkdtempSync(join(input.workDir, `${command}-`));
	const requestId = randomUUID();
	const jobFile = join(runDir, `${command}.job.json`);
	const outFile = join(runDir, `${command}.out.json`);
	writeFileSync(jobFile, JSON.stringify({ ...input.job, requestId, out: outFile, cacheDir: join(input.workDir, "cad-cache") }));
	const started = Date.now();
	let last: GeometryProgress = { phase: input.phase, elapsedMs: 0, details: {} };
	let callbackError: unknown;
	const run = await new Promise<{ output: string; outcome: "exit" | "timeout" | "aborted"; code: number | null }>((resolve, reject) => {
		const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
		const shell = `. ${quote(input.envScript)}; exec "\${GMSH_PYTHON:-python3}" -I -B ${quote(input.script)} ${quote(command)} ${quote(jobFile)}`;
		const child = spawn("bash", ["-c", shell], { stdio: ["ignore", "pipe", "pipe"], env: input.env });
		let output = "", pending = "", outcome: "exit" | "timeout" | "aborted" = "exit", stopping = false;
		const stop = (reason: "timeout" | "aborted") => {
			if (stopping) return;
			stopping = true; outcome = reason; child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5000).unref();
		};
		const timer = setTimeout(() => stop("timeout"), budget);
		const onAbort = () => stop("aborted");
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
		const capture = (chunk: Buffer, progress: boolean) => {
			const text = chunk.toString(); output = (output + text).slice(-65_536);
			if (!progress || stopping) return;
			pending += text;
			let end: number;
			while ((end = pending.indexOf("\n")) >= 0) {
				const line = pending.slice(0, end); pending = pending.slice(end + 1);
				if (!line.startsWith(PROGRESS_PREFIX)) continue;
				try {
					const data: unknown = JSON.parse(line.slice(PROGRESS_PREFIX.length));
					if (!record(data) || typeof data.phase !== "string" || typeof data.elapsedMs !== "number" || !Number.isFinite(data.elapsedMs)) continue;
					last = { phase: data.phase, elapsedMs: data.elapsedMs, details: record(data.details) ? data.details : {} };
				} catch { continue; }
				try { options.onProgress?.(last); }
				catch (error) { callbackError = error; stop("aborted"); }
			}
			pending = pending.slice(-65_536);
		};
		child.stdout.on("data", (chunk: Buffer) => capture(chunk, true));
		child.stderr.on("data", (chunk: Buffer) => capture(chunk, false));
		child.on("error", (error) => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); reject(error); });
		child.on("close", code => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); resolve({ output, outcome, code }); });
	});
	if (callbackError) throw callbackError;
	const context = `\nLast phase: ${last.phase}${Object.keys(last.details).length ? ` ${JSON.stringify(last.details)}` : ""}.\nJob: ${jobFile}`;
	const fail = (message: string, code: ConstructorParameters<typeof GeometryWorkerError>[1], details: Record<string, unknown> = {}): never => {
		throw new GeometryWorkerError(message + context, code, command, last.phase, jobFile, { elapsedMs: Date.now() - started, budgetMs: budget, ...last.details, ...details });
	};
	if (run.outcome === "aborted") return fail(`Stopped while ${input.phase}: the geometry worker was killed.`, "aborted");
	if (run.outcome === "timeout") return fail(`The geometry worker timed out after ${seconds(budget)} while ${input.phase}. This time limit does not establish a stall, invalid STEP, or an unsuitable mesh size.`, "timeout");
	if (last.phase === "assembly-repair-memory-limit") return fail(
		"Assembly STEP repair exceeded its working memory budget and was stopped.", "resource");
	if (last.phase === "assembly-repair-memory-monitor-error") return fail(
		"The assembly STEP worker could not track its working memory and was stopped.", "resource");
	if (last.phase === "strict-mesh-memory-limit") return fail(
		"Strict mesh generation exceeded its working memory budget and was stopped.", "resource");
	if (last.phase === "strict-mesh-memory-monitor-error") return fail(
		"The strict mesh worker could not track its working memory and was stopped.", "resource");
	if (run.code !== 0 || !existsSync(outFile)) return fail(`The geometry worker crashed while ${input.phase} (exit ${run.code ?? "?"} after ${((Date.now() - started) / 1000).toFixed(1)} s).\n${run.output.trim().slice(-2000) || "It printed nothing."}`, "crash", { exitCode: run.code });
	if (input.maxOutputBytes && statSync(outFile).size > input.maxOutputBytes) {
		return fail(`The ${command} worker output exceeded its ${input.maxOutputBytes / (1024 * 1024)} MiB evidence limit.`, "invalid-output");
	}
	let output: unknown;
	try { output = JSON.parse(readFileSync(outFile, "utf8")); }
	catch (error) { return fail(`Malformed geometry worker output: ${error instanceof Error ? error.message : String(error)}`, "invalid-output"); }
	if (!record(output) || output.requestId !== requestId || typeof output.ok !== "boolean") return fail("Malformed or foreign geometry worker output; no result was accepted.", "invalid-output");
	if (!output.ok) return fail(typeof output.error === "string" ? output.error : "The geometry worker reported an unspecified error.",
		last.phase === "strict-mesh-cell-limit" ? "resource" : "worker-error", record(output.failure) ? output.failure : {});
	if (!("result" in output)) return fail("Malformed geometry worker output without a result.", "invalid-output");
	return output.result as T;
}
