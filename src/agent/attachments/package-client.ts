import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

/** Termination is awaited before the caller removes incomplete package snapshots. */
export async function packageWorker<T>(input: object, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted();
	const source = new URL("./package-worker.ts", import.meta.url);
	const workerFile = existsSync(fileURLToPath(source)) ? source : new URL("./attachment-package-worker.mjs", import.meta.url);
	return await new Promise<T>((resolve, reject) => {
		const worker = new Worker(workerFile, { workerData: input, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 } });
		let settled = false;
		const finish = (error?: Error, value?: T) => {
			if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
			void worker.terminate().then(() => error ? reject(error) : resolve(value!), reject);
		};
		const abort = () => finish(new Error("Package reading cancelled."));
		const timer = setTimeout(() => finish(new Error("Package reading timed out after 120 seconds.")), 120_000);
		signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
		worker.once("message", response => response?.ok === true ? finish(undefined, response.value) : finish(new Error(response?.error ?? "Package operation failed.")));
		worker.once("error", error => finish(error instanceof Error ? error : new Error(String(error))));
		worker.once("exit", code => finish(new Error(`Package worker exited before completing (${code}).`)));
	});
}
