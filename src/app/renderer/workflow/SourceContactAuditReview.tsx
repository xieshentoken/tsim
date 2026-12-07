import type { CandidateMeshAction, CandidateMeshReview } from "../../shared/candidate-mesh.ts";

const labels:Record<string,string>={positive_normal_gap:"Positive gaps along inclined face normals",negative_normal_gap:"Overlaps along inclined face normals",zero_normal_gap:"Zero gaps along inclined face normals",positive_axial_gap:"Positive axial gaps",negative_axial_gap:"Negative axial gaps",zero_axial_gap:"Zero axial gaps",source_ray_ambiguous:"Ambiguous source rays",source_projection_missing:"Missing source projection",conflicting_source_assignment:"Conflicting source assignment",unsupported_native_polygon:"Unsupported native faces",unsupported_native_cell:"Unverified native adjacent cells"};
const number=(value:number|undefined)=>value===undefined?"Unknown":Number(value.toPrecision(7)).toString();

export function SourceContactAuditReview({review,disabled,onAction}:{review:CandidateMeshReview;disabled:boolean;onAction(action:CandidateMeshAction):void}) {
	const view=review.sourceContactAudit;
	const receipt=view?.receipt;
	const running=view?.status==="running";
	const nativeBusy=["generating","checking"].includes(review.status);
	return <section aria-label="Source contact audit">
		<h4>Source contact audit</h4>
		<p>Compare actual native solid-solid face centres with the named source CAD solids. Every positive gap and negative overlap remains a finding. This audit does not choose a thermal contact law.</p>
		<button disabled={disabled||nativeBusy||running||!review.meshSha256} onClick={()=>onAction({kind:"candidate-mesh-contact-audit",identity:review.identity,id:review.id})}>Audit source contacts</button>
		<button disabled={disabled||nativeBusy||running||!review.meshSha256} onClick={()=>onAction({kind:"candidate-mesh-load-contact-audit",identity:review.identity,id:review.id})}>Load source contact audit…</button>
		{running&&<button onClick={()=>onAction({kind:"candidate-mesh-contact-audit-cancel",id:review.id})}>Cancel source audit</button>}
		{view&&<p role="status">{view.status}: {view.message}</p>}
		{receipt&&<>
			<p>{receipt.coverage.auditedFaces.toLocaleString()}/{receipt.coverage.totalFaces.toLocaleString()} native solid-solid face centres audited · {receipt.coverage.complete?"complete face-centre coverage":"bounded sample; remaining faces unverified"} · {receipt.pairs.length} material pairs</p>
			<p>Raw signed gaps include numerical residues. {receipt.pairs.reduce((sum,pair)=>sum+(pair.belowToleranceNonzeroFaces??0),0).toLocaleString()} nonzero gap values are within the stated {receipt.numericalToleranceMm} mm OCCT numerical tolerance; these remain unresolved and establish neither contact nor physical overlap.</p>
			<p>Coverage counts attempts at native face centres. Missing projections, ambiguous rays and unsupported native geometry remain unverified.</p>
			<ul>{Object.keys({...labels,...receipt.categories}).map(category=><li key={category}>{labels[category]??category}: {(receipt.categories[category]??0).toLocaleString()}</li>)}</ul>
			<details><summary>Source IDs, signed directional gaps and conflicts</summary>
				<table><thead><tr><th>Source body IDs</th><th>Native regions</th><th>Faces audited / total</th><th>Ray gap range (mm)</th><th>Findings</th></tr></thead>
					<tbody>{receipt.pairs.map(pair=><tr key={pair.regions.join("/")}><td>{pair.bodyIds.join(" ↔ ")}</td><td>{pair.regions.join(" ↔ ")}</td><td>{pair.auditedFaces.toLocaleString()} / {pair.totalFaces.toLocaleString()}</td><td>{number(pair.minGapMm)} to {number(pair.maxGapMm)}</td><td>{Object.entries(pair.categories).map(([category,count])=>`${labels[category]??category}: ${count}`).join("; ")}</td></tr>)}</tbody>
				</table>
				{receipt.pairs.filter(pair=>Object.keys(pair.categories).some(category=>category!=="zero_axial_gap"&&category!=="zero_normal_gap")).map(pair=><details key={pair.regions.join("/")}><summary>{pair.regions.join(" ↔ ")} · source ray witnesses</summary><pre>{JSON.stringify(pair.witnesses,null,2)}</pre></details>)}
			</details>
			<details><summary>Audit coverage, accuracy and identity</summary>
				{receipt.limits.map((limit,index)=><p key={index}>{limit}</p>)}
				<p>Source SHA-256: <code>{receipt.sourceSha256}</code></p>
				<p>Native candidate SHA-256: <code>{receipt.candidateSha256}</code></p>
				<p>Regenerated source BREP SHA-256: <code>{receipt.sourceBrepSha256}</code></p>
				<p>Receipt: <code>{receipt.file}</code></p>
			</details>
		</>}
	</section>;
}
