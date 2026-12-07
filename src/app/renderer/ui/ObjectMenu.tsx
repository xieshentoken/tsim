import { useRef, useState } from "react";
import { Icon } from "./Icon.tsx";

/** Native popover escapes the clipped WebGL viewport and supports Escape/light dismiss. */
export function ObjectMenu({ regions, hidden, kinds, onToggle }: {
	regions: string[];
	hidden: Set<string>;
	kinds: Record<string, "solid" | "fluid">;
	onToggle: (region: string) => void;
}) {
	const popup = useRef<HTMLDivElement>(null);
	const [position, setPosition] = useState({ left: 0, top: 0, maxHeight: 250 });
	return <>
		<button popoverTarget="viewer-object-menu" className="icon-button" aria-label="Objects" title="Objects" onClick={(event) => {
			const box = event.currentTarget.getBoundingClientRect();
			const below = window.innerHeight - box.bottom - 16;
			const height = Math.max(100, Math.min(250, below));
			setPosition({ left: Math.max(8, Math.min(box.right - 240, window.innerWidth - 248)), top: box.bottom + 6, maxHeight: height });
		}}><Icon name="materials" size={16} /></button>
		<div ref={popup} id="viewer-object-menu" popover="auto" className="object-options" style={position}
			onToggle={() => { if (popup.current?.matches(":popover-open")) popup.current.querySelector<HTMLInputElement>("input")?.focus(); }}>
			{regions.map((region) => <label key={region} className="toggle"><input type="checkbox" checked={!hidden.has(region)} onChange={() => onToggle(region)} /><span>{region} <small className="muted">({kinds[region]})</small></span></label>)}
		</div>
	</>;
}
