import { parentPort, workerData } from "node:worker_threads";
import type { FlowSlicePatch } from "./flow-slices.ts";
import type { FlowSamplingOptions } from "./flow-sampling.ts";
import type { SliceAxis } from "./slices.ts";
import { integratePlanarFlow } from "./planar-flow.ts";

const { patch, axis, options } = workerData as { patch: FlowSlicePatch; axis: SliceAxis; options: FlowSamplingOptions };
try {
	const value = integratePlanarFlow(patch, axis, options);
	parentPort?.postMessage({ ok: true, value }, [value.positionsMm.buffer as ArrayBuffer, value.speedMps.buffer as ArrayBuffer, value.offsets.buffer as ArrayBuffer]);
} catch (error) {
	parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : "Streamline generation failed." });
}
