import { isChatGPTConnectionAction, type ChatGPTConnectionAction } from "./chatgpt-connection-actions.ts";

export const CHAT_COMMANDS = [
	{ name: "/compact", description: "Compact the model context" },
	{ name: "/recap", description: "Summarize this conversation" },
] as const;

export type ChatCommand = typeof CHAT_COMMANDS[number]["name"];

export const MATERIAL_COMMAND = { name: "/material", description: "Enter source-bound material properties locally (JSON, no AI required)" } as const;
export const materialCommand = (text: string) => /^\/material(?:\s|$)/i.test(text.trim());

export const REPORT_COMMAND = { name: "/report", description: "Generate a report from a completed, verified Case" } as const;
export const REPORTSIM_COMMAND = { name: "/reportsim", description: "Export simulation conditions and results from a verified Case" } as const;
export const REPORTSIM_HELP = "Use /reportsim or /reportsim <runId> to export a complete, verified Case.";
export const REPORT_COMMAND_HELP = "Use /report [runId] or /report --study <id>. Add --zh for a report in Chinese.";

const validRunId = /^[A-Za-z0-9_-]{1,128}@[0-9]{1,16}$/;
export function reportCommand(text: string): { simulation?: true; runId?: string; studyId?: string; language: "en" | "zh" } | "invalid" | undefined {
	const command = text.trim();
	if (/^\/reportsim(?:\s|$)/i.test(command)) {
		const args = command.split(/\s+/).slice(1);
		if (!args.length) return { simulation: true, language: "zh" };
		if (args.length === 1 && validRunId.test(args[0])) return { simulation: true, runId: args[0], language: "zh" };
		return "invalid";
	}
	if (!/^\/report(?:\s|$)/i.test(command)) return;
	const args = command.split(/\s+/).slice(1);
	const language = args.at(-1) === "--zh" ? "zh" : "en";
	if (language === "zh") args.pop();
	if (!args.length) return { language };
	if (args.length === 1 && validRunId.test(args[0])) return { runId: args[0], language };
	if (args.length === 2 && args[0] === "--study" && /^[A-Za-z0-9_-]{1,128}$/.test(args[1]))
		return { studyId: args[1], language };
	return "invalid";
}

export const CHATGPT_COMMANDS = [
	{ name: "/chatgpt", description: "Check the ChatGPT connection" },
	{ name: "/chatgpt connect", description: "Start the configured connection" },
	{ name: "/chatgpt reconnect", description: "Start a new connection session" },
	{ name: "/chatgpt disconnect", description: "Close the local connection" },
	{ name: "/chatgpt switch-account", description: "Prepare to use another ChatGPT account" },
] as const;

export const CHATGPT_COMMAND_HELP = "Use /chatgpt, /chatgpt status, /chatgpt connect, /chatgpt reconnect, /chatgpt disconnect, or /chatgpt switch-account. Enter connection settings and keys only in ChatGPT collaboration.";

export function chatCommand(text: string): ChatCommand | undefined {
	return CHAT_COMMANDS.find(command => command.name === text.trim())?.name;
}

/** Reserve the namespace even when the action is invalid, so its arguments never reach a model. */
export function chatGPTCommand(text: string): ChatGPTConnectionAction | "invalid" | undefined {
	const match = /^\/chatgpt(?:\s|$)/i.exec(text.trim());
	if (!match) return;
	const action = text.trim().slice(match[0].length).trim().toLowerCase();
	return !action ? "status" : isChatGPTConnectionAction(action) ? action : "invalid";
}
