import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { FlowSlicePatch, FlowStreamlines } from "./flow-slices.ts";
import type { FlowSamplingOptions } from "./flow-sampling.ts";
import type { SliceAxis } from "./slices.ts";

/** CPU work stays off the Electron main thread; a replacement terminates its worker. */
export async function integrateFlowInWorker(patch: FlowSlicePatch, axis: SliceAxis, options: FlowSamplingOptions, signal: AbortSignal): Promise<FlowStreamlines> {
	signal.throwIfAborted();
	const source = new URL("./planar-flow-worker.ts", import.meta.url);
	const workerFile = existsSync(fileURLToPath(source)) ? source : new URL("./planar-flow-worker.mjs", import.meta.url);
	return await new Promise((resolve, reject) => {
		const worker = new Worker(workerFile, { workerData: { patch, axis, options }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 } });
		let settled = false;
		const finish = (error?: Error, value?: FlowStreamlines) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			void worker.terminate().then(() => error ? reject(error) : resolve(value!), reject);
		};
		const abort = () => finish(new Error("A newer flow section request replaced this one."));
		const timer = setTimeout(() => finish(new Error("Streamline generation timed out. Increase the seed spacing or use standard continuity.")), 45_000);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		worker.once("message", response => response?.ok === true ? finish(undefined, response.value) : finish(new Error(response?.error ?? "Streamline generation failed.")));
		worker.once("error", error => finish((error as Error & { code?: string }).code === "ERR_WORKER_OUT_OF_MEMORY"
			? new Error("Streamline generation exceeded the worker memory limit. Increase the seed spacing or use standard continuity.")
			: error instanceof Error ? error : new Error(String(error))));
		worker.once("exit", code => finish(new Error(`Streamline worker exited before completing (${code}).`)));
	});
}
