import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ComputerUseClient, type ComputerUseOptions } from "./client.ts";
import { COMPUTER_USE_TOOL_NAMES, isComputerUseTool, isRecord } from "./protocol.ts";

export type { ComputerUseOptions } from "./client.ts";
export { COMPUTER_USE_TOOL_NAMES } from "./protocol.ts";

export async function createComputerUseTools(options: ComputerUseOptions): Promise<{ tools: ToolDefinition[]; dispose(): Promise<void> }> {
	const client = new ComputerUseClient(options);
	try {
		const descriptions = await client.describe();
		if (!Array.isArray(descriptions) || descriptions.length !== COMPUTER_USE_TOOL_NAMES.length || new Set(descriptions.map(tool => tool.name)).size !== COMPUTER_USE_TOOL_NAMES.length) throw new Error("The computer-use package returned an unexpected tool set.");
		const tools: ToolDefinition[] = descriptions.map(description => {
			if (!isComputerUseTool(description.name) || typeof description.label !== "string" || typeof description.description !== "string" || !isRecord(description.parameters)) throw new Error("The computer-use package returned an invalid tool definition.");
			return {
				...description,
				executionMode: "sequential",
				async execute(_id, args, signal) {
					const result = await client.execute(description.name, args, signal);
					if (description.name === "act_ui" && isRecord(result.details) && isRecord(result.details.execution) && result.details.execution.outcome === "didnt") {
						const successor = isRecord(result.details.capture) ? result.details.capture.stateId : result.details.stateId;
						const source = isRecord(args) ? args.stateId : undefined;
						throw new Error(`Desktop action was not applied (tool: act_ui, state: ${successor ?? source ?? "unknown"}). Observe the target again before choosing another action.`);
					}
					return result;
				},
			};
		});
		return { tools, dispose: () => client.dispose() };
	} catch (error) {
		await client.dispose();
		throw error;
	}
}
