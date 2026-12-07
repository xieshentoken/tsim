import type { ViewPayload } from "../../shared/api.ts";
import type { WorkflowPreviewModel, WorkflowScope, WorkflowView } from "../../shared/simulation-workflow.ts";

/** Only the host-verified analysis binding can supply a cold STEP fallback. */
export function workflowFallbackModel(view: WorkflowView): WorkflowPreviewModel | undefined {
	const model = view.currentAnalysisModel;
	return model?.role === "setup" && model.file && /^[a-f0-9]{64}$/i.test(model.sha256 ?? "") ? model : undefined;
}

export function frameMatchesScope(payload: ViewPayload, scope: WorkflowScope): boolean {
	return payload.workflowScope?.project === scope.project && payload.workflowScope.taskId === scope.taskId;
}

/** Recovery is display-only. Every asynchronous boundary rechecks the user's navigation intent. */
export async function loadWorkflowViewport<T>({ load, current, show, restore, fallback, error }: {
	load(): Promise<T>;
	current(): boolean;
	show(value: T): void;
	restore(): boolean;
	fallback?: () => Promise<void>;
	error(message: string): void;
}): Promise<void> {
	try {
		const value = await load();
		if (current()) show(value);
	} catch (cause) {
		if (!current()) return;
		let message = (cause instanceof Error ? cause.message : String(cause))
			.replace(/^Error invoking remote method ['"]?thermal:workflowViewport['"]?:\s*(?:Error:\s*)?/, "");
		error(message);
		if (!restore() && fallback) {
			try { await fallback(); }
			catch (fallbackError) { message += ` STEP preview also failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`; }
		}
		if (current()) error(message);
	}
}
