import { REPORT_COMMAND_HELP, REPORTSIM_HELP, reportCommand } from "../shared/chat-commands.ts";
import type { TaskAnalysisWorkflow } from "./simulation-workflow/analysis-workflow.ts";

export const CHAT_REPORT_RECEIPT = "thermal.chat-report";

/** Local chat command, independent of an AI provider or tool call. */
export async function runChatReport(workflow: { analysis: Pick<TaskAnalysisWorkflow, "generateReport"> }, command: string) {
	const request = reportCommand(command);
	if (!request || request === "invalid") throw new Error(/^\/reportsim\b/i.test(command.trim()) ? REPORTSIM_HELP : REPORT_COMMAND_HELP);
	const scope = request.studyId ? { studyId: request.studyId } : request.runId ? { runId: request.runId } : undefined;
	return request.simulation ? workflow.analysis.generateReport(scope, request.language, true) : workflow.analysis.generateReport(scope, request.language);
}
