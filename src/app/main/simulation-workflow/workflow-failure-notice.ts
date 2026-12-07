import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { WorkflowView } from "../../shared/simulation-workflow.ts";
import { describeMeshFailure, hasMeshFeedback } from "./pi-feedback.ts";

export const WORKFLOW_FAILURE_NOTICE = "thermal-workflow-failure";

export function recordWorkflowFailure(session: AgentSession, view: WorkflowView, fingerprint?: string) {
	const { execution, preparation } = view;
	// A local checked mesh imported for a historical attempt already supersedes its failure.
	if (view.checkedMesh) return;
	const current = execution?.fingerprint === fingerprint ? execution : undefined;
	const failedPreparation = preparation?.stage === "blocked";
	let key: string;
	let text: string;
	if (current?.stage === "uncertain") {
		key = current.attemptId;
		text = current.message;
	} else if (current?.stage === "failed" && !current.run) {
		if (hasMeshFeedback(session, current.attemptId)) return;
		key = current.attemptId;
		text = current.meshFailure ? describeMeshFailure(current.meshFailure, current.message) : current.message;
	} else if (failedPreparation && !execution) {
		key = preparation.id;
		text = preparation.meshFailure ? describeMeshFailure(preparation.meshFailure, preparation.message) : preparation.message;
	} else return;
	const manager = session.sessionManager;
	if (manager.getEntries().some(entry => entry.type === "custom" && entry.customType === WORKFLOW_FAILURE_NOTICE &&
		(entry.data as { key?: string; text?: string } | undefined)?.key === key && (entry.data as { text?: string }).text === text)) return;
	const entryId = manager.appendCustomEntry(WORKFLOW_FAILURE_NOTICE, { key, text });
	return { kind: "notice" as const, noticeType: "workflowFailure" as const, text, entryId, timestamp: manager.getEntry(entryId)!.timestamp };
}
