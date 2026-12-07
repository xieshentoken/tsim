import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatItem } from "../../shared/api.ts";
import { historyTurns } from "./historyPreview.ts";

const PAGE = 100;
export const messageKey = (item: ChatItem, index: number) => item.entryId ?? `live-${index}`;

/** Render a bounded window; jumping to the start never mounts the whole transcript. */
export function useChatHistory(items: ChatItem[], sessionKey: string) {
	const log = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const initialized = useRef(false);
	const [range, setRange] = useState({ start: 0, end: PAGE });
	const [active, setActive] = useState(0);
	const [hasNew, setHasNew] = useState(false);
	const pending = useRef<{ index: number; offset?: number } | undefined>(undefined);
	const storageKey = `thermal.chat.position.v1.${sessionKey}`;
	const turns = useMemo(() => historyTurns(items), [items]);
	const jump = (index: number, offset = 0) => {
		const target = Math.max(0, Math.min(index, items.length - 1));
		follow.current = false; setHasNew(false); setActive(target);
		pending.current = { index: target, offset };
		setRange({ start: Math.max(0, target - 12), end: Math.min(items.length, target + PAGE - 12) });
	};
	const latest = () => {
		follow.current = true; setHasNew(false);
		setRange({ start: Math.max(0, items.length - PAGE), end: items.length });
	};
	useLayoutEffect(() => {
		if (!items.length) return;
		if (!initialized.current) {
			initialized.current = true;
			try {
				const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
				if (saved && !saved.latest) {
					const index = items.findIndex((item, i) => messageKey(item,i) === saved.id);
					if (index >= 0) { jump(index, Number(saved.offset) || 0); return; }
				}
			} catch { /* Invalid or unavailable browser storage: use the latest messages. */ }
			latest();
		} else if (follow.current) latest();
		else setHasNew(true);
	}, [items]);
	useLayoutEffect(() => {
		const container = log.current;
		if (!container) return;
		if (pending.current) {
			const {index, offset = 0} = pending.current;
			const node = container.querySelector<HTMLElement>(`[data-chat-index="${index}"]`);
			if (node) {
				container.scrollTop += node.getBoundingClientRect().top - container.getBoundingClientRect().top - offset;
				pending.current = undefined;
			}
		} else if (follow.current) {
			// Apply before paint: delaying one frame lets a layout-generated scroll event
			// mistake the old bottom for a user leaving the latest messages.
			container.scrollTop = container.scrollHeight;
		}
	}, [range, items]);
	const onScroll = () => {
		const container = log.current;
		if (!container || pending.current || follow.current && range.end < items.length) return;
		follow.current = range.end >= items.length && container.scrollHeight - container.scrollTop - container.clientHeight < 48;
		if (follow.current) setHasNew(false);
		const top = container.getBoundingClientRect().top;
		const visible = [...container.querySelectorAll<HTMLElement>("[data-chat-index]")].find(n => n.getBoundingClientRect().bottom > top + 8);
		const index = Number(visible?.dataset.chatIndex ?? 0);
		setActive(index);
		try { localStorage.setItem(storageKey, JSON.stringify({ id:items[index] ? messageKey(items[index],index) : "", offset:visible ? visible.getBoundingClientRect().top - top : 0, latest:follow.current })); } catch { /* Navigation still works without browser storage. */ }
	};
	return { log, follow, range, turns, active, hasNew, jump, latest, onScroll };
}
