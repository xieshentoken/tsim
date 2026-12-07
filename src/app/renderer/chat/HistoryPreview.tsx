import { useLayoutEffect, useRef, type KeyboardEventHandler, type PointerEventHandler } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../ui/Icon.tsx";
import { previewText, type HistoryTurn } from "./historyPreview.ts";

/** A top-layer preview avoids clipping against the assistant's resizable boundary. */
export function HistoryPreview({ id, turn, open, anchor, bookmarked, error, onJump, onBookmark, onEnter, onLeave, onKeyDown, onClose }: {
	id: string; turn?: HistoryTurn; open: boolean; anchor: { x: number; y: number; width: number; top: number; bottom: number };
	bookmarked: boolean; error: string; onJump: () => void; onBookmark: () => void;
	onEnter: PointerEventHandler; onLeave: PointerEventHandler; onKeyDown: KeyboardEventHandler; onClose: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const card = ref.current;
		if (!card) return;
		if (!open || !turn) { card.hidePopover(); return; }
		card.style.width = `${Math.min(320, Math.max(180, anchor.width - 52), window.innerWidth - 24)}px`;
		card.showPopover();
		const rect = card.getBoundingClientRect();
		card.style.left = `${Math.max(8, Math.min(anchor.x + 40, window.innerWidth - rect.width - 8))}px`;
		card.style.top = `${Math.max(anchor.top + 8, Math.min(anchor.y - rect.height / 2, anchor.bottom - rect.height - 8))}px`;
	}, [open, turn, anchor, error]);
	return createPortal(<div ref={ref} id={id} popover="manual" role="dialog" aria-label="History preview" className="history-preview"
		onPointerEnter={onEnter} onPointerLeave={onLeave} onKeyDown={onKeyDown}
		onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(); }}>
		<button className="history-preview-jump" onClick={onJump} aria-label={`Jump to question: ${previewText(turn?.text ?? "").slice(0, 160)}`}>
			<strong>{previewText(turn?.text ?? "") || "Attached message"}</strong>
			<span className="history-preview-answer">{turn?.preview || "No assistant reply yet."}</span>
		</button>
		<button className="history-bookmark" aria-label={bookmarked ? "Remove bookmark" : "Bookmark question"} aria-pressed={bookmarked} title={bookmarked ? "Remove bookmark" : "Bookmark question"} onClick={onBookmark}><Icon name="bookmark" size={14} /></button>
		{error && <p className="history-preview-error" role="alert">{error}</p>}
	</div>, document.body);
}
