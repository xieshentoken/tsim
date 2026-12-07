import { join } from "node:path";
import { z } from "zod";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import type { ChatItem } from "../../shared/api.ts";
import { readNativeJson, writeWorkflowRecord } from "../simulation-workflow/execution-store.ts";

type InspectionNotice = Extract<ChatItem, { kind: "notice" }> & { entryId: string; timestamp: string };
const noticesSchema = z.array(z.object({
	kind: z.literal("notice"), noticeType: z.literal("workflowFailure"),
	text: z.string(), entryId: z.string(), timestamp: z.string(),
}));

const folder = (taskId: string) => `.thermal/simulation-workflow/${taskId}`;
const noticeFile = (projectDir: string, taskId: string) => join(projectDir, folder(taskId), "step-inspection-notices.json");

export function readStepInspectionNotices(projectDir: string, taskId: string): InspectionNotice[] {
	try { return noticesSchema.parse(readNativeJson(noticeFile(projectDir, taskId)).value); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return []; }
}

export function saveStepInspectionNotice(projectDir: string, taskId: string, notice: z.infer<typeof noticesSchema>[number]) {
	projectGeometryDirectory(projectDir, folder(taskId));
	const notices = readStepInspectionNotices(projectDir, taskId);
	if (notices.some(item => item.entryId === notice.entryId)) return;
	writeWorkflowRecord(noticeFile(projectDir, taskId), [...notices, notice]);
}
