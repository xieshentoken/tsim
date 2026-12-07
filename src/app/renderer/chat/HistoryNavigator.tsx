import { useState } from "react";
import type { useChatHistory } from "./useChatHistory.ts";
import { Modal } from "../ui/Modal.tsx";
import { HistoryRail } from "./HistoryRail.tsx";
import { Icon } from "../ui/Icon.tsx";

type Navigation = ReturnType<typeof useChatHistory>;
export function HistoryNavigator({ navigation, sessionKey }: { navigation: Navigation; sessionKey: string }) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const {turns,active,jump} = navigation;
	const current = turns.findLastIndex(t => t.index <= active);
	const label = (text:string) => text.replace(/\s+/g," ").slice(0,160);
	return <>
		<div className="history-controls">
			<button className="history-open" aria-label="History" onClick={() => setOpen(true)} disabled={!turns.length} title="Find a question in this task">
				<Icon name="book" size={14} /><span className="history-label">History<span className="history-count">{turns.length || ""}</span></span>
			</button>
			<button aria-label="Previous question" disabled={current <= 0} onClick={() => jump(turns[current-1].index)}>↑</button>
			<button aria-label="Next question" disabled={!turns.length || current >= turns.length-1} onClick={() => jump(turns[current+1].index)}>↓</button>
		</div>
		<HistoryRail navigation={navigation} sessionKey={sessionKey} suspended={open} />
		{open && <Modal label="Conversation history" onClose={() => setOpen(false)}><div className="task-manager">
			<div className="row"><h2>Conversation history</h2><button onClick={() => setOpen(false)} aria-label="Close history">Close</button></div>
			<label>Find a question<input autoFocus value={query} onChange={e => setQuery(e.target.value)} /></label>
			<ol className="history-list">{turns.filter(t => t.text.toLowerCase().includes(query.toLowerCase())).map(turn => <li key={turn.id}><button onClick={() => {jump(turn.index);setOpen(false);}}><span>{label(turn.text)}</span>{turn.timestamp && <small>{new Date(turn.timestamp).toLocaleString()}</small>}</button></li>)}</ol>
			{!turns.some(t => t.text.toLowerCase().includes(query.toLowerCase())) && <p>No matching questions.</p>}
		</div></Modal>}
	</>;
}
