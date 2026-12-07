export const CHATGPT_CONNECTION_ACTIONS = ["status", "connect", "reconnect", "disconnect", "switch-account"] as const;
export type ChatGPTConnectionAction = typeof CHATGPT_CONNECTION_ACTIONS[number];

export function isChatGPTConnectionAction(value: unknown): value is ChatGPTConnectionAction {
	return CHATGPT_CONNECTION_ACTIONS.some(action => action === value);
}

export interface ChatGPTConnectionResult {
	status: "unconfigured" | "disconnected" | "starting" | "awaitingAuthorization" | "connected" | "error";
	message: string;
	openPanel?: boolean;
}

export type ChatGPTConnectionControl = (action: ChatGPTConnectionAction, signal?: AbortSignal) => Promise<ChatGPTConnectionResult>;
