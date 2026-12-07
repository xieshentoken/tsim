import type { CandidateMeshReview } from "../../shared/candidate-mesh.ts";
import type { WorkflowAction, WorkflowView } from "../../shared/simulation-workflow.ts";
import { reviewGridFindings } from "../../shared/current-review-grid.ts";
import { CartesianMeshActions } from "./CartesianMeshActions.tsx";
import { CandidateGeometryMetrics } from "./CandidateGeometryMetrics.tsx";
import { SourceContactAuditReview } from "./SourceContactAuditReview.tsx";
import { CaseMeshEvidence } from "./CaseMeshEvidence.tsx";

function candidateCellSummary(candidate: CandidateMeshReview): string {
	if (!candidate.quality) {
		if (candidate.cells === undefined) return "Cell count not yet measured; run strict checks";
		return `${candidate.cells.toLocaleString()} cells in candidate receipt; strict count not yet measured`;
	}

	const incomplete = "Cell count unavailable from incomplete strict checks";
	const remaining = new Set(candidate.regions);
	if (!remaining.size || remaining.size !== candidate.regions.length) return incomplete;

	let measured = 0;
	for (const { name, cells } of candidate.quality.regions) {
		if (!remaining.delete(name) || cells === undefined || !Number.isSafeInteger(cells) || cells < 0) return incomplete;
		measured += cells;
	}
	return remaining.size ? incomplete : `${measured.toLocaleString()} cells measured by strict checks`;
}

