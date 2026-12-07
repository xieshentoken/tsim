import type { ChatItem } from "../../shared/api.ts";

export interface HistoryTurn {
	index: number;
	id: string;
	text: string;
	timestamp?: string;
	preview: string;
}

/** Readable plain text for small previews; full Markdown stays in the conversation. */
export function previewText(text: string) {
	return text.slice(0, 4000)
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, "")
		.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().slice(0, 600);
}

/** Pair each question with its first assistant response, ignoring tool/status entries. */
export function historyTurns(items: ChatItem[]): HistoryTurn[] {
	const turns: HistoryTurn[] = [];
	for (const [index, item] of items.entries()) {
		if (item.kind === "user") turns.push({ index, id: item.entryId ?? `live-${index}`, text: item.text, timestamp: item.timestamp, preview: "" });
		else if (item.kind === "assistant" && turns.length && !turns.at(-1)!.preview) turns.at(-1)!.preview = previewText(item.text);
	}
	return turns;
}
