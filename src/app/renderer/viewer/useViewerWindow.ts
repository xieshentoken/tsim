import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

export type ViewerWindowMode = "expanded" | "minimized";
export type ViewerWindowPlacement = "bottom" | "side" | "free";
interface Point { left: number; top: number }
interface Preference {
	version: 2;
	mode: ViewerWindowMode;
	placement: ViewerWindowPlacement;
	position: Point;
	minimizedPosition?: Point;
}
interface Bounds { width: number; height: number; panelWidth: number; panelHeight: number; top: number }
interface WindowOptions {
	id: "parts" | "notes" | "faces";
	initialMode?: ViewerWindowMode;
	expandedWidth?: number;
	minimizedWidth?: number;
	dockEdge?: "left" | "right";
	dockOffset?: number;
	sideEdge?: "left" | "right";
	sideTopOffset?: number;
}
interface Drag {
	pointer: number; x: number; y: number; start: Point; preference: Preference;
	moved: boolean; cursor: string; selection: string;
}
const MARGIN = 8;
const DOCK_LANE = 88;
const LEGACY_PARTS_KEY = "thermal.viewer.modelParts.position.v1";
const storageKey = (id: WindowOptions["id"]) => `thermal.viewer.${id}.window.v2`;
const validPoint = (p: unknown): p is Point => {
	if (!p || typeof p !== "object") return false;
	const point = p as Point;
	return [point.left, point.top].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1_000_000);
};
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(Math.max(low, high), value));

function initialPreference(options: WindowOptions): Preference {
	try {
		const value = JSON.parse(localStorage.getItem(storageKey(options.id)) ?? "null");
		if (value?.version === 2 && ["expanded", "minimized"].includes(value.mode) && ["bottom", "side", "free"].includes(value.placement) && (value.placement === "free" || value.placement === (value.mode === "minimized" ? "bottom" : "side")) && validPoint(value.position)) {
			const minimizedPosition = validPoint(value.minimizedPosition) ? value.minimizedPosition
				: value.mode === "minimized" && value.placement === "free" ? value.position : undefined;
			return { version: 2, mode: value.mode, placement: value.placement, position: { left: value.position.left, top: value.position.top },
				...(minimizedPosition ? { minimizedPosition: { left: minimizedPosition.left, top: minimizedPosition.top } } : {}) };
		}
		if (options.id === "parts") {
			const point = JSON.parse(localStorage.getItem(LEGACY_PARTS_KEY) ?? "null");
			if (validPoint(point)) return { version: 2, mode: "expanded", placement: "free", position: { left: point.left, top: point.top } };
		}
	} catch { /* Invalid or unavailable preferences cannot prevent opening a model. */ }
	const mode = options.initialMode ?? "expanded";
	return { version: 2, mode, placement: mode === "minimized" ? "bottom" : "side", position: { left: 12, top: 58 } };
}

function bounded(point: Point, bounds: Bounds): Point {
	if (!bounds.width || !bounds.height) return point;
	return { left: clamp(point.left, MARGIN, bounds.width - bounds.panelWidth - MARGIN), top: clamp(point.top, bounds.top, bounds.height - bounds.panelHeight - MARGIN) };
}

/** Anchor review panels below the actual toolbar height, including wrapped rows. */
export function useViewerPanelInset(stage: RefObject<HTMLDivElement | null>) {
	useLayoutEffect(() => {
		const element = stage.current, viewer = element?.parentElement;
		if (!element || !viewer) return;
		const measure = () => viewer.style.setProperty("--viewer-content-top", `${element.offsetTop}px`);
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		observer.observe(viewer);
		measure();
		return () => {
			observer.disconnect();
			viewer.style.removeProperty("--viewer-content-top");
		};
	}, [stage]);
}

