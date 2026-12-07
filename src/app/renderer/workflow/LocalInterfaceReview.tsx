import { MaterialMeshEvidence } from "./MaterialMeshEvidence.tsx";
import { TransfiniteCellInputs } from "./TransfiniteCellInputs.tsx";
import { PartitionFailureGuidance } from "./PartitionFailureGuidance.tsx";
import { useId, useState } from "react";
import type { WorkflowReviewController } from "./SimulationWorkflowCard.tsx";
import { interfaceRegionOptions, validateInterfaceProposal, windowOf, type InterfaceOperation, type InterfaceProposal, type InterfaceWindow } from "../../shared/interface-repair.ts";
import { groupNames,interfaceColour, type useInterfaceSurface } from "../viewer/useInterfaceSurface.ts";
import type { ViewBounds } from "../../shared/model-window.ts";

const titles={junction:"Local junction repair",contacts:"Local contact mapping",refinement:"CAD boundary refinement"};
const commands={junction:"Build local repair candidate",contacts:"Map both sides of contact faces",refinement:"Apply refinement to mesh setup"};
const vec=(s:string):[number,number,number]=>{
	const a=s.trim().split(/[\s,]+/);
	if(a.length!==3||a.some(x=>!x||!Number.isFinite(Number(x))))throw new Error("Enter three finite coordinates for X, Y and Z.");
	return [Number(a[0]),Number(a[1]),Number(a[2])];
};
type Controls={controller:WorkflowReviewController;operation:InterfaceOperation;surface:ReturnType<typeof useInterfaceSurface>;reveal?:boolean;onSource?():void;onLocate?(id:string,bounds:ViewBounds):void};
export function LocalInterfaceReview(props:Controls) {
	const {controller,operation}=props,view=controller.view,proposal=view.interfaceRepair?.proposal;
	const init=proposal?.operation===operation?proposal:view.interfaceRepair?.runs[operation]?.proposal;
	return <WindowForm key={JSON.stringify([view.modelReview?.identity,operation,init])} {...props} initial={init}/>;
}
function WindowForm({controller,operation,surface,onLocate,onSource,initial,reveal}:Controls&{initial?:InterfaceProposal}) {
	const {view,onAction}=controller,review=view.modelReview!,run=view.interfaceRepair?.runs[operation];
	const selected=initial&&windowOf(initial),spec=view.setup?.spec??view.reviewSpec;
	const regionOptions = spec && interfaceRegionOptions(spec);
	const refinement = operation === "refinement";
	const selectable = refinement ? review.materialRegionIds ?? regionOptions?.materials : review.solidRegionIds ?? regionOptions?.solids;
	const regionLabel = refinement ? "region" : "solid";
	const [first,setFirst]=useState(selected?.regions[0]??""),[second,setSecond]=useState(selected?.regions[1]??"");
	const [lo,setLo]=useState(selected?.minMm.join(", ")??""),[hi,setHi]=useState(selected?.maxMm.join(", ")??"");
	const j=initial?.operation==="junction"?initial.parameters:undefined,r=initial?.operation==="refinement"?initial.parameters:undefined;
	const [owner,setOwner]=useState(j?.owner??""),[size,setSize]=useState(String(j?.meshSizeMm??r?.meshSizeMm??0.1));
	const [witness,setWitness]=useState(j?.witnesses.map(w=>[w.expectedRegion,...w.pointMm].join(" ")).join("\n")??"");
	const [partitionMethod,setPartitionMethod] = useState<"source-shells"|"fragment">(r?.partitionMethod??spec?.mesh.cadBoundaryRefinement?.partitionMethod??"fragment");
	const [repairSolids,setRepairSolids] = useState(r?.repairNativeSolids ?? spec?.mesh.cadBoundaryRefinement?.repairNativeSolids ?? false);
	const [thickness,setThickness]=useState(String(r?.transitionMm??20)),[volume,setVolume]=useState(String((r?.volumeTolerance??0.001)*100)),[area,setArea]=useState(String((r?.areaTolerance??0.001)*100));
	const [k,setK]=useState(initial?.operation==="contacts"&&initial.conductivityWPerMK!==undefined?String(initial.conductivityWPerMK):"");
	const [method,setMethod]=useState<"exact"|"transfinite"|"source-ray-cartesian"|"two-solid-source-ownership">(j?.transfiniteCells?"transfinite":j?.method??"exact");
	const [nativeBounds,setNativeBounds]=useState(j?.sourceProof?.method==="native-four-half-prism-enclosure");
	const [proofDepth,setProofDepth]=useState(j?.sourceProof?.maxDepth??1);
	const [layers,setLayers]=useState(j?.transfiniteCells??{normalAxis:0,tangential:18,solidNormal:10,fluidNormal:2});
	const [meshSource,setMeshSource]=useState<"review-grid"|"engineering-case">(view.engineeringInterfaceMesh?"engineering-case":"review-grid");
	const reviewGrid = view.currentReviewGrid?.status === "current" ? view.currentReviewGrid.candidate : view.candidateMesh;
	const mesh=meshSource==="engineering-case"?view.engineeringInterfaceMesh:reviewGrid?.status==="passed"?reviewGrid:undefined;
	const currentRun = operation !== "contacts" || (!!mesh && run?.candidateId === mesh.id && run?.meshSha256 === mesh.meshSha256);
	const [repairCurves,setRepairCurves] = useState(j?.repairSharedPcurves === true);
	const [gas,setGas]=useState(j?.subcellGasResistance===true);
	const [graft,setGraft]=useState(false);
	const [curved,setCurved]=useState(initial?.operation==="contacts" && initial.certifyCurvedFaces===true);
	const [detailedFace,setDetailedFace]=useState(initial?.operation==="contacts" && initial.detailedFace!==undefined ? String(initial.detailedFace):"");
	const faceListId=useId();
	const [ideal,setIdeal]=useState(initial?.operation==="contacts"&&initial.idealOverlap===true);
	const [error,setError]=useState("");
	const busy=Object.values(view.interfaceRepair?.runs??{}).some(s=>s.status==="running");
	const clearApprovals=()=>{setIdeal(false);setOwner("");setWitness("");setGraft(false);setRepairCurves(false);setDetailedFace("");};
	const load=(w:InterfaceWindow)=>{clearApprovals();setFirst(w.regions[0]);setSecond(w.regions[1]);setLo(w.minMm.join(", "));setHi(w.maxMm.join(", "));setError("");};
	const options=(extra:string)=>Array.from(new Set([...(selectable??[]),...(extra?[extra]:[])])).map(id=><option key={id}>{id}</option>);
	const getWindow=():InterfaceWindow=>({regions:[first,second],minMm:vec(lo),maxMm:vec(hi)});
	const reviewed = run?.proposal;
	const matchesContactInputs = (() => {
		if (reviewed?.operation !== "contacts") return false;
		try {
			const window = getWindow();
			const source = reviewed.parameters;
			return window.regions.every((id,i)=>id===source.regions[i])
				&& window.minMm.every((v,i)=>v===source.minMm[i]) && window.maxMm.every((v,i)=>v===source.maxMm[i])
				&& (reviewed.idealOverlap??false)===ideal && (reviewed.certifyCurvedFaces??false)===curved && reviewed.conductivityWPerMK===(k.trim()?Number(k):undefined)
				&& reviewed.detailedFace===(curved&&detailedFace.trim()?Number(detailedFace):undefined);
		} catch { return false; }
	})();
	function submit(){
		try{
			const window=getWindow();
			const p:InterfaceProposal=operation==="contacts"?{operation,parameters:window,idealOverlap:ideal,...(curved&&{certifyCurvedFaces:true,...(detailedFace.trim()&&{detailedFace:Number(detailedFace)})}),...(k.trim()&&{conductivityWPerMK:Number(k)})}:operation==="refinement"?
				{operation,parameters:{window,partitionMethod,...(partitionMethod==="source-shells" && {repairNativeSolids:repairSolids}),meshSizeMm:Number(size),transitionMm:Number(thickness),volumeTolerance:Number(volume)/100,areaTolerance:Number(area)/100}}:
				{operation,parameters:{window,owner,...(repairCurves && (method==="exact" || method==="transfinite") && {repairSharedPcurves:true}),method:method==="transfinite"?"exact":method,...(method==="two-solid-source-ownership"&&nativeBounds&&{sourceProof:{method:"native-four-half-prism-enclosure",maxDepth:proofDepth}}),...(method==="transfinite"&&{transfiniteCells:layers}),subcellGasResistance:method==="source-ray-cartesian"&&gas,meshSizeMm:Number(size),witnesses:witness.trim().split(/\n/).filter(Boolean).map(line=>{
					const [expectedRegion,...rest]=line.trim().split(/[\s,]+/);return {expectedRegion,pointMm:vec(rest.join(" "))};
				})}};
			validateInterfaceProposal(p);setError("");surface.hide();
			void onAction({kind:"local-interface-run",identity:review.identity,proposal:p,meshSource,candidateId:mesh?.id,junctionRunId:operation==="refinement"&&graft?view.interfaceRepair?.runs.junction?.id:undefined});
		}catch(e){setError(e instanceof Error?e.message:String(e));}
	}
	function locate(){
		try{const {minMm:a,maxMm:b}=getWindow();if(a.some((v,i)=>v>=b[i]))throw new Error("Enter an ordered box.");
			surface.hide();onLocate?.("local-interface-window",[a[0],b[0],a[1],b[1],a[2],b[2]]);setError("");
		}catch(e){setError(e instanceof Error?e.message:String(e));}
	}
	const disabled=controller.disabled||busy;
	return <details className="local-interface-review" open={reveal||initial?true:undefined}><summary>{titles[operation]}</summary>
		{operation==="refinement"&&view.setup&&view.execution?.fingerprint===view.setup.hash&&<MaterialMeshEvidence mesh={view.execution.mesh} sourceSha256={review.sourceSha256} onLocate={(id,b)=>{surface.hide();onLocate?.(id,b);}}/>}
		<PartitionFailureGuidance data={view.partitionGuidance} sourceSha256={review.sourceSha256} disabled={disabled} onChoose={load} onLocate={(id,b)=>{surface.hide();onLocate?.(id,b);}}/>
		
		<div className="local-interface-fields">
			<label>First {regionLabel} <select value={first} onChange={e=>{clearApprovals();setFirst(e.target.value);}}><option value="">Select {regionLabel}</option>{options(first)}</select></label>
			<label>Second {regionLabel} <select value={second} onChange={e=>{clearApprovals();setSecond(e.target.value);}}><option value="">Select {regionLabel}</option>{options(second)}</select></label>
			<label>Box minimum · XYZ (mm)<input value={lo} placeholder="X, Y, Z" onChange={e=>{clearApprovals();setLo(e.target.value);}}/></label>
			<label>Box maximum · XYZ (mm)<input value={hi} placeholder="X, Y, Z" onChange={e=>{clearApprovals();setHi(e.target.value);}}/></label>
			{operation!=="contacts"&&!(operation==="junction"&&method==="transfinite")&&<label>Local cell size (mm)<input type="number" step="any" value={size} onChange={e=>setSize(e.target.value)}/></label>}
			{operation==="junction"&&<label>Solid retaining the overlap<select value={owner} onChange={e=>setOwner(e.target.value)}><option value="">Choose owner</option>{[...new Set([first,second].filter(Boolean))].map(x=><option key={x}>{x}</option>)}</select></label>}
			{operation==="contacts"&&<label>Mesh to inspect<select value={meshSource} onChange={e=>{setMeshSource(e.target.value as typeof meshSource);setIdeal(false);surface.hide();}}><option value="review-grid">Checked review grid</option><option value="engineering-case" disabled={!view.engineeringInterfaceMesh}>Accepted engineering mesh</option></select></label>}
			{operation==="contacts"&&<label>Gap conductivity (W/m·K, optional)<input type="number" step="any" value={k} onChange={e=>setK(e.target.value)}/></label>}
			{operation==="refinement"&&<><label>Assembly partition<select value={partitionMethod} onChange={e=>setPartitionMethod(e.target.value as typeof partitionMethod)}>
				<option value="fragment">General CAD fragment</option>
				<option value="source-shells" disabled={spec?.fluidDomain?.kind!=="enclosure"}>Preserve source shells in enclosure</option>
			</select></label><label>Transition thickness (mm)<input type="number" step="any" value={thickness} onChange={e=>setThickness(e.target.value)}/></label>
				<label>Volume tolerance (%)<input type="number" step="any" value={volume} onChange={e=>setVolume(e.target.value)}/></label>
				<label>Interface area tolerance (%)<input type="number" step="any" value={area} onChange={e=>setArea(e.target.value)}/></label></>}
		</div>
		{refinement && partitionMethod==="source-shells" && <label><input type="checkbox" checked={repairSolids} onChange={e=>setRepairSolids(e.target.checked)}/>Repair invalid source solids before partition</label>}
		
		{operation==="junction"&&<label>Local reconstruction method<select value={method} onChange={e=>setMethod(e.target.value as typeof method)}><option value="exact">Exact CAD partition</option><option value="transfinite">Hexahedral layers on six-sided CAD volumes</option><option value="source-ray-cartesian">Compare sampled Cartesian meshes</option><option value="two-solid-source-ownership">Trim overlap between two solids</option></select></label>}
		{operation==="junction"&&method==="two-solid-source-ownership"&&<div className="local-interface-fields">
			<label>Source geometry check<select value={nativeBounds?"solid":"surface"} onChange={e=>setNativeBounds(e.target.value==="solid")}>
				<option value="surface">Trimmed surface graphs</option><option value="solid">Native solid volume bounds</option>
			</select></label>
			{nativeBounds&&<label>Subdivision depth<select value={proofDepth} onChange={e=>setProofDepth(Number(e.target.value))}>
				{[0,1,2,3].map(level=><option key={level} value={level}>{level}</option>)}
			</select></label>}
		</div>}
		{operation==="junction"&&(method==="exact"||method==="transfinite")&&<label><input type="checkbox" checked={repairCurves} onChange={e=>setRepairCurves(e.target.checked)}/>Repair trim curves on shared edges while preserving 3D geometry</label>}
		{operation==="junction"&&method==="transfinite"&&<TransfiniteCellInputs value={layers} onChange={setLayers}/>}
		{operation==="refinement"&&view.interfaceRepair?.runs.junction?.graftAvailable&&<label><input type="checkbox" checked={graft} onChange={e=>{const checked=e.target.checked;const source=view.interfaceRepair?.runs.junction?.proposal;if(checked&&source?.operation==="junction")load(source.parameters.window);setGraft(checked);}}/>Include verified local CAD revision in the whole mesh</label>}
		{operation==="junction"&&method==="source-ray-cartesian"&&<label><input type="checkbox" checked={gas} onChange={e=>setGas(e.target.checked)}/>Compare heat flow with subcell air-gap resistance (local diagnostic)</label>}
		{operation==="junction"&&<label>{method==="two-solid-source-ownership"?"Air-gap witnesses outside the repair window":"Source witnesses"} · region and XYZ (mm), one per line<textarea rows={3} value={witness} placeholder="air  X  Y  Z" onChange={e=>setWitness(e.target.value)}/></label>}
		{operation==="contacts"&&<label><input type="checkbox" checked={curved} onChange={e=>setCurved(e.target.checked)}/>Check curved face coverage and show unresolved areas</label>}
		{operation==="contacts"&&curved&&<label>Detailed check of one face in {first} (optional)<input type="number" min="0" step="1" list={faceListId} placeholder="Native face ID" value={detailedFace} onChange={e=>setDetailedFace(e.target.value)}/>
			<datalist id={faceListId}>{currentRun&&reviewed?.operation==="contacts"&&reviewed.parameters.regions[0]===first&&run?.mappedFaces?.map(f=><option value={f.id} key={f.id}>{groupNames[f.classification]??f.classification}</option>)}</datalist></label>}
		{operation==="contacts"&&<label><input type="checkbox" checked={ideal} onChange={e=>setIdeal(e.target.checked)}/>Treat proved overlap as ideal contact</label>}
		{operation==="refinement"&&spec?.mesh.cadBoundaryRefinement&&<p>Current plan · {spec.mesh.cadBoundaryRefinement.scopes.length} CAD refinement windows · {spec.mesh.junctionRepairs?.length??0} local CAD revisions</p>}
		{operation==="refinement"&&<p>Applies this window to the Gmsh mesh plan. Review the updated setup before generating the whole assembly.</p>}
		<button disabled={!lo||!hi} onClick={locate}>Locate window in STEP</button>
		<button disabled={disabled||operation==="contacts"&&!mesh} onClick={submit}>{commands[operation]}</button>
		{operation==="contacts"&&!mesh&&<p>Select and strictly check a candidate mesh to map its faces.</p>}
		{run&&<><p role="status"><strong>{run.status}</strong> · {run.message}</p>
			{run.meshSha256 && <p>{windowOf(run.proposal).regions.join(" ↔ ")} · Mapped mesh · {run.meshSource === "engineering-case" ? "Engineering case" : "Review grid"} · <code>{run.meshSha256.slice(0,12)}</code>{currentRun ? "" : " · select this mesh or repeat mapping"}</p>}
			{run.counts&&<p>{Object.entries(run.counts).map(([key,value])=>(groupNames[key]??key)+" "+value).join(" · ")}</p>}
			{run.details?.length? <ul>{run.details.map((line,i)=><li key={i}>{line}</li>)}</ul>:null}
			{run.status==="running"&&<button onClick={()=>void onAction({kind:"local-interface-cancel",identity:review.identity,id:run.id})}>Cancel local operation</button>}
			{run.canPreview&&currentRun&&<button disabled={surface.pending} onClick={()=>void surface.show(run)}>Show {operation==="junction"?"local candidate":"mapped faces"}</button>}
			{run.confirmable&&currentRun&&<button disabled={disabled||!matchesContactInputs} onClick={()=>void onAction({kind:"local-interface-apply-contact",identity:review.identity,id:run.id})}>Apply verified face resistance to setup</button>}
			{run.receiptFile&&<details><summary>Evidence file</summary><code>{run.receiptFile}</code></details>}
		</>}
		{surface.run?.id===run?.id&&surface.run&&<div>{surface.regions.map((name,i)=><label key={name}><input type="checkbox" checked={!surface.hidden.includes(name)} onChange={()=>surface.toggle(name)}/><span style={{color:"rgb("+interfaceColour(name,i).join(",")+")"}}>■</span> {groupNames[name]??name}</label>)}<button onClick={onSource??surface.hide}>Return to source STEP</button></div>}
		{(error||surface.error)&&<p role="alert">{error||surface.error}</p>}
	</details>;
}
