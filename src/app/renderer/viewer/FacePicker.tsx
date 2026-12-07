/**
 * Face picking in the geometry preview: while picking, a click on the model toggles the B-rep face
 * under the cursor (orange); the picked faces can be named and sent to the assistant, which saves
 * them as a face group (save_face_group with picks) so that a boundary can use them.
 */
import { useState } from "react";
import type { GeometryPart } from "../../../engine/surfaces.ts";
import { useViewerWindow } from "./useViewerWindow.ts";
import { ViewerWindowHeader } from "./ViewerWindowHeader.tsx";
import { facePickMessage, faceKey, type PickedFace } from "./facePicks.ts";

export { faceKey, type PickedFace } from "./facePicks.ts";

export function FacePicker({ file, picked, onClear, onRemove, onSend }: { file: string; picked: PickedFace[]; parts: GeometryPart[]; onClear: () => void; onRemove: (f: PickedFace) => void; onSend: (text: string) => Promise<void> }) {
	const floating = useViewerWindow({ id: "faces", initialMode: "expanded", expandedWidth: 300, minimizedWidth: 220, dockEdge: "right", sideEdge: "left" });
	const [name, setName] = useState("");
	const [note, setNote] = useState("");
	const [status, setStatus] = useState<string>();
	const valid = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name);
	const send = async () => {
		setStatus("Sending…");
		try {
			await onSend(facePickMessage(file, name, picked, note));
			setStatus("Sent to the assistant.");
			onClear();
			setName("");
			setNote("");
		} catch (e) {
			setStatus((e as Error).message);
		}
	};
	return <section ref={floating.panel} className={"viewer-window face-picker-window" + (floating.dragging ? " is-dragging" : "")} aria-label="Picked faces" data-mode={floating.mode} data-placement={floating.placement} data-dragging={floating.dragging} style={floating.style}>
		<ViewerWindowHeader floating={floating} title={`Picked faces (${picked.length})`} moveLabel="Move picked faces" minimizeLabel="Minimize picked faces" expandLabel="Expand picked faces" />
		{floating.mode === "expanded" && <div className="face-picker-body">
			<p className="hint">Click a face to pick it, click again to drop it. Drag to rotate, or enable Pan to move the view.</p>
			{picked.length ? <ul>{picked.map((f) => <li key={faceKey(f)}><span>{f.part} · face {f.faceIndex}</span><button className="link" aria-label={`Drop face ${f.faceIndex} of ${f.part}`} onClick={() => onRemove(f)}>×</button></li>)}</ul> : <p className="hint">No faces picked yet.</p>}
			<label>Name <input value={name} placeholder="heaterSlope" onChange={(e) => setName(e.target.value)} aria-invalid={!!name && !valid} /></label>
			<label>What is it? <input value={note} placeholder="the sloped top of the heater block" onChange={(e) => setNote(e.target.value)} /></label>
			<div className="face-picker-actions">
				<button disabled={!picked.length} onClick={onClear}>Clear</button>
				<button className="primary" disabled={!picked.length || !valid} title={valid ? undefined : "A name: a letter, then letters, digits or _"} onClick={() => void send()}>Send to assistant</button>
			</div>
			{status && <p className="hint" role="status">{status}</p>}
		</div>}
	</section>;
}
