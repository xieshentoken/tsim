import type { ViewPayload } from "../../shared/api.ts";
import type { WorkflowPreviewModel, WorkflowScope } from "../../shared/simulation-workflow.ts";

export type PreviewSelection = { path: string } | { scope: WorkflowScope; model: WorkflowPreviewModel };
export type SelectedTarget =
	| { kind: "step"; selection: PreviewSelection }
	| { kind: "checkpoint"; checkpointId: string }
	| { kind: "result" | "mesh" | "history"; runId: string };

export function selectionOwns(target: SelectedTarget | undefined, payload: ViewPayload): boolean {
	if (!target) return false;
	if (target.kind === "checkpoint") return payload.reviewGridCheckpoint?.id === target.checkpointId;
	if (target.kind === "step") return payload.bundle.preview === "geometry" && ("model" in target.selection
		? payload.workflowModel?.id === target.selection.model.id : payload.request.runId === target.selection.path);
	return target.runId === payload.request.runId && (target.kind === "result" ? !payload.bundle.preview : target.kind === "mesh" && payload.bundle.preview === "mesh");
}

export function selectedPath(target: SelectedTarget): string | undefined {
	if (target.kind === "checkpoint") return undefined;
	return target.kind !== "step" ? target.runId : "model" in target.selection ? target.selection.model.file : target.selection.path;
}
