import type { AppUi } from "../../../engine/types.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { AgentEvent } from "../../shared/api.ts";
import type { ConversationSimulation } from "./host.ts";

interface CurrentTask { workflow?: ConversationSimulation; taskId?: string; project: string; projectDir: string }

/** Bind the Pi adapter to its originating task, including calls that finish after a switch. */
export function cadPreprocessingUi(current: () => CurrentTask, emit: (event: AgentEvent) => void,
	ownerWorkflow?: ConversationSimulation, ownerTaskId?: string): NonNullable<AppUi["cadPreprocessing"]> {
	return async (request, signal) => {
		const before = current(), workflow = ownerWorkflow ?? before.workflow, taskId = ownerTaskId ?? before.taskId;
		if (!workflow || !taskId) throw new Error("Select a STEP in the current task before reviewing CAD issues.");
		const assertCurrent = () => {
			signal?.throwIfAborted();
			const active = current();
			if (active.workflow !== workflow || active.taskId !== taskId) throw new Error("The CAD issue task changed. Open the original task and list its issues again.");
		};
		assertCurrent();
		const review = workflow.modelReview.view();
		if (!review) throw new Error("Select a STEP in the current task before reviewing CAD issues.");
		const identity = request.identity ?? review.identity;
		const source = await inspectedSource(projectStepFile(before.projectDir, review.geometryFile));
		assertCurrent();
		if (identity !== review.identity || source.sha256 !== review.sourceSha256 || workflow.modelReview.view()?.identity !== identity) throw new Error("The CAD source or setup changed. List the current issues before continuing.");
		const view = request.action === "list" ? await workflow.cadPreprocessing.view(identity)
			: request.action === "select" ? await workflow.cadPreprocessing.select(identity, request.issueId)
			: await workflow.cadPreprocessing.prepare(identity, request.issueId);
		assertCurrent();
		if (!view) throw new Error("The CAD issue review is unavailable. Open the current model and list again.");
		if (workflow.modelReview.view()?.identity !== identity) throw new Error("The CAD source or setup changed during issue review.");
		if (request.action !== "list") {
			emit({ kind: "setupChanged", project: before.project, taskId });
			emit({ kind: "openModelReview", project: before.project, taskId, identity, step: "inspection", targetId: request.issueId });
		}
		return view;
	};
}
