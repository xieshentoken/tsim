import { useState } from "react";
import { partitionGuidanceWindow, type PartitionGuidanceView } from "../../shared/partition-guidance.ts";
import type { InterfaceWindow } from "../../shared/interface-repair.ts";
import type { ViewBounds } from "../../shared/model-window.ts";
const number=(v:number)=>v.toLocaleString("en-US",{maximumFractionDigits:6});
const coordinate=(v:number[])=>v.map(number).join(", ");
export function PartitionFailureGuidance({data,sourceSha256,disabled,onChoose,onLocate}: {
	data?:PartitionGuidanceView;sourceSha256:string;disabled?:boolean;
	onChoose(window:InterfaceWindow):void;onLocate?(id:string,bounds:ViewBounds):void;
}) {
	if(!data||data.sourceSha256!==sourceSha256)return null;
	return <details className="partition-failure-guidance"><summary>Locate source partition volume changes</summary>
		<p>{data.message}</p>
		{data.status==="ready"&&<GuidanceSelection key={sourceSha256} data={data} disabled={disabled} onChoose={onChoose} onLocate={onLocate}/>}
	</details>;
}
function GuidanceSelection({data,disabled,onChoose,onLocate}: {data:PartitionGuidanceView;disabled?:boolean;onChoose(window:InterfaceWindow):void;onLocate?(id:string,bounds:ViewBounds):void}) {
	const rows=data.sources.flatMap((source,s)=>source.bodies.map((body,b)=>({id:`${s}:${b}`,source,body})));
	const [chosen,setChosen]=useState(rows[0]?.id??""),[neighbourIndex,setNeighbour]=useState(""),[windowIndex,setWindow]=useState(0);
	const selected=rows.find(row=>row.id===chosen)??rows[0];if(!selected)return null;
	const {body,source}=selected,other=body.neighbours[Number(neighbourIndex)];
	const window=neighbourIndex!==""?partitionGuidanceWindow(body,Number(neighbourIndex),windowIndex):undefined;
	const eligible=body.neighbours.map((n,i)=>({n,i})).filter(({n})=>n.region&&n.region!==body.region&&n.windows.length);
	return <div>
		<label>Source body with measured volume change<select value={selected.id} disabled={disabled} onChange={e=>{setChosen(e.target.value);setNeighbour("");setWindow(0);}}>
			{rows.map(row=><option key={row.id} value={row.id}>{row.body.region} · {row.body.cadName} · {number(row.body.relativeDifference*100)}%</option>)}
		</select></label>
		<p><strong>{body.region}</strong> · {body.cadName}<br/>{source.label} · {source.issueCount} recorded partition issues{source.omittedIssueCount?` · ${source.omittedIssueCount} omitted`:""}</p>
		<p>Source volume {number(body.sourceVolumeMm3)} mm³ → partition volume {number(body.partitionVolumeMm3)} mm³<br/>Signed difference {number(body.volumeDifferenceMm3)} mm³ ({number(body.relativeDifference*100)}%)</p>
		<p>Source bounds (mm) · [{coordinate(body.bodyBoundsMm.minMm)}] → [{coordinate(body.bodyBoundsMm.maxMm)}]</p>
		{onLocate&&<button type="button" onClick={()=>{const {minMm:a,maxMm:b}=body.bodyBoundsMm;onLocate(`partition-source-${body.sourceIndex}`,[a[0],b[0],a[1],b[1],a[2],b[2]]);}}>Locate source body bounds</button>}
		<label>Nearby assigned solid · bounding-box candidates<select value={neighbourIndex} disabled={disabled} onChange={e=>{setNeighbour(e.target.value);setWindow(0);}}>
			<option value="">Choose a body to inspect</option>{eligible.map(({n,i})=><option key={i} value={i}>{n.region} · {n.cadName}</option>)}
		</select></label>
		{neighbourIndex!==""&&other&&<><p>Bounding-box intersection (mm) · [{coordinate(other.boundsMm.minMm)}] → [{coordinate(other.boundsMm.maxMm)}]. This does not establish CAD contact.</p>
			<label>Inspection window<select value={windowIndex} disabled={disabled} onChange={e=>setWindow(Number(e.target.value))}>{other.windows.map((w,i)=><option key={i} value={i}>{i+1} · [{coordinate(w.minMm)}] → [{coordinate(w.maxMm)}]</option>)}</select></label>
			{other.omittedWindowCount>0&&<p>{other.omittedWindowCount} further windows were omitted. Enter another local box manually if needed.</p>}
		</>}
		<button type="button" disabled={disabled||!window} onClick={()=>{if(window)onChoose(window);}}>Fill region pair and inspection window</button>
		<p>Fills the editable local parameters. Run the chosen CAD or mesh measurement separately.</p>
	</div>;
}