/** Floating presentation windows; docking lasts until an explicit move detaches them. */
export function useViewerWindow(options: WindowOptions) {
	const { id, expandedWidth = 360, minimizedWidth = 240, dockEdge = "left", dockOffset = 12, sideEdge = "right", sideTopOffset = 0 } = options;
	const panel = useRef<HTMLElement>(null);
	const handle = useRef<HTMLButtonElement>(null);
	const [preference, setPreference] = useState(() => initialPreference(options));
	const [bounds, setBounds] = useState<Bounds>({ width: 0, height: 0, panelWidth: 0, panelHeight: 0, top: 54 });
	const [dragging, setDragging] = useState(false);
	const drag = useRef<Drag | undefined>(undefined);
	const width = bounds.width
		? Math.min(preference.mode === "minimized" ? minimizedWidth : expandedWidth, Math.max(1, preference.mode === "minimized" ? (bounds.width - 2 * Math.max(MARGIN, dockOffset) - MARGIN) / 2 : bounds.width - 2 * MARGIN))
		: preference.mode === "minimized" ? minimizedWidth : expandedWidth;
	const actualWidth = bounds.panelWidth || width;
	const anchored: Point = preference.placement === "bottom"
		? { left: dockEdge === "right" ? bounds.width - actualWidth - dockOffset : dockOffset, top: bounds.height - bounds.panelHeight - MARGIN }
		: preference.placement === "side"
			? { left: sideEdge === "right" ? bounds.width - actualWidth - 12 : 12, top: bounds.top + sideTopOffset }
			: preference.position;
	const position = bounded(bounds.width ? anchored : preference.position, bounds);
	const latest = useRef({ position, bounds, preference }); latest.current = { position, bounds, preference };

	useLayoutEffect(() => {
		const element = panel.current, viewer = element?.closest(".viewer") ?? element?.parentElement;
		if (!element || !viewer) return;
		const area = element.closest(".parts-window-area") ?? viewer;
		const stage = viewer.querySelector(".viewer-stage");
		const measure = () => {
			const box = area.getBoundingClientRect(), own = element.getBoundingClientRect();
			const stageTop = stage?.getBoundingClientRect().top ?? box.top + 48;
			const top = Math.min(Math.max(MARGIN, stageTop - box.top + 6), Math.max(MARGIN, box.height - 44));
			const next = { width: box.width, height: box.height, panelWidth: own.width, panelHeight: own.height, top };
			setBounds(previous => Object.keys(next).every(key => next[key as keyof Bounds] === previous[key as keyof Bounds]) ? previous : next);
		};
		measure();
		const observer = new ResizeObserver(measure); observer.observe(area); observer.observe(element);
		if (stage) observer.observe(stage);
		return () => observer.disconnect();
	}, [preference.mode, width]);

	useEffect(() => {
		if (dragging) return;
		try { localStorage.setItem(storageKey(id), JSON.stringify(preference)); } catch { /* Continue in memory if profile storage is unavailable. */ }
	}, [id, preference, dragging]);

	const change = (next: Preference, rememberMinimized = false) => {
		// A mode change must wait for its new dimensions before clamping. In
		// particular, expanded height must not push a remembered compact window up.
		const position = next.mode === latest.current.preference.mode ? bounded(next.position, latest.current.bounds) : next.position;
		const value = { ...next, position, ...(rememberMinimized && next.mode === "minimized" ? { minimizedPosition: position } : {}) };
		latest.current.preference = value;
		latest.current.position = value.position;
		setPreference(value);
	};
	const finish = (cancel: boolean) => {
		const current = drag.current; if (!current) return;
		drag.current = undefined;
		document.body.style.cursor = current.cursor; document.body.style.userSelect = current.selection;
		if (handle.current?.hasPointerCapture(current.pointer)) handle.current.releasePointerCapture(current.pointer);
		setDragging(false);
		if (cancel) change(current.preference);
	};
	const finishRef = useRef(finish); finishRef.current = finish;
	useEffect(() => {
		const key = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape" && drag.current) { event.preventDefault(); event.stopPropagation(); finishRef.current(true); } };
		const blur = () => finishRef.current(true);
		document.addEventListener("keydown", key, true); window.addEventListener("blur", blur);
		return () => {
			document.removeEventListener("keydown", key, true); window.removeEventListener("blur", blur);
			const current = drag.current; drag.current = undefined;
			if (current) { document.body.style.cursor = current.cursor; document.body.style.userSelect = current.selection; if (handle.current?.hasPointerCapture(current.pointer)) handle.current.releasePointerCapture(current.pointer); }
		};
	}, []);

	const anchor = (mode: ViewerWindowMode, restoreMinimized = true) => {
		finish(true);
		const previous = latest.current.preference;
		const remembered = mode === "minimized" && restoreMinimized ? previous.minimizedPosition : undefined;
		change({ ...previous, mode, placement: remembered ? "free" : mode === "minimized" ? "bottom" : "side", position: remembered ?? latest.current.position });
	};
	const availableHeight = Math.max(36, bounds.height - bounds.top - MARGIN);
	const maxHeight = preference.mode === "expanded" ? Math.min(availableHeight, Math.max(80, bounds.height - bounds.top - DOCK_LANE)) : availableHeight;
	const style: CSSProperties = { left: position.left, top: position.top, width, ...(bounds.height ? { maxHeight } : {}) };
	return { panel, handle, mode: preference.mode, placement: preference.placement, dragging, style,
		minimize: () => anchor("minimized"), expand: () => anchor("expanded"),
		onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
			if (event.button !== 0 || drag.current) return;
			event.preventDefault(); event.stopPropagation(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId);
			drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: latest.current.position, preference: structuredClone(latest.current.preference), moved: false, cursor: document.body.style.cursor, selection: document.body.style.userSelect };
			document.body.style.cursor = "grabbing"; document.body.style.userSelect = "none"; setDragging(true);
		},
		onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
			const current = drag.current; if (!current || current.pointer !== event.pointerId) return;
			event.preventDefault(); event.stopPropagation();
			const dx = event.clientX - current.x, dy = event.clientY - current.y;
			if (!current.moved && Math.hypot(dx, dy) < 3) return;
			current.moved = true;
			change({ ...latest.current.preference, placement: "free", position: { left: current.start.left + dx, top: current.start.top + dy } }, true);
		},
		onPointerUp: (event: PointerEvent<HTMLButtonElement>) => { if (event.pointerId === drag.current?.pointer) { event.stopPropagation(); finish(false); } },
		onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => { if (event.pointerId === drag.current?.pointer) finish(true); },
		onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => { if (event.pointerId === drag.current?.pointer) finish(true); },
		onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
			if (drag.current || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home"].includes(event.key)) return;
			event.preventDefault(); event.stopPropagation();
			if (event.key === "Home") { anchor(latest.current.preference.mode, false); return; }
			const step = event.shiftKey ? 50 : 10, p = latest.current.position;
			change({ ...latest.current.preference, placement: "free", position: { left: p.left + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0), top: p.top + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0) } }, true);
		},
	};
}
