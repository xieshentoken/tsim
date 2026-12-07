import type { CadPreprocessingBinding, CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { WorkflowReviewController } from "./SimulationWorkflowCard.tsx";
import type { useCadPreprocessingView } from "../viewer/useCadPreprocessingView.ts";
import { cadIssueFocus } from "../viewer/cadPreprocessingDisplay.ts";
import type { SceneFocus } from "../viewer/modelWindowFocus.ts";
import { CadOverlapDiagnostics } from "./CadOverlapDiagnostics.tsx";
import { CadExportControls } from "./CadExportControls.tsx";

const coordinates = (values: number[]) => values.map(value => String(value)).join(", ");
const precisionLabels = { point: "Measured point", bounds: "Evidence bounds", face: "Face evidence", unknown: "Location unknown" };
function Evidence({ issue, onLocate }: { issue: CadPreprocessingIssue; onLocate?(focus: SceneFocus): void }) {
	const focus = cadIssueFocus(issue, Date.now());
	return <div className="cad-issue-evidence">
		<p><strong>{precisionLabels[issue.precision]}</strong> · world coordinates in mm</p>
		{issue.pointMm && <p>Measured XYZ: {coordinates(issue.pointMm)} mm</p>}
		{issue.boundsMm && <p>Bounds minimum: {coordinates(issue.boundsMm.min)} mm<br/>Bounds maximum: {coordinates(issue.boundsMm.max)} mm</p>}
		{issue.face && <p>Native source face: body {issue.face.bodyIndex}, face {issue.face.faceIndex} · tessellated source face</p>}
		{!issue.pointMm && !issue.boundsMm && !issue.face && <p>No measured point or bounds are available for this issue.</p>}
		<div className="cad-material-provenance"><strong>Recorded material evidence: {issue.evidence.label}</strong><p>{issue.evidence.scope}</p><small>Material values are from this record, not a fresh check of the current partition.</small></div>
		<p>Actual material (recorded): {issue.actualMaterials?.length ? issue.actualMaterials.join(", ") : "Unknown"}<br/>
			Expected material: {issue.expectedMaterial ?? "Unknown"}<br/>Tolerance: {issue.toleranceMm === undefined ? "Unknown" : `${issue.toleranceMm} mm`}</p>
		<button disabled={!focus || !onLocate} onClick={() => { if (focus) onLocate?.({ ...focus, request: Date.now() }); }}>Locate {issue.face ? "native source face" : issue.pointMm ? "measured point" : "evidence bounds"}</button>
		<details><summary>Evidence and scope</summary><p>{issue.evidence.label}</p><p>{issue.evidence.scope}</p>
			<p>Source SHA-256: <code>{issue.evidence.sourceSha256}</code></p>
			{issue.evidence.file && <p>Receipt: <code>{issue.evidence.file}</code></p>}
			{issue.evidence.sha256 && <p>Receipt SHA-256: <code>{issue.evidence.sha256}</code></p>}
		</details>
	</div>;
}

export function CadPreprocessingReview({ controller, comparison, targetId, onLocate, onSource, onInspectBinding }: {
	controller: WorkflowReviewController; comparison: ReturnType<typeof useCadPreprocessingView>; targetId?: string;
	onLocate?(focus: SceneFocus): void; onSource?(): void; onInspectBinding?(binding: CadPreprocessingBinding): void;
}) {
	const review = controller.view.cadPreprocessing;
	if (!review || review.taskId !== controller.taskId || review.identity !== controller.view.modelReview?.identity || review.sourceSha256 !== controller.view.modelReview?.sourceSha256) return null;
	const { onAction, disabled } = controller;
	const issue = review.issues.find(row => row.id === review.selectedIssueId) ?? review.issues.find(row => row.id === targetId);
	const candidate = review.candidate;
	const canGenerate = !!issue?.proposal && !disabled && candidate?.status !== "running";
	const paired = candidate?.kind === "paired-ownership";
	const candidateBusy = disabled || candidate?.status === "running";
	const decided = candidate?.status === "adopted" || candidate?.status === "rejected" || candidate?.status === "stale";
	const exportTarget = paired && candidate?.canPreview && candidate.receiptSha256 && !decided ? {
		kind: "candidate" as const, identity: review.identity, candidateId: candidate.id, receiptSha256: candidate.receiptSha256,
	} : undefined;
	return <section className="cad-preprocessing-review" aria-label="CAD pre-processing review" data-cad-preprocessing-identity={review.identity} data-cad-issue={issue?.id}>
		<h3>CAD issues and repair candidates</h3>
		<p>Review measured evidence and preserved gaps before generating a separate candidate.</p>
		<div className="cad-issue-list" role="group" aria-label="Measured CAD issues">{review.issues.map(row => <button key={row.id} aria-pressed={issue?.id === row.id} onClick={() => void onAction({ kind: "cad-preprocessing-select", identity: review.identity, issueId: row.id })}>
			{row.title} <small>{row.severity} · {precisionLabels[row.precision]} · {row.id}</small>
		</button>)}</div>
		{!review.issues.length && <p>No current source-bound CAD issue evidence is available.</p>}
		{issue && <article aria-label="Selected CAD issue"><h4>{issue.title}</h4><p>{issue.regions.join(" ↔ ")}</p>
			<Evidence issue={issue} onLocate={onLocate}/>
			{issue.kind==="material-conflict"&&issue.regions.length===2&&<>
				<button disabled={disabled||candidate?.status==="running"} onClick={()=>void onAction({kind:"cad-preprocessing-measure-overlap",identity:review.identity,issueId:issue.id})}>Measure full pair overlap</button>
				<p>Read-only native measurement of both complete source instances. If coverage remains incomplete, a 0.5 mm window at the recorded point provides partial evidence. Positive air gaps remain protected.</p>
			</>}
			{review.overlapDiagnostics?.filter(row=>row.issueId===issue.id&&row.sourceSha256===review.sourceSha256&&row.settingsSha256===review.settingsSha256).map(row=>
				<CadOverlapDiagnostics key={row.issueId} diagnostic={row} onLocate={onLocate} disabled={candidateBusy}
					onMeasure={target => void onAction({ kind:"cad-preprocessing-measure-alert", identity:review.identity, issueId:issue.id, target })}/>)}
			<h4>Protection</h4>{issue.protection.length ? <ul>{issue.protection.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p>No protection evidence recorded.</p>}
			{issue.proposal && <details><summary>Candidate parameters</summary><pre>{JSON.stringify(issue.proposal.parameters, null, 2)}</pre></details>}
			<button disabled={!canGenerate} onClick={() => void onAction({ kind: "cad-preprocessing-generate", identity: review.identity, issueId: issue.id })}>Generate separate candidate</button>
			{issue.pairedRepair && <div>
				<p>{issue.pairedRepair.windows} verified {issue.pairedRepair.windows === 1 ? "window" : "windows"}. {issue.pairedRepair.ownerRegion} keeps material in confirmed overlaps. The complete pair and protected gaps are checked before replacement.</p>
				<button disabled={candidateBusy} onClick={() => void onAction({ kind: "cad-preprocessing-generate-pair", identity: review.identity, issueId: issue.id })}>Repair both solids</button>
			</div>}
			{!issue.proposal && !issue.pairedRepair && <p>A validated local repair proposal is unavailable for this issue. Candidate generation is blocked.</p>}
		</article>}
		{candidate && <section aria-label={paired ? "Paired CAD candidate" : "Local CAD candidate"} data-cad-candidate={candidate.id} data-cad-candidate-status={candidate.status}>
			<div className="cad-candidate-status" role="status"><h4>{paired ? "Paired candidate" : "Local candidate"} · {candidate.status}</h4><p>Issue: {candidate.issueId}</p><p>{candidate.message}</p><p>{candidate.scope}</p></div>
			{!!candidate.blockers.length && <section className="cad-candidate-blockers" aria-label="Candidate blockers"><h4>Adoption blocked</h4><ul>{candidate.blockers.map((reason, i) => <li key={i}>{reason}</li>)}</ul></section>}
			{!!candidate.nativeLocations?.length && <details><summary>Paired repair locations ({candidate.nativeLocations.length})</summary>
				{candidate.nativeLocations.map(({label, boundsMm: {min, max}}, i) => <button key={i} disabled={!onLocate}
					onClick={() => onLocate?.({id:`paired:${candidate.id}:${i}`, request:Date.now(), bounds:[min[0],max[0],min[1],max[1],min[2],max[2]]})}>Locate {label} {i+1}</button>)}
			</details>}
			{!!candidate.details?.length && <section className="cad-candidate-evidence" aria-label="Candidate evidence"><h4>Evidence</h4><ul>{candidate.details.map((detail, i) => <li key={i}>{detail}</li>)}</ul></section>}
			{exportTarget && <CadExportControls key={exportTarget.receiptSha256} scope={{ project: controller.project, taskId: controller.taskId }}
				disabled={candidateBusy} description={`Unadopted candidate · ${issue?.regions.join(" / ") || "Two solids"} · mm`}
				choices={[{ label: "Assembly STEP…", request: { ...exportTarget, format: "step" } },
					{ label: "Candidate BREP…", request: { ...exportTarget, format: "brep" } }]} />}
			{candidate.canPreview && <><div className="cad-comparison-controls" role="group" aria-label="Source and candidate comparison">{(["source", "candidate", "overlay"] as const).map(mode => <button key={mode} aria-pressed={comparison.shown && comparison.mode === mode} disabled={comparison.pending} onClick={() => { void comparison.show(mode); }}>{mode === "source" ? "Source" : mode === "candidate" ? "Candidate" : "Overlay"}</button>)}</div>
				{paired ? <p>Original STEP and reimported candidate surfaces use the same world coordinates, camera and section plane. Review the native geometry checks below.</p> :
					<p><span className="cad-source-key">■ Local original STEP crop</span><br/><span className="cad-candidate-key">■ Receipt candidate surface (mesh)</span><br/>Source crop contains original face triangles with no artificial box caps. Display triangles do not establish exact B-Rep correspondence. Both sides use unchanged world coordinates in mm, one camera and one section plane.</p>}
				{comparison.shown && comparison.mode === "overlay" && <p>{paired ? "Overlay: original STEP in blue; replacement surfaces in orange." : "Overlay: original STEP in blue solid faces; candidate mesh in transparent orange lines. Box edges belong to the cropped candidate mesh."}</p>}
				{comparison.shown && <div className="local-interface-fields">
					<p>Source tessellation deflection: {comparison.sourceDeflectionMm === undefined ? "Unknown" : `${comparison.sourceDeflectionMm} mm`}</p>
					{comparison.sourceWarnings.map(warning => <p key={warning} role="status">{warning}</p>)}
					<label>Highlight measured region<select value={comparison.highlightedRegion} onChange={event => comparison.setHighlightedRegion(event.target.value)}><option value="">No region highlight</option>{comparison.regions.map(region => <option key={region} value={region}>{region}</option>)}</select></label>
					<label>Shared section axis<select value={comparison.clipAxis} onChange={event => comparison.setClipAxis(event.target.value as typeof comparison.clipAxis)}><option value="none">No section</option><option value="x">X</option><option value="y">Y</option><option value="z">Z</option></select></label>
					{comparison.clipAxis !== "none" && <label>Shared section coordinate (mm)<input type="number" step="any" value={comparison.coordinateMm} onChange={event => comparison.setCoordinateMm(event.target.value)}/></label>}
					<button onClick={() => { comparison.hide(); onSource?.(); }}>Close comparison</button></div>}
				{comparison.pending && <p role="status">Loading receipt candidate surface…</p>}
				{comparison.sourceReason && <p role="status">{comparison.sourceReason}</p>}
				{comparison.error && <p role="alert">{comparison.error}</p>}
			</>}
			<h4>Affected bindings</h4>{candidate.bindings.length ? candidate.bindings.map(binding => <div className="cad-binding" key={binding.id}>
				<p><strong>{binding.label}</strong> · {binding.status}<br/>Source: {binding.sourceRegion}</p>
				<button disabled={!onInspectBinding || !binding.sourceBodyIndices?.length} onClick={() => onInspectBinding?.(binding)}>Inspect source region</button>
				{!binding.sourceBodyIndices?.length && <p>Original body location is unavailable in the current source inventory.</p>}
				<label>Verified candidate correspondence<select aria-label={`Candidate correspondence for ${binding.label}`} disabled={candidateBusy || candidate.status !== "review" || binding.status === "protected" || !binding.choices.length} value={binding.candidateRegion ?? ""} onChange={event => { if (event.target.value) void onAction({ kind: "cad-preprocessing-bind", identity: review.identity, candidateId: candidate.id, bindingId: binding.id, region: event.target.value }); }}>
					<option value="">Unresolved — select a verified choice</option>{binding.choices.map(region => <option key={region} value={region}>{region}</option>)}</select></label>
				{binding.candidateFaceId && <p>Selected native face: {binding.candidateFaceId}</p>}
				{binding.status === "protected" ? <p>This protected binding cannot be reassigned by a local candidate.</p> : !binding.choices.length && <p>No verified correspondence is available. This binding remains pending.</p>}
			</div>) : <p>No binding correspondence evidence is available.</p>}
			{!decided && <><button disabled={candidateBusy || candidate.status !== "review" || !candidate.canAdopt} onClick={() => void onAction({ kind: "cad-preprocessing-review", identity: review.identity, candidateId: candidate.id })}>Review current bindings and protection</button>
				<button className="primary" disabled={candidateBusy || !candidate.canAdopt || !candidate.reviewId} onClick={() => { if (candidate.reviewId) void onAction({ kind: "cad-preprocessing-adopt", identity: review.identity, candidateId: candidate.id, reviewId: candidate.reviewId }); }}>{paired ? "Replace both solids" : "Adopt verified local candidate"}</button>
				<button disabled={candidateBusy} onClick={() => { comparison.hide(); void onAction({ kind: "cad-preprocessing-reject", identity: review.identity, candidateId: candidate.id }); }}>Reject candidate</button></>}
			{paired && candidate.status === "running" && <button disabled={controller.stopping} onClick={() => void onAction({ kind: "cad-preprocessing-cancel-pair", identity: review.identity, candidateId: candidate.id })}>Cancel paired repair</button>}
			{paired && candidate.status === "adopted" && <button disabled={disabled} onClick={() => void onAction({ kind: "cad-preprocessing-restore-pair", identity: review.identity, candidateId: candidate.id })}>Restore previous geometry</button>}
			{candidate.receiptSha256 && <details><summary>Candidate receipt identity</summary><code>{candidate.receiptSha256}</code></details>}
			<p>{paired ? "The verified replacement becomes the geometry for the current setup. Engineering mesh checks follow replacement." : "Adoption only approves the verified local preparation scope. Whole-domain mesh and solver acceptance remain separate."}</p>
		</section>}
	</section>;
}
