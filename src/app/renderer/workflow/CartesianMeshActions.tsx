import { useState } from "react";
import type { CandidateMeshAction, CandidateMeshReview } from "../../shared/candidate-mesh.ts";

export function CartesianMeshActions({identity,review,disabled,onAction,generateLabel="Generate Cartesian candidate"}:{identity:string;review?:CandidateMeshReview;disabled:boolean;onAction(action:CandidateMeshAction):void;generateLabel?:string}) {
	const [spacing,setSpacing]=useState("4");
	const [method,setMethod]=useState<"structured"|"adaptive">("structured");
	const nativeWorking=review?.status==="generating"||review?.status==="checking";
	const working=nativeWorking||review?.sourceContactAudit?.status==="running";
	return <>
		<label>Candidate method <select disabled={disabled||working} value={method} onChange={event=>{const next=event.target.value as "structured"|"adaptive";setMethod(next);setSpacing(next==="adaptive"?"1":"4");}}><option value="structured">Uniform Cartesian</option><option value="adaptive">CAD-refined Cartesian</option></select></label>
		<label>Target spacing near solids (mm) <input type="number" min="0.01" max="1000" step="any" value={spacing} disabled={disabled||working} onChange={event=>setSpacing(event.target.value)}/></label>
		<p>Thin parts add sampling planes. Air spacing is graded away from the solids; exported cells may be split further.</p>
		<div className="workflow-actions">
			<button disabled={disabled||working||!(Number(spacing)>0)} onClick={()=>onAction({kind:"candidate-mesh-generate",identity,spacingMm:Number(spacing),...(method==="adaptive"&&{method:"adaptive"})})}>{generateLabel}</button>
			<button disabled={disabled||working} onClick={()=>onAction({kind:"candidate-mesh-select",identity})}>Check candidate mesh…</button>
			{review?.caseDir&&<button disabled={disabled||working} onClick={()=>onAction({kind:"candidate-mesh-check",identity,id:review.id})}>Run strict checks</button>}
			{nativeWorking&&<button onClick={()=>onAction({kind:"candidate-mesh-cancel",id:review.id})}>Cancel candidate operation</button>}
		</div>
	</>;
}
