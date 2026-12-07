import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

interface SplitPaneProps {
	id: string;
	layoutKey?: string;
	label: string;
	axis: "horizontal" | "vertical";
	first: ReactNode;
	second: ReactNode;
	initialRatio: number;
	minFirst: number;
	minSecond: number;
	collapsed?: "first" | "second";
	firstOverlay?: boolean;
	className?: string;
}

const HANDLE = 8;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** A remembered presentation preference; simulation/project data never enters this storage. */
function savedRatio(key: string, fallback: number): number {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
		return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback;
	} catch {
		return fallback;
	}
}

function remember(key: string, value: number) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// A full/unavailable profile must not prevent resizing for the current session.
	}
}

/** Pointer capture keeps a drag working when the pointer crosses the WebGL viewport. */
export function SplitPane({ id, layoutKey = id, label, axis, first, second, initialRatio, minFirst, minSecond, collapsed, firstOverlay = false, className = "" }: SplitPaneProps) {
	const key = "thermal.layout.v1." + layoutKey;
	const [ratios, setRatios] = useState<Record<string, number>>({});
	const ratio = ratios[key] ?? savedRatio(key, initialRatio);
	const [length, setLength] = useState(0);
	const [dragging, setDragging] = useState(false);
	const container = useRef<HTMLDivElement>(null);
	const handle = useRef<HTMLDivElement>(null);
	const ratioRef = useRef(ratio);
	const drag = useRef<{ pointer: number; start: number; size: number; value: number; cursor: string; selection: string } | undefined>(undefined);
	const available = Math.max(1, length - HANDLE);
	// At large text scales both panes remain reachable instead of overflowing the window.
	const scale = Math.min(1, available / Math.max(1, minFirst + minSecond));
	const low = minFirst * scale / available;
	const high = 1 - minSecond * scale / available;
	const value = clamp(ratio, low, high);

	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const measure = () => setLength(axis === "horizontal" ? element.clientWidth : element.clientHeight);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [axis]);

	const change = (next: number, persist = false) => {
		const bounded = clamp(next, low, high);
		ratioRef.current = bounded;
		setRatios(previous => ({ ...previous, [key]: bounded }));
		if (persist) remember(key, bounded);
	};
	const finish = (cancel = false) => {
		const current = drag.current;
		if (!current) return;
		drag.current = undefined;
		document.body.style.cursor = current.cursor;
		document.body.style.userSelect = current.selection;
		if (handle.current?.hasPointerCapture(current.pointer)) handle.current.releasePointerCapture(current.pointer);
		setDragging(false);
		change(cancel ? current.value : ratioRef.current, !cancel);
	};

	useEffect(() => () => {
		const current = drag.current;
		if (current) {
			document.body.style.cursor = current.cursor;
			document.body.style.userSelect = current.selection;
		}
	}, []);

	const firstSize = collapsed === "first" ? "0px" : collapsed === "second" ? "1fr" : "minmax(0," + value + "fr)";
	const secondSize = collapsed === "second" ? "0px" : collapsed === "first" ? "1fr" : "minmax(0," + (1 - value) + "fr)";
	const tracks = firstSize + (collapsed ? " 0px " : " " + HANDLE + "px ") + secondSize;
	const style: CSSProperties = axis === "horizontal" ? { gridTemplateColumns: tracks } : { gridTemplateRows: tracks };
	const reset = () => change(initialRatio, true);

	return (
		<div ref={container} className={"split-pane split-" + axis + " " + className + (dragging ? " is-resizing" : "")} style={style} data-split={id}>
			<div id={id + "-first"} className={"split-content split-first" + (firstOverlay ? " first-overlay" : "")} hidden={collapsed === "first" && !firstOverlay}>{first}</div>
			<div
				ref={handle}
				className="split-handle"
				role="separator"
				tabIndex={collapsed ? -1 : 0}
				aria-hidden={collapsed ? true : undefined}
				aria-label={label}
				aria-orientation={axis === "horizontal" ? "vertical" : "horizontal"}
				aria-controls={id + "-first " + id + "-second"}
				aria-valuemin={Math.round(low * 100)}
				aria-valuemax={Math.round(high * 100)}
				aria-valuenow={Math.round(value * 100)}
				aria-valuetext={Math.round(value * 100) + "%; drag or use arrow keys"}
				title="Drag to resize. Arrow keys adjust; double-click or Enter resets."
				onPointerDown={(event) => {
					if (event.button !== 0 || collapsed) return;
					event.preventDefault();
					event.currentTarget.focus();
					event.currentTarget.setPointerCapture(event.pointerId);
					drag.current = {
						pointer: event.pointerId,
						start: axis === "horizontal" ? event.clientX : event.clientY,
						size: available,
						value,
						cursor: document.body.style.cursor,
						selection: document.body.style.userSelect,
					};
					ratioRef.current = value;
					document.body.style.cursor = axis === "horizontal" ? "col-resize" : "row-resize";
					document.body.style.userSelect = "none";
					setDragging(true);
				}}
				onPointerMove={(event) => {
					const current = drag.current;
					if (!current || current.pointer !== event.pointerId) return;
					const position = axis === "horizontal" ? event.clientX : event.clientY;
					change(current.value + (position - current.start) / current.size);
				}}
				onPointerUp={() => finish()}
				onPointerCancel={() => finish(true)}
				onLostPointerCapture={() => finish(true)}
				onDoubleClick={reset}
				onKeyDown={(event) => {
					if (event.key === "Escape" && drag.current) {
						event.preventDefault();
						event.stopPropagation();
						finish(true);
						return;
					}
					const previous = axis === "horizontal" ? "ArrowLeft" : "ArrowUp";
					const next = axis === "horizontal" ? "ArrowRight" : "ArrowDown";
					if (![previous, next, "Home", "End", "Enter"].includes(event.key)) return;
					event.preventDefault();
					event.stopPropagation();
					if (event.key === "Enter") reset();
					else if (event.key === "Home") change(low, true);
					else if (event.key === "End") change(high, true);
					else change(value + (event.key === previous ? -1 : 1) * (event.shiftKey ? 50 : 10) / available, true);
				}}
			><span /></div>
			<div id={id + "-second"} className="split-content split-second" hidden={collapsed === "second"}>{second}</div>
		</div>
	);
}
