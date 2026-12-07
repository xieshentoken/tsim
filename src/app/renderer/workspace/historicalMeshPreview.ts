import type { HistoricalMeshWindow } from "../../shared/model-window.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";

type Request = { scope: WorkflowScope; runId: string; requestId: number };
export type HistoricalMeshPreview = Request & (
	{ phase: "loading" } | { phase: "ready"; data: HistoricalMeshWindow } | { phase: "error"; message: string }
);

export function createHistoricalMeshPreview(
	read: (scope: WorkflowScope, runId: string) => Promise<HistoricalMeshWindow>,
	publish: (preview?: HistoricalMeshPreview) => void,
) {
	let intent = 0;
	return {
		clear() {
			intent++;
			publish(undefined);
		},
		async open(scope: WorkflowScope, runId: string) {
			const request = { scope, runId, requestId: ++intent };
			publish({ ...request, phase: "loading" });
			try {
				const data = await read(scope, runId);
				if (request.requestId !== intent) return;
				if (data.runId !== runId || data.scope.project !== scope.project || data.scope.taskId !== scope.taskId)
					throw new Error("The returned data does not match the selected project, task, or run.");
				publish({ ...request, phase: "ready", data });
			} catch (error) {
				if (request.requestId !== intent) return;
				const message = (error instanceof Error ? error.message : String(error))
					.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:previewHistoricalWorkflowMesh['"]?:\s*(?:Error:\s*)?/, "");
				publish({ ...request, phase: "error", message });
			}
		},
	};
}
