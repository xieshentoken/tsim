import type { SurfaceBundle } from "../../../engine/surfaces.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";

export const continuousSourceKey = (scope: WorkflowScope, id: string) => JSON.stringify([scope.project, scope.taskId, id]);
export type ContinuousSurfaceState = { key?: string; phase: "idle" | "loading" | "ready" | "error"; bundle?: SurfaceBundle; error?: string };

/** Own at most the current checkpoint's full surface; old requests never publish into new navigation. */
export function createCheckpointContinuousLoader(read: (scope: WorkflowScope, id: string) => Promise<SurfaceBundle>,
	publish: (state: ContinuousSurfaceState) => void) {
	let epoch = 0;
	let key: string | undefined;
	let cached: SurfaceBundle | undefined;
	let flight: Promise<void> | undefined;
	const clear = () => { epoch++; key = undefined; cached = undefined; flight = undefined; };
	const activate = (scope: WorkflowScope, id: string) => {
		const next = continuousSourceKey(scope, id);
		if (next === key) return;
		clear(); key = next;
		publish({ key, phase: "idle" });
	};
	return { activate, clear, load(scope: WorkflowScope, id: string) {
		activate(scope, id);
		if (cached) { publish({ key, phase: "ready", bundle: cached }); return Promise.resolve(); }
		if (flight) return flight;
		const owner = epoch, identity = key;
		publish({ key, phase: "loading" });
		const work = (async () => {
			try {
				const bundle = await Promise.resolve().then(() => read(scope, id));
				if (owner !== epoch || identity !== key) return;
				if (bundle.preview || !bundle.patches.length) throw new Error("The full temperature surface is unavailable.");
				cached = bundle;
				publish({ key, phase: "ready", bundle });
			} catch (error) {
				if (owner === epoch && identity === key) publish({ key, phase: "error", error: (error instanceof Error ? error.message : String(error))
					.replace(/^Error invoking remote method ['"]?[^'"]+['"]?:\s*(?:Error:\s*)?/, "") });
			} finally { if (owner === epoch && identity === key) flight = undefined; }
		})();
		flight = work;
		return work;
	} };
}
