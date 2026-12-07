import { dialog, type BrowserWindow } from "electron";
import type { ChatGPTConnectionAction } from "../../shared/chatgpt-connection-actions.ts";

const actions = {
	connect: ["Connect", "Start the configured local receiver. You may need to authorize the connection in ChatGPT."],
	reconnect: ["Reconnect", "Restart ThermalSim’s local receiver and stop sharing the current handoff. You can share again after reauthorizing."],
	disconnect: ["Disconnect", "Close this ThermalSim connection and stop sharing the current handoff. Your browser stays signed in."],
	"switch-account": ["Prepare account switch", "Disconnect, stop sharing and clear the saved conversation. You can then switch accounts in your browser."],
} as const;

export async function confirmConnectionAction(window: BrowserWindow | undefined, action: Exclude<ChatGPTConnectionAction, "status">, signal?: AbortSignal) {
	if (!window || window.isDestroyed()) return false;
	signal?.throwIfAborted();
	const [label, detail] = actions[action];
	const { response } = await dialog.showMessageBox(window, {
		title: "ChatGPT collaboration", message: label + " ChatGPT?", detail, buttons: [label, "Cancel"],
		defaultId: 1, cancelId: 1, noLink: true, signal,
	});
	return response === 0 && !signal?.aborted;
}
