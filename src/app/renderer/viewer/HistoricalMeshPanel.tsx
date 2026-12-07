import { useEffect, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { HistoricalMeshSelection, HistoricalMeshWindow } from "../../shared/model-window.ts";
import type { HistoricalMeshPreview } from "../workspace/historicalMeshPreview.ts";
import { historicalMeshColors } from "./historicalMeshColors.ts";
import { HistoricalSectionPosition, HistoricalSectionTools } from "./HistoricalSectionControls.tsx";
import { type HistoricalSectionView } from "./useHistoricalSection.ts";
import type { Background } from "./useScene.ts";

const count = (value: number) => value.toLocaleString("en");
const quality = { passed: "Strict checks passed", failed: "Strict checks failed", incomplete: "Strict checks incomplete" } as const;
const sourceKind: Record<HistoricalMeshWindow["source"]["kind"], string> = {
	step: "STEP", stl: "STL", layeredStack: "Layered stack", plateInChannel: "Plate in channel", lidStack: "Lid stack",
};

export function HistoricalMeshPanel({ preview, hidden, background, regionKinds, selected, isolated, displayedPatchFaces, patchOnly, patchPending, patchError,
	onToggle, onSelect, onLocatePatch, onToggleIsolation, onClose, section, hasSectionContext, onLocateSectionMeasure }: {
	preview: HistoricalMeshPreview;
	hidden: ReadonlySet<string>;
	background: Background;
	regionKinds?: ViewPayload["regionKinds"];
	selected?: HistoricalMeshSelection;
	isolated: boolean;
	displayedPatchFaces: number;
	patchOnly: boolean;
	patchPending: boolean;
	patchError?: string;
	onToggle(region: string): void;
	onSelect(region: string, patch: string): void;
	onLocatePatch(): void;
	onToggleIsolation(): void;
	onClose(): void;
	section: HistoricalSectionView;
	hasSectionContext: boolean;
	onLocateSectionMeasure(): void;
}) {
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [preview.requestId]);
	const [collapsedRequest, setCollapsedRequest] = useState<number>();
	const expanded = collapsedRequest !== preview.requestId;
	const data = preview.phase === "ready" ? preview.data : undefined;
	const selectedPatch = selected && data?.mesh.regions?.find(region => region.name === selected.region)
		?.patches.find(patch => patch.name === selected.patch);
	const selectedVisible = !!selected && !hidden.has(selected.region);
	const sectionPlane = section.plane;
	const view = sectionPlane && section.bounds ? { ...section, plane: sectionPlane, bounds: section.bounds } : undefined;
	return <section id="model-window-evidence" className="model-window-evidence historical-mesh-panel" aria-labelledby="historical-mesh-heading"
		data-collapsed={!expanded || undefined}
		onKeyDown={event => {
			if (event.key !== "Escape") return;
			event.stopPropagation();
			if (section.pick) { section.setPick(undefined); return; }
			onClose();
		}}>
		<header>
			<h2 id="historical-mesh-heading" tabIndex={-1} ref={heading}>Historical run mesh</h2>
			<div className="historical-mesh-actions">
				<button type="button" aria-expanded={expanded} aria-controls="historical-mesh-content"
					onClick={() => setCollapsedRequest(expanded ? preview.requestId : undefined)}>{expanded ? "Collapse mesh card" : "Expand mesh card"}</button>
				<button type="button" onClick={onClose}>Return to previous view</button>
			</div>
		</header>
		<div id="historical-mesh-content" key={preview.requestId} hidden={!expanded}>
			{preview.phase === "loading" && <p role="status">Reading and verifying the saved mesh…</p>}
			{preview.phase === "error" && <p role="alert">{preview.message}</p>}
			{section.available && <div className="historical-mesh-actions historical-section-entry">
				<button type="button" aria-expanded={!!view} aria-controls={view ? "historical-section-controls" : undefined}
					onClick={view ? section.close : section.open}>{view ? "Return to mesh exterior" : "Local section"}</button>
			</div>}
			{view && <div id="historical-section-controls">
				<HistoricalSectionPosition view={view} />
				{hasSectionContext && <label className="historical-mesh-region-toggle"><input type="checkbox" checked={view.onlySection}
					onChange={event => view.setOnlySection(event.currentTarget.checked)} />Show section only</label>}
			</div>}
			{!view && data?.mesh.unavailable && <p role="status">{data.mesh.unavailable} Select a boundary patch to view.</p>}
			{!view && patchPending && <p role="status">Reading and verifying the selected patch…</p>}
			{!view && patchError && <p role="alert">{patchError}</p>}
			{!view && data?.mesh.cells !== undefined && <p>Total: {count(data.mesh.cells)} cells</p>}
			{!view && selected && selectedPatch && <div className="historical-mesh-selection">
				<p role="status"><code>{selected.region}/{selected.patch}</code> · Displayed: {count(displayedPatchFaces)} / {count(selectedPatch.faces)} native faces
					{!selectedVisible && " (region hidden)"}</p>
				{displayedPatchFaces > 0 && <div className="historical-mesh-actions">
					<button type="button" onClick={onLocatePatch}>Locate selected patch</button>
					{!patchOnly && <button type="button" aria-pressed={isolated} onClick={onToggleIsolation}>Show selected patch only</button>}
				</div>}
			</div>}
			{data?.mesh.regions?.map(region => {
				const kind = (view ? data.mesh.sectionRegionKinds : regionKinds)?.[region.name];
				const color = kind && historicalMeshColors[background][kind];
				const visible = !!kind && !hidden.has(region.name);
				const cut = view?.preview === undefined ? view?.section?.regions?.find(item => item.region === region.name) : undefined;
				return <div key={region.name} className="model-window-region">
					<label className="historical-mesh-region-toggle">
						{(view || !patchOnly) && <input type="checkbox" checked={visible} disabled={!kind} onChange={() => onToggle(region.name)} />}
						{color && <span className="historical-mesh-region-swatch" aria-hidden="true"
							style={{ backgroundColor: `rgb(${color.map(value => Math.round(value * 255)).join(" ")})` }} />}
						<span>{region.name}{!view && ` · ${count(region.cells)} cells`}</span>
					</label>
					{cut && <p>{count(cut.cellIds.length)} native section polygons · {cut.areaMm2.toFixed(6)} mm²</p>}
					{cut?.planeOnNativePoints && <small>Passes through native mesh nodes. Coplanar faces belong only to the {cut.ownership === "negative" ? "negative side" : "positive side (mesh minimum boundary)"} of the axis.</small>}
					{!view && region.check && <small>{quality[region.check]}</small>}
					{!view && !patchOnly && region.coverage && <p>Boundary faces loaded: {count(region.coverage.displayedFaces)} / {count(region.coverage.faces)}</p>}
					{!view && !!region.patches.length && <details>
						<summary>Boundary patches</summary>
						<ul className="historical-mesh-patches">{region.patches.map(patch => <li key={patch.name}>
							<button type="button" aria-pressed={selected?.region === region.name && selected.patch === patch.name}
								disabled={(!patchOnly && !visible) || patch.faces === 0} onClick={() => onSelect(region.name, patch.name)}>{patch.name}</button>
							<small>{count(patch.faces)} native faces</small>
						</li>)}</ul>
					</details>}
				</div>;
			})}
			{view && <HistoricalSectionTools view={view} onLocate={onLocateSectionMeasure} />}
			<details className="historical-mesh-run-details">
				<summary>Run details</summary>
				<dl>
					<dt>Run ID</dt><dd><code>{preview.runId}</code></dd>
					{data && <>
						{data.source.file
							? <><dt>Source {sourceKind[data.source.kind]}</dt><dd><code title={data.source.sha256}>{data.source.file}</code></dd></>
							: <><dt>Source geometry</dt><dd>{sourceKind[data.source.kind]}</dd></>}
						<dt>Case</dt><dd><code>{data.caseId}</code></dd>
					</>}
				</dl>
			</details>
		</div>
	</section>;
}