export function SetupReviewGrid({view,disabled,onAction}:{view:WorkflowView;disabled:boolean;onAction(action:WorkflowAction):void}) {
	const identity=view.modelReview?.identity,candidate=view.candidateMesh,selection=view.currentReviewGrid;
	const selectedCandidate=selection?.candidate;
	if(!identity)return null;
	const candidateFolder=candidate?.caseDir?.split(/[\\/]+/).filter(Boolean).slice(-2).join(" / ");
	const canStage=candidate?.status==="passed"&&candidate.quality?.passed&&!!candidate.meshSha256&&candidate.settingsBound===true;
	const alreadySelected=selection?.status==="current"&&!!candidate&&selection.selection?.candidateId===candidate.id&&selection.selection.meshSha256===candidate.meshSha256&&selection.selection.strictReceiptFile===candidate.strictReceiptFile;
	const failures=[view.preparation?.meshFailure,view.execution?.meshFailure].filter((failure,index,array)=>failure&&array.findIndex(other=>other?.message===failure.message)===index);
	const gmsh=failures.some(failure=>failure?.gmsh||/gmsh|hxt/i.test(failure?.message??""));
	return <section aria-label="Simulation Setup review grid" className="workflow-review">
		<h3>Mesh · Cartesian review grid</h3>
		<div aria-label="Local CAD and mesh review">{(["junction","contacts","refinement"] as const).map((operation,i)=><button key={operation} disabled={disabled} onClick={()=>onAction({kind:"local-interface-open",identity,operation})}>{["Repair local junction","Review contact faces","Refine CAD boundary"][i]}</button>)}</div>
		<p>Generate the actual Cartesian mesh here, run strict checks for every region, then explicitly select the checked grid for current review. This does not adopt it as a solver/export Case.</p>
		{selection&&<section aria-label="Selected current review grid">
			<p role="status"><strong>Selected review grid · {selection.status}</strong> · {selection.message}</p>
			{selection.selection&&<><p><code>{selection.selection.caseDir}</code> · {selection.selection.cells.toLocaleString()} cells · {selection.selection.regions.length} regions</p><p>Native bytes hashed at selection: {selection.selection.selectedAt} · <code>{selection.selection.meshSha256}</code></p>
				<button disabled={disabled} onClick={()=>onAction({kind:"candidate-mesh-show-evidence",identity,id:selection.selection!.candidateId,target:"case"})}>Show selected grid case</button>
				<button disabled={disabled} onClick={()=>onAction({kind:"candidate-mesh-show-evidence",identity,id:selection.selection!.candidateId,target:"strict"})}>Show selected grid strict evidence</button></>}
			{selectedCandidate&&<><ul>{reviewGridFindings(selectedCandidate).map((finding,index)=><li key={index}>{finding}</li>)}</ul><details><summary>Selected grid native measurements</summary><CandidateGeometryMetrics review={selectedCandidate}/></details></>}
			<button disabled={disabled} onClick={()=>onAction({kind:"candidate-mesh-clear-review-grid",identity})}>Clear review-grid selection</button>
		</section>}
		<CartesianMeshActions identity={identity} review={candidate} disabled={disabled} onAction={onAction} generateLabel="Generate Cartesian review grid"/>
		{view.reviewMesh&&<p role="status"><strong>{view.reviewMesh.label}</strong> · {view.reviewMesh.detail}</p>}
		{candidate&&<>
			<h4>{selection?.selection?.candidateId===candidate.id?"Selected grid candidate":"Available candidate · not the current review grid"}</h4>
			{candidate.caseDir&&<><p>Candidate folder: <strong>{candidateFolder}</strong></p><p style={{overflowWrap:"anywhere"}}>Case path: <code>{candidate.caseDir}</code></p></>}
			<p role="status">{candidate.status}: {candidate.message}</p>
			<p>{candidateCellSummary(candidate)} · {candidate.regions.length} declared regions · {candidate.quality?`${candidate.quality.regions.filter(region=>region.status==="passed").length}/${candidate.regions.length} regions passed strict checks`:"Strict checks not completed"}</p>
			<button disabled={disabled||!canStage||alreadySelected} onClick={()=>candidate.meshSha256&&onAction({kind:"candidate-mesh-stage-review-grid",identity,id:candidate.id,meshSha256:candidate.meshSha256})}>{alreadySelected?"Current review grid selected":"Use checked mesh as current review grid"}</button>
			{candidate.status==="passed"&&candidate.settingsBound!==true&&<p>Settings provenance is missing. Generate a candidate with the current settings before staging it.</p>}
			{candidate.caseDir&&<button disabled={disabled} onClick={()=>onAction({kind:"candidate-mesh-show-evidence",identity,id:candidate.id,target:"case"})}>Show case folder</button>}
			{candidate.strictReceiptFile&&<button disabled={disabled} onClick={()=>onAction({kind:"candidate-mesh-show-evidence",identity,id:candidate.id,target:"strict"})}>Show mesh check evidence</button>}
			<ul>{reviewGridFindings(candidate).map((finding,index)=><li key={index}>{finding}</li>)}</ul>
			<details><summary>Current mesh, CAD fidelity and source evidence</summary>
				<p>Case: <code>{candidate.caseDir??"Not generated"}</code></p>
				<p>STEP SHA-256: <code>{candidate.sourceSha256}</code></p><p>Mesh-generation settings SHA-256: <code>{candidate.settingsSha256}</code></p>
				<p>Checked native mesh SHA-256: <code>{candidate.meshSha256??"Not checked"}</code></p>
				<p>Strict-run receipt: <code>{candidate.strictReceiptFile??"Not available"}</code></p>
				{candidate.quality&&<table><thead><tr><th>Region</th><th>Cells</th><th>Strict result</th><th>Failed checks</th></tr></thead><tbody>{candidate.quality.regions.map(region=><tr key={region.name}><td>{region.name}</td><td>{region.cells?.toLocaleString()??"Unknown"}</td><td>{region.status}</td><td>{region.failedChecks??(region.status==="passed"?0:"Incomplete")}</td></tr>)}</tbody></table>}
				<CandidateGeometryMetrics review={candidate}/><SourceContactAuditReview review={candidate} disabled={disabled} onAction={onAction}/>
			</details>
		</>}
		<p>Final mesh acceptance, solver start and ready-to-run export remain controlled by the existing CAD, physical-contact and simulation gates.</p>
		{failures.length>0&&<details><summary>{gmsh?"Previous Gmsh route failure history":"Previous case-preparation route failure history"}</summary><p>These records belong to the original preparation route. The Cartesian route and its current review-grid selection are shown above.</p>{failures.map((failure,index)=><CaseMeshEvidence key={index} evidence={failure!} title={`${failure!.phase}: ${failure!.message}`}/>)}</details>}
	</section>;
}
