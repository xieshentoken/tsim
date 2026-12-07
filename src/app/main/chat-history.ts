import { CHAT_MATERIAL_RECEIPT } from "./engineer-setup/chat-material.ts";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ChatItem } from "../shared/api.ts";
import type { ChatAttachment } from "../shared/attachments.ts";
import { ATTACHMENT_MESSAGE_TYPE, promptHash, savedAttachments } from "./attachment-prompt.ts";
import { MANUAL_COMPACTION_NOTICE } from "./chat-commands.ts";
import { CHAT_REPORT_RECEIPT } from "./chat-report.ts";
import { meshOutcomeFrom } from "../shared/mesh-progress.ts";
import { meshReceiptNotice, NATIVE_MESH_RECEIPT } from "./simulation-workflow/pi-feedback.ts";
import { sameSolverResult } from "../shared/solver-result.ts";
import { cloudMeshNoticeItem, CLOUD_MESH_ACCEPTANCE_NOTICE } from "./simulation-workflow/cloud-mesh-notice.ts";
import { solverResultItem, SOLVER_RESULT_NOTICE } from "./simulation-workflow/solver-result-notice.ts";
import { WORKFLOW_FAILURE_NOTICE } from "./simulation-workflow/workflow-failure-notice.ts";
import { TOPOLOGY_STUDY_NOTICE } from "../../agent/topology-feedback.ts";
import { TOPOLOGY_VALIDATION_NOTICE } from "../../agent/topology-validation-feedback.ts";
import { CAD_PREPROCESSING_NOTICE } from "./simulation-workflow/cad-preprocessing-feedback.ts";

/** Read the persisted branch, including messages no longer in the model context. */
export function chatHistory(manager: SessionManager): ChatItem[] {
	const items: ChatItem[] = [];
	const tools = new Map<string, Extract<ChatItem, { kind: "tool" }>>();
	const attachments = new Map<string, ChatAttachment[]>();
	const text = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
		? content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("") : "";
	for (const entry of manager.getBranch()) {
		if (entry.type === "custom" && entry.customType === MANUAL_COMPACTION_NOTICE) {
			items.push({ kind: "notice", text: "Context compacted. The full conversation is still available in History.", entryId: entry.id, timestamp: entry.timestamp });
		}
		if (entry.type === "custom" && entry.customType === CHAT_MATERIAL_RECEIPT) {
			const saved = entry.data as { command?: unknown; message?: unknown } | undefined;
			if (typeof saved?.command === "string" && /^\/material\s/i.test(saved.command) && typeof saved.message === "string") {
				items.push({ kind: "user", text: saved.command, entryId: entry.id, timestamp: entry.timestamp },
					{ kind: "notice", text: saved.message, entryId: entry.id + ":material", timestamp: entry.timestamp });
			}
		}
		if (entry.type === "custom" && entry.customType === CHAT_REPORT_RECEIPT) {
			const report = entry.data as { command?: unknown; message?: unknown; reportId?: unknown } | undefined;
			if (typeof report?.command === "string" && typeof report.message === "string") {
				items.push({ kind: "user", text: report.command, entryId: entry.id, timestamp: entry.timestamp },
					{ kind: "notice", text: report.message, ...(typeof report.reportId === "string" ? { reportId: report.reportId } : {}), entryId: entry.id + ":report", timestamp: entry.timestamp });
			}
		}
		if (entry.type === "custom" && entry.customType === CLOUD_MESH_ACCEPTANCE_NOTICE) {
			const item = cloudMeshNoticeItem(entry);
			if (item) items.push(item);
		}
		if (entry.type === "custom" && entry.customType === WORKFLOW_FAILURE_NOTICE) {
			const saved = entry.data as { text?: unknown } | undefined;
			if (typeof saved?.text === "string") items.push({ kind: "notice", noticeType: "workflowFailure", text: saved.text, entryId: entry.id, timestamp: entry.timestamp });
		}
		if (entry.type === "custom" && entry.customType === SOLVER_RESULT_NOTICE) {
			const item = solverResultItem(entry);
			if (item) {
				const previous = items.findIndex(saved => saved.kind === "solverResult" && sameSolverResult(saved, item));
				if (previous >= 0) items[previous] = item; else items.push(item);
			}
		}
		if (entry.type === "custom" && entry.customType === ATTACHMENT_MESSAGE_TYPE) {
			const saved = savedAttachments(entry.data);
			if (saved) attachments.set(saved.hash, saved.files);
		}
		if (entry.type === "custom_message" && entry.customType === NATIVE_MESH_RECEIPT) {
			const body = meshReceiptNotice(entry.details);
			if (body) items.push({ kind: "notice", text: body, entryId: entry.id, timestamp: entry.timestamp });
		}
		if (entry.type === "custom_message" && [TOPOLOGY_STUDY_NOTICE, TOPOLOGY_VALIDATION_NOTICE, CAD_PREPROCESSING_NOTICE].includes(entry.customType)) {
			const notice = entry.details as { text?: unknown } | undefined;
			if (typeof notice?.text === "string") items.push({ kind: "notice", text: notice.text, entryId: entry.id, timestamp: entry.timestamp });
		}
		if (entry.type !== "message") continue;
		const message = entry.message as { role: string; content?: unknown; details?: unknown; toolCallId?: string; isError?: boolean; stopReason?: string; errorMessage?: string };
		const metadata = { entryId: entry.id, timestamp: entry.timestamp };
		if (message.role === "user") {
			const raw = text(message.content), files = attachments.get(promptHash(raw));
			items.push({ ...metadata, kind: "user", text: stripAppNote(raw), ...(files?.length ? { attachments: files } : {}) });
		}
		else if (message.role === "assistant") {
			const body = text(message.content);
			if (body) items.push({ ...metadata, kind: "assistant", text: body });
			for (const call of Array.isArray(message.content) ? message.content : []) {
				if (call.type !== "toolCall") continue;
				const item: Extract<ChatItem, { kind: "tool" }> = { ...metadata, entryId: `${entry.id}:${call.id}`, kind: "tool", id: call.id, name: call.name, state: "done" };
				tools.set(call.id, item);
				items.push(item);
			}
			if (message.stopReason === "error") items.push({ ...metadata, entryId: entry.id + ":error", kind: "error", text: `The AI provider returned an error: ${message.errorMessage ?? "unknown error"}` });
		} else if (message.role === "toolResult") {
			const item = tools.get(message.toolCallId ?? "");
			if (item) {
				item.meshOutcome = meshOutcomeFrom(item.name, message.details);
				item.state = message.isError || item.meshOutcome === "quality-failed" || item.meshOutcome === "mesh-failed" || item.meshOutcome === "blocked" ? "failed" : "done";
				item.summary = text(message.content).slice(0, 6000);
			}
		}
	}
	return items;
}

export function stripAppNote(text: string): string {
	return text.replace(/^\[App note: [\s\S]*?\]\n\n/, "");
}
