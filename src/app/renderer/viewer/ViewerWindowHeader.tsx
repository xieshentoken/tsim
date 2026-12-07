import { useId, type ReactNode } from "react";
import type { useViewerWindow } from "./useViewerWindow.ts";
import "../styles/viewer-windows.css";

/** Shared move/minimize/expand controls for viewport presentation windows. */
export function ViewerWindowHeader({ floating, title, moveLabel, minimizeLabel, expandLabel }: {
	floating: ReturnType<typeof useViewerWindow>; title: ReactNode;
	moveLabel: string; minimizeLabel: string; expandLabel: string;
}) {
	const help = useId();
	const minimized = floating.mode === "minimized";
	return <header className="viewer-window-heading">
		<button ref={floating.handle} className="viewer-window-drag-handle" aria-label={moveLabel} aria-describedby={help} title="Drag to move. Arrow keys adjust; Home docks the window." onPointerDown={floating.onPointerDown} onPointerMove={floating.onPointerMove} onPointerUp={floating.onPointerUp} onPointerCancel={floating.onPointerCancel} onLostPointerCapture={floating.onLostPointerCapture} onKeyDown={floating.onKeyDown}>
			<span aria-hidden="true">⠿</span><strong>{title}</strong>
		</button>
		<button className="viewer-window-toggle" aria-label={minimized ? expandLabel : minimizeLabel} aria-expanded={!minimized} title={minimized ? "Expand at the side" : "Minimize"} onClick={minimized ? floating.expand : floating.minimize}>{minimized ? "↗" : "−"}</button>
		<span id={help} className="sr-only">Drag to move. Arrow keys move the window. Home returns it to its dock. Escape cancels a drag.</span>
	</header>;
}
