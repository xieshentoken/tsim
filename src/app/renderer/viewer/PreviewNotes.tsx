import { useViewerWindow } from "./useViewerWindow.ts";
import { ViewerWindowHeader } from "./ViewerWindowHeader.tsx";

export function PreviewNotes({ notes }: { notes: string[] }) {
	const floating = useViewerWindow({ id: "notes", initialMode: "minimized", expandedWidth: 320, minimizedWidth: 220, dockEdge: "right", sideEdge: "left" });
	return <section ref={floating.panel} className={"viewer-window preview-notes-window" + (floating.dragging ? " is-dragging" : "")} aria-label="Preview notes" data-mode={floating.mode} data-placement={floating.placement} data-dragging={floating.dragging} style={floating.style}>
		<ViewerWindowHeader floating={floating} title={`Preview notes (${notes.length})`} moveLabel="Move preview notes" minimizeLabel="Minimize preview notes" expandLabel="Expand preview notes" />
		{floating.mode === "expanded" && <div className="preview-notes-body"><ul>{notes.map((note, i) => <li key={i}>{note}</li>)}</ul><p>Display triangulation is approximate. The simulation mesh is generated separately.</p></div>}
	</section>;
}
