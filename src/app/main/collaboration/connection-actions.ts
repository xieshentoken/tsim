import type { CollaborationConnection } from "../../shared/collaboration.ts";
import { isChatGPTConnectionAction, type ChatGPTConnectionAction, type ChatGPTConnectionResult } from "../../shared/chatgpt-connection-actions.ts";
import type { collaborationSession } from "./session.ts";

const setup = "Configure the existing OAuth connection and tunnel in ChatGPT collaboration. For external HTTPS ingress, check that it forwards to this device’s local MCP port.";
const authorize = "Use Open ChatGPT, select the ThermalSim connection, and finish any sign-in or consent prompts yourself. An authorized list_handoffs call verifies the connection.";

function report(connection: CollaborationConnection): ChatGPTConnectionResult {
	const { status, config } = connection;
	switch (status) {
		case "unconfigured": return { status, message: setup, openPanel: true };
		case "disconnected": return { status, message: config?.remote ? "ThermalSim’s ChatGPT connection is disconnected." : setup, openPanel: !config?.remote };
		case "starting": return { status, message: "ThermalSim is starting the ChatGPT connection. Follow the status in ChatGPT collaboration.", openPanel: true };
		case "awaitingAuthorization": return { status, message: config?.remote?.resourceUrl && config.remote.ownerSubject && config.remote.clientId
			? "Awaiting authorization. " + authorize
			: "The tunnel is ready for discovery. Complete OAuth configuration in ChatGPT collaboration.", openPanel: true };
		case "connected": return { status, message: "Connected. ThermalSim received an authorized tool call. This reflects the last accepted call." };
		case "error": return { status, message: "The ChatGPT connection needs attention. Check the details in ChatGPT collaboration before trying again.", openPanel: true };
	}
}

type Approval = (action: Exclude<ChatGPTConnectionAction, "status">, signal?: AbortSignal) => Promise<boolean>;

export function connectionActions(session: ReturnType<typeof collaborationSession>) {
	let pendingApproval = false;
	return async (action: unknown, signal?: AbortSignal, approve?: Approval): Promise<ChatGPTConnectionResult> => {
		if (!isChatGPTConnectionAction(action)) throw new Error("Unknown ChatGPT connection command.");
		signal?.throwIfAborted();
		try {
			const current = session.state();
			if (action === "status") return report(current);
			const active = current.status === "connected" || current.status === "starting" || current.status === "awaitingAuthorization";
			if (action === "connect" || action === "reconnect") {
				if (action === "connect" && active) return report(current);
				const remote = current.config?.remote;
				if (!remote) return { status: current.status, message: setup, openPanel: true };
				if (!remote.externalMcpUrl) return { status: current.status, openPanel: true, message:
					(action === "reconnect" && active ? "Disconnect in ChatGPT collaboration first. " : "") +
					"Enter the OpenAI tunnel runtime key in ChatGPT collaboration to connect. Keep the key out of this conversation." };
			}
			if (pendingApproval) return { status: current.status, message: "A ChatGPT connection action is already waiting for confirmation." };
			if (approve && (action !== "disconnect" || active)) {
				pendingApproval = true;
				try {
					if (!await approve(action, signal)) return { status: session.state().status, message: "The user did not approve the ChatGPT connection change." };
					signal?.throwIfAborted();
					const latest = session.state();
					if (JSON.stringify(latest.config) !== JSON.stringify(current.config) ||
						latest.shared?.requestId !== current.shared?.requestId || latest.shared?.requestRevision !== current.shared?.requestRevision) {
						return { status: latest.status, message: "The ChatGPT settings or active share changed. Check ChatGPT collaboration before trying again.", openPanel: true };
					}
				} finally { pendingApproval = false; }
			}
			if (action === "disconnect") {
				const { status } = await session.disconnect();
				return status === "error" ? report({ status }) : { status, message: "ThermalSim’s ChatGPT connection is disconnected. Your browser stays signed in." };
			}
			if (action === "switch-account") {
				const { status } = await session.switchAccount();
				return status === "error" ? report({ status }) : { status, openPanel: true,
					message: "ThermalSim disconnected and cleared the saved conversation. Use Open ChatGPT to switch accounts in your browser. Review the saved OAuth settings, then connect again and verify with list_handoffs." };
			}
			return report(action === "reconnect" ? await session.reconnect(signal) : session.connect(""));
		} catch {
			signal?.throwIfAborted();
			// Only fixed messages cross into Pi. Connection details belong in the native panel.
			return { status: "error", message: "Could not complete the ChatGPT connection action. Check ChatGPT collaboration before trying again.", openPanel: true };
		}
	};
}
