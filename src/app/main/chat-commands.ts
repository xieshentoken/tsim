import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ChatCommand } from "../shared/chat-commands.ts";

export const MANUAL_COMPACTION_NOTICE = "thermal.manual-compaction";

export async function runChatCommand(session: AgentSession, command: ChatCommand, onRecapStarted: () => void): Promise<void> {
	if (command === "/compact") {
		const result = await session.compact();
		session.sessionManager.appendCustomEntry(MANUAL_COMPACTION_NOTICE, {
			tokensBefore: result.tokensBefore,
			estimatedTokensAfter: result.estimatedTokensAfter,
		});
		return;
	}

	if (!session.sessionManager.getBranch().some(entry => entry.type === "message" && entry.message.role === "user")) {
		throw new Error("Start a conversation before asking for a recap.");
	}
	const activeTools = session.getActiveToolNames();
	session.setActiveToolsByName([]);
	try {
		await session.prompt(
			"[App note: Summarize this conversation in the user's language. Cover the goal, decisions, completed work, verified results, open questions, and next steps. Use only information from the conversation and distinguish proposals from completed work.]\n\n/recap",
			{ expandPromptTemplates: false, preflightResult: disposition => {
				if (disposition === "started") onRecapStarted();
			} },
		);
	} finally {
		session.setActiveToolsByName(activeTools);
	}
}
