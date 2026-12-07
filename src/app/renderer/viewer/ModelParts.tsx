import { useMemo, useState } from "react";
import type { GeometryPart } from "../../../engine/surfaces.ts";
import { geometryPartColor, geometryPartColorCss } from "../../shared/geometry-colors.ts";
import { useViewerWindow } from "./useViewerWindow.ts";
import { ViewerWindowHeader } from "./ViewerWindowHeader.tsx";
import "../styles/model-preview.css";

const PAGE_SIZE = 50;
export function ModelParts({ parts, hidden, selected, onSelect, onToggle, onShowAll, onHideAll, onIsolate }: {
	parts: GeometryPart[]; hidden: ReadonlySet<string>; selected?: string;
	onSelect: (id: string) => void; onToggle: (id: string) => void;
	onShowAll: () => void; onHideAll: () => void; onIsolate: () => void;
}) {
	const [query, setQuery] = useState("");
	const [page, setPage] = useState(0);
	const floating = useViewerWindow({ id: "parts", expandedWidth: 300, minimizedWidth: 260, dockEdge: "left", sideEdge: "right" });
	const matched = useMemo(() => {
		const search = query.toLocaleLowerCase();
		return parts.filter(p => `${p.name} ${p.cadName} ${p.bodyIndex + 1}`.toLocaleLowerCase().includes(search));
	}, [parts, query]);
	const currentPage = Math.min(page, Math.max(0, Math.ceil(matched.length / PAGE_SIZE) - 1));
	const rows = matched.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
	return <section ref={floating.panel} className={"viewer-window model-parts" + (floating.dragging ? " is-dragging" : "")} aria-label="Model parts" style={floating.style} data-mode={floating.mode} data-placement={floating.placement} data-dragging={floating.dragging}>
		<ViewerWindowHeader floating={floating} title={`Parts · ${parts.length.toLocaleString("en")}`} moveLabel="Move parts panel" minimizeLabel="Minimize parts panel" expandLabel="Expand parts panel" />
		<div className="model-parts-bulk-actions" role="group" aria-label="All parts visibility">
			<button onClick={onShowAll} title="Show every part, including parts outside the current search or page">Show all</button>
			<button onClick={onHideAll} title="Hide every part, including parts outside the current search or page">Hide all</button>
		</div>
		{floating.mode === "expanded" && <div className="model-parts-body">
			<input type="search" aria-label="Search parts" placeholder="Search parts…" value={query} maxLength={200} onChange={e => { setQuery(e.target.value); setPage(0); }} />
			<ul className="model-part-list">
				{rows.map(p => <li key={p.id} data-part-id={p.id} className={selected === p.id ? "selected" : ""}>
					<input type="checkbox" aria-label={`Show ${p.name} (body ${p.bodyIndex + 1})`} disabled={!p.triangleCount} checked={p.triangleCount > 0 && !hidden.has(p.id)} onChange={() => onToggle(p.id)} />
					<span className="model-part-swatch" aria-hidden="true" data-color={geometryPartColor(p).join(",")} style={{ backgroundColor: geometryPartColorCss(p) }} />
					<button className="model-part-name" aria-pressed={selected === p.id} title={p.name} onClick={() => onSelect(p.id)}>
						<span>{p.name}</span><small>Body {p.bodyIndex + 1}{p.cadName !== p.name ? ` · ${p.cadName}` : ""}{!p.triangleCount ? " · No preview surface" : ""}</small>
					</button>
				</li>)}
			</ul>
			{!matched.length && <p className="muted small" role="status">No matching parts.</p>}
			{matched.length > PAGE_SIZE && <div className="model-parts-pages"><button aria-label="Previous parts" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>Previous</button><span>{currentPage * PAGE_SIZE + 1}–{Math.min((currentPage + 1) * PAGE_SIZE, matched.length)} / {matched.length}</span><button aria-label="Next parts" disabled={(currentPage + 1) * PAGE_SIZE >= matched.length} onClick={() => setPage(currentPage + 1)}>Next</button></div>}
			<div className="model-parts-actions"><button disabled={!selected} onClick={onIsolate}>Isolate selected</button></div>
			<p className="muted small">Names come from STEP solid bodies. Select a name to highlight its body.</p>
		</div>}
	</section>;
}
