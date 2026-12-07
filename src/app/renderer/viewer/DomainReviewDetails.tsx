import { CaseMeshEvidence, type LocateMeshSite } from "../workflow/CaseMeshEvidence.tsx";
import { portFaceCandidates } from "./domainReviewActions.ts";
import { useState } from "react";
import type { WorkflowReviewController } from "../workflow/SimulationWorkflowCard.tsx";
import type { useDomainReview } from "./useDomainReview.ts";

export function DomainReviewDetails({ controller, domains, step, onLocate, openEvidence }: {
	onLocate?: LocateMeshSite; controller: WorkflowReviewController; domains: ReturnType<typeof useDomainReview>; step: "domains" | "ports" | "interfaces"; openEvidence?: number;
}) {
	const { view, disabled, onAction } = controller;
	const review = view.modelReview!;
	const spec = view.setup?.spec ?? view.reviewSpec;
	const [edits, setEdits] = useState<Record<string, { role: "solid" | "fluid" | "ignore"; material: string }>>({});
	const data = domains.data;
	const ports = data?.faces.filter(face => face.role === "inlet" || face.role === "outlet") ?? [];
	const [selectedPort, setSelectedPort] = useState("");
	const selectedFace = ports.find(face => face.patchId === selectedPort);
	const candidates = selectedFace && data ? portFaceCandidates(data.faces, selectedFace, spec) : [];
	const draftMaterials = view.chatSetupReview?.draft.materials;
	const materials: Record<string, unknown> = { ...review.materials, ...(draftMaterials && typeof draftMaterials === "object" && !Array.isArray(draftMaterials) ? draftMaterials as Record<string, unknown> : {}), ...spec?.materials };
	const materialInfo = (value: unknown) => value && typeof value === "object" && "kind" in value ? value as { kind: string; name?: string } : undefined;
	return <div className="domain-review-details">
		<p>Native surfaces are shown from the current setup and STEP. This preview has no volume mesh yet.</p>
		<button disabled={!review.previewAvailable || domains.pending} onClick={() => void domains.load()}>{domains.pending ? "Reading native domains…" : domains.shown ? "Show domains again" : review.domainFailure ? "Rerun native domain check" : "Preview native domains"}</button>
		{domains.pending && <button type="button" onClick={() => void domains.cancel()}>Cancel domain preview</button>}
		{review.domainFailure?.ownedPatches?.coverage === "open-components-remain" && <button type="button" disabled={!review.previewAvailable || domains.pending} onClick={() => void domains.load("full")}>Run full assembly diagnostics</button>}
		{domains.shown && <button onClick={domains.hide}>Return to STEP / mesh view</button>}
		{review.domainFailure && <CaseMeshEvidence evidence={review.domainFailure} title="Domain partition evidence" onLocate={onLocate} openRequest={openEvidence} />}
		{domains.error && domains.error !== review.domainFailure?.message && <p role="alert" className="msg-error">{domains.error}</p>}
		{data && <>
			<label>Surface opacity <input aria-label="Domain surface opacity" type="range" min="0.1" max="1" step="0.05" value={domains.opacity} onChange={event => domains.setOpacity(Number(event.target.value))} /></label>
			<label>Clipping axis<select aria-label="Domain clipping axis" value={domains.clipAxis} onChange={event => domains.setClipAxis(event.target.value as "none" | "x" | "y" | "z")}><option value="none">None</option><option value="x">X</option><option value="y">Y</option><option value="z">Z</option></select></label>
			{domains.clipAxis !== "none" && <label>Clipping position<input aria-label="Domain clipping position" type="range" min="0" max="100" value={domains.clipFraction} onChange={event => domains.setClipFraction(Number(event.target.value))} /></label>}
			{domains.selection && <button onClick={domains.reset}>Restore full domains</button>}
			{data.warnings.length > 0 && <details><summary>Native domain notes and limits · {data.warnings.length} items</summary>{data.warnings.map(warning => <p key={warning}>{warning}</p>)}</details>}
			{step === "domains" && <ul>{data.regions.map(region => {
				const edit = edits[region.id] ?? { role: region.kind, material: region.material };
				return <li key={region.id}><button aria-pressed={domains.selection === region.id} onClick={() => domains.selectRegion(region.id)}>{region.name} · {region.kind}</button>
					<p>{region.material} · {region.volumeMm3.toPrecision(6)} mm³ · Source bodies {region.sourceBodyIndices.map(index => index + 1).join(", ") || "Native generated domain"}</p>
					<fieldset disabled={disabled}><legend>Materials and region roles</legend>
						<label>Role<select aria-label={`${region.name} role`} value={edit.role} onChange={event => setEdits({ ...edits, [region.id]: { ...edit, role: event.target.value as typeof edit.role } })}><option value="solid">Solid</option><option value="fluid">Fluid</option><option value="ignore">Ignore</option></select></label>
						<label>Material<select aria-label={`${region.name} material`} value={edit.material} onChange={event => setEdits({ ...edits, [region.id]: { ...edit, material: event.target.value } })}>{Object.entries(materials).filter(([id, value]) => id === edit.material || edit.role === "ignore" || materialInfo(value)?.kind === edit.role).map(([id, value]) => <option key={id} value={id}>{materialInfo(value)?.name ? `${id} · ${materialInfo(value)!.name}` : id}</option>)}</select></label>
						<button disabled={(edit.role === region.kind && edit.material === region.material) || (edit.role !== "ignore" && materialInfo(materials[edit.material])?.kind !== edit.role)} onClick={() => void onAction({ kind: "model-review-edit", identity: review.identity, edit: { kind: "region", regionId: region.id, ...edit } })}>Apply region settings</button>
					</fieldset>
				</li>;
			})}</ul>}
			{step === "ports" && <>
				{!ports.length && <p>The current native preview has no recognized inlets or outlets. Define verifiable openings in the setup first.</p>}
				<ul>{ports.map(face => <li key={face.id}><button aria-pressed={domains.selection === face.id} onClick={() => domains.selectFace(face.id)}>{face.patchId} · {face.role}</button>
					<p>{face.areaMm2.toPrecision(6)} mm² · Blue arrows show native outward normals · Normal [{face.normal.map(value => value.toPrecision(4)).join(", ")}]</p>
				</li>)}</ul>
				{data.regions.filter(region => region.kind === "fluid").map(region => {
					const pair = ports.filter(face => face.regionId === region.id);
					return pair.length === 2 && pair[0].role !== pair[1].role ? <button key={region.id} disabled={disabled} onClick={() => void onAction({ kind: "model-review-edit", identity: review.identity, edit: { kind: "swap-ports", first: pair[0].patchId, second: pair[1].patchId } })}>{data.regions.filter(region => region.kind === "fluid").length > 1 ? `${region.name}: ` : ""}Swap inlet and outlet</button> : null;
				})}
				{ports.length > 0 && <><label>Reselect an existing native opening<select aria-label="Port to reselect" value={selectedPort} onChange={event => setSelectedPort(event.target.value)}><option value="">Select inlet or outlet</option>{ports.map(face => <option key={face.id} value={face.patchId}>{face.patchId}</option>)}</select></label>
					<p>Only native openings in the same fluid may be selected. Assigned walls, heat sources, and interfaces are excluded.</p>
					{selectedPort && candidates.map(face => <button key={face.id} disabled={disabled} onClick={() => void onAction({ kind: "model-review-edit", identity: review.identity, edit: { kind: "port-face", portId: selectedPort, faceId: face.id } })}>Map {selectedPort} to {face.patchId}</button>)}
				</>}
			</>}
			{step === "interfaces" && <>
				{!data.interfaces.length && <p>The native preview returned no contact interfaces. Bounding-box intersections do not establish actual contact.</p>}
				<ul>{data.interfaces.map(link => <li key={link.id}><button aria-pressed={domains.selection === link.id} onClick={() => domains.selectInterface(link.id)}>{link.regions.join(" ↔ ")}</button><p>{link.areaMm2.toPrecision(6)} mm² · {link.faceIds.length} native interface faces</p></li>)}</ul>
			</>}
		</>}
	</div>;
}
