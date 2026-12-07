import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { useChatHistory } from "./useChatHistory.ts";
import { HistoryPreview } from "./HistoryPreview.tsx";
import { previewText } from "./historyPreview.ts";

type Navigation = ReturnType<typeof useChatHistory>;

/** Compact conversation minimap with pointer-proximity ticks and a movable turn preview. */
export function HistoryRail({ navigation, sessionKey, suspended }: { navigation: Navigation; sessionKey: string; suspended: boolean }) {
	const { turns, active, jump, log } = navigation;
	const rail = useRef<HTMLElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [previewIndex, setPreviewIndex] = useState(0);
	const [open, setOpen] = useState(false);
	const [pointer, setPointer] = useState<number>();
	const [bounds, setBounds] = useState({ x: 0, y: 0, width: 380, top: 0, bottom: 700 });
	const [error, setError] = useState("");
	const id = useId();
	const storageKey = `thermal.chat.bookmarks.v1.${sessionKey}`;
	const [bookmarks, setBookmarks] = useState<string[]>(() => {
		try { const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]"); return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []; } catch { return []; }
	});
	const current = Math.max(0, turns.findLastIndex(turn => turn.index <= active));
	const height = Math.min(turns.length * 10, 300, Math.max(40, bounds.bottom - bounds.top - 32));
	const ticks = useMemo(() => Array.from({ length: Math.min(turns.length, 60) }, (_, i) => Math.round(i * (turns.length - 1) / Math.max(1, Math.min(turns.length, 60) - 1))), [turns.length]);
	const close = useCallback(() => { clearTimeout(timer.current); setOpen(false); setPointer(undefined); }, []);
	const keepOpen = () => clearTimeout(timer.current);
	const leave = () => {
		clearTimeout(timer.current); setPointer(undefined);
		timer.current = setTimeout(() => {
			if (!document.getElementById(id)?.querySelector(":focus-visible")) close();
		}, 140);
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	useEffect(() => { if (suspended) close(); }, [suspended, close]);
	useLayoutEffect(() => {
		const element = log.current;
		if (!element) return;
		const measure = () => {
			const rect = element.getBoundingClientRect();
			const parent = element.closest(".chat")!.getBoundingClientRect();
			if (rail.current) rail.current.style.top = `${rect.top - parent.top + rect.height / 2}px`;
			setBounds({ x: rect.left + 12, y: rect.top + rect.height / 2, width: rect.width - 12, top: rect.top, bottom: rect.bottom });
		};
		measure();
		const observer = new ResizeObserver(measure); observer.observe(element);
		window.addEventListener("resize", measure);
		return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
	}, [log, close, turns.length]);
	const show = (index: number) => {
		keepOpen(); if (suspended) return;
		setPreviewIndex(Math.max(0, Math.min(turns.length - 1, index))); setOpen(true);
	};
	const select = (index: number) => { jump(turns[index].index); close(); };
	const keys = (event: KeyboardEvent) => {
		if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			show(event.key === "Home" ? 0 : event.key === "End" ? turns.length - 1 : (open ? previewIndex : current) + (event.key === "ArrowUp" ? -1 : 1));
		} else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); rail.current?.focus({ preventScroll: true }); close(); }
		else if ((event.key === "Enter" || event.key === " ") && event.target === rail.current) { event.preventDefault(); select(open ? previewIndex : current); }
		else if (event.key === "Tab" && event.target === rail.current && open && !event.shiftKey) { event.preventDefault(); document.getElementById(id)?.querySelector<HTMLButtonElement>("button")?.focus(); }
	};
	const turn = turns[previewIndex];
	const bookmark = () => {
		if (!turn) return;
		const next = bookmarks.includes(turn.id) ? bookmarks.filter(value => value !== turn.id) : [...bookmarks, turn.id];
		try { localStorage.setItem(storageKey, JSON.stringify(next)); setBookmarks(next); setError(""); }
		catch { setError("This bookmark could not be saved on this device."); }
	};
	const anchor = useMemo(() => ({ ...bounds, y: bounds.y - height / 2 + (previewIndex + .5) / Math.max(1, turns.length) * height }), [bounds, height, previewIndex, turns.length]);
	if (turns.length < 2) return null;
	return <>
		<nav ref={rail} className="history-rail" aria-label="Conversation timeline" tabIndex={0} aria-controls={id} style={{ height }} data-expanded={open || undefined}
			onPointerMove={event => {
				const y = Math.max(0, Math.min(height - .01, event.clientY - event.currentTarget.getBoundingClientRect().top));
				setPointer(y); show(Math.floor(y / height * turns.length));
			}} onPointerLeave={leave} onFocus={event => { if (event.target === rail.current && event.currentTarget.matches(":focus-visible")) show(current); }}
			onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && !document.getElementById(id)?.contains(event.relatedTarget)) leave(); }}
			onKeyDown={keys} onClick={event => { if (event.target === rail.current) select(open ? previewIndex : current); }}>
			{ticks.map((index, i) => {
				const center = (index + .5) / turns.length * height;
				const distance = pointer === undefined ? Infinity : Math.abs(pointer - center) / Math.max(5, height / ticks.length);
				const influence = Math.exp(-Math.pow(distance / 1.7, 2));
				const selected = current >= index && current < (ticks[i + 1] ?? Infinity);
				return <button key={turns[index].id} tabIndex={-1} aria-label={`Jump to question: ${previewText(turns[index].text).slice(0, 160)}`}
					aria-current={selected ? "location" : undefined} data-bookmarked={bookmarks.includes(turns[index].id) || undefined}
					style={{ top: center, "--tick-width": `${6 + 20 * influence}px`, "--tick-opacity": .3 + .6 * influence } as CSSProperties}
					onClick={() => select(open ? previewIndex : index)}><span /></button>;
			})}
		</nav>
		<HistoryPreview id={id} turn={turn} open={open && !suspended} anchor={anchor} bookmarked={!!turn && bookmarks.includes(turn.id)} error={error}
			onJump={() => select(previewIndex)} onBookmark={bookmark} onEnter={keepOpen} onLeave={leave} onKeyDown={keys} onClose={close} />
	</>;
}
