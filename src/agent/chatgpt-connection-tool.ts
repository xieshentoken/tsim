import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CHATGPT_CONNECTION_ACTIONS, isChatGPTConnectionAction, type ChatGPTConnectionControl } from "../app/shared/chatgpt-connection-actions.ts";

export function chatGPTConnectionTool(control: ChatGPTConnectionControl) {
	return defineTool({
		name: "manage_chatgpt_connection",
		label: "Manage ChatGPT connection",
		description: "When the user asks about the ThermalSim ChatGPT collaboration connection, check its status, connect, reconnect, disconnect, or prepare an account switch. Connection changes may ask the user to confirm in ThermalSim. The user handles browser sign-in/consent and any settings or key entry. This does not share a task, operate the browser, or change the selected AI provider.",
		parameters: Type.Object({ action: Type.Union(CHATGPT_CONNECTION_ACTIONS.map(action => Type.Literal(action))) }, { additionalProperties: false }),
		async execute(_id, input, signal) {
			if (!isChatGPTConnectionAction(input.action) || Object.keys(input).length !== 1) throw new Error("Select a supported ChatGPT connection action without arguments.");
			signal?.throwIfAborted();
			const result = await control(input.action, signal);
			return { details: { status: result.status }, content: [{ type: "text" as const, text: result.message }] };
		},
	});
}
