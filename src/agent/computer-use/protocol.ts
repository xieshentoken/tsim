import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export const COMPUTER_USE_TOOL_NAMES = [
	"find_roots", "observe_ui", "search_ui", "expand_ui", "inspect_ui", "act_ui",
	"read_text", "wait_for", "launch_browser", "navigate_browser", "evaluate_browser",
] as const;

export type ComputerUseToolName = (typeof COMPUTER_USE_TOOL_NAMES)[number];
export type ComputerUseToolDescription = Pick<ToolDefinition, "name" | "label" | "description" | "parameters" | "promptSnippet" | "promptGuidelines">;
export type ComputerUseResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

export interface ComputerUseWorkerConfig {
	projectDir: string;
	agentDir: string;
	helperPath: string;
	homeRoot: string;
	socketPath: string;
	forbiddenPids?: number[];
}

export type ComputerUseRequest =
	| { type: "describe"; id: string }
	| { type: "execute"; id: string; tool: string; args: unknown }
	| { type: "cancel"; id: string }
	| { type: "selectResult"; id: string; value?: string }
	| { type: "shutdown"; id: string };

export type ComputerUseResponse =
	| { type: "result"; id: string; value: unknown }
	| { type: "error"; id: string; message: string }
	| { type: "select"; id: string; requestId: string; title: string; options: string[] }
	| { type: "helperLaunch" }
	| { type: "notify"; message: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isComputerUseTool(name: string): name is ComputerUseToolName {
	return (COMPUTER_USE_TOOL_NAMES as readonly string[]).includes(name);
}
