import { useEffect, useMemo, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { InterfacePreview, InterfaceRun } from "../../shared/interface-repair.ts";
import type { WorkflowReviewController } from "../workflow/SimulationWorkflowCard.tsx";

const colours:Record<string,[number,number,number]>={
	proved_gap_owner_mismatch:[202,100,43],
	proved_interface_owner_mismatch:[202,100,43],curved_approved_overlap_proved:[50,106,118],
	curved_positive_gap_proved:[28,131,101],planar_proved:[57,108,171],coverage_unresolved:[166,103,126],sampled_positive_gap:[52,149,217],sampled_overlap:[218,82,61],sampled_zero:[62,170,103],mixed:[216,163,54],unresolved:[151,115,168],air:[92,176,218],
};
export const groupNames:Record<string,string>={curved_positive_gap_proved:"Proved curved gap",curved_approved_overlap_proved:"Proved overlap with approved contact",proved_interface_owner_mismatch:"Proved area with wrong mesh owner",proved_gap_owner_mismatch:"Proved gap with wrong mesh owner",planar_proved:"Proved planar interface",coverage_unresolved:"Unresolved area",sampled_positive_gap:"Positive gap",sampled_overlap:"Overlap",sampled_zero:"Zero gap",mixed:"Mixed",unresolved:"Unresolved"};
export function interfaceColour(id:string,i:number) { return colours[id]??([[74,148,127],[221,138,83],[156,125,196]] as [number,number,number][])[i%3]; }
export function useInterfaceSurface(controller?:WorkflowReviewController) {
	const [surface,setSurface]=useState<{key:string;run:InterfaceRun;geometry:InterfacePreview}>();
	const [pending,setPending]=useState(false),[error,setError]=useState(""),[hidden,setHidden]=useState<string[]>([]);
	const key=JSON.stringify([controller?.project,controller?.taskId,controller?.view.modelReview?.identity,
		controller?.view.interfaceRepair?.runs.junction?.id,controller?.view.interfaceRepair?.runs.contacts?.id,controller?.view.candidateMesh?.meshSha256,controller?.view.engineeringInterfaceMesh?.meshSha256,controller?.view.currentReviewGrid?.selection?.meshSha256]);
	const current=useRef(key);current.current=key;
	const token=useRef(0);
	const hide=()=>{token.current++;setSurface(undefined);setPending(false);setError("");};
	useEffect(()=>{hide();},[key]);
	const display=surface?.key===key?surface:undefined;
	const payload=useMemo<ViewPayload|undefined>(()=> {
		if(!display)return;
		const patches=display.geometry.regions.flatMap((r,i)=>{
			if(hidden.includes(r.region))return [];
			const rgb=interfaceColour(r.region,i),colours=new Uint8Array(r.positions.length);
			for(let j=0;j<colours.length;j+=3)colours.set(rgb,j);
			return [{region:r.region,patch:r.region,regionKind:r.region==="air"?"fluid" as const:"solid" as const,role:"boundary" as const,
				positionsMm:Float32Array.from(r.positions),triangles:Uint32Array.from(r.indices),previewColors:colours,temperatureC:new Float32Array(0)}];
		});
		return {request:{runId:"local-interface:"+display.run.id,field:"T",display:"surface",markHotspot:false},bundle:{time:"",twoD:false,rangeC:[0,1],
			patches,preview:"geometry",previewNote:display.run.message},regionKinds:Object.fromEntries(patches.map(p=>[p.region,p.regionKind]))};
	},[display,hidden]);
	async function show(run:InterfaceRun) {
		if(!controller)return;
		const id=++token.current;setError("");setPending(true);
		try {
			const geometry=await window.thermal.previewInterfaceSurface({project:controller.project,taskId:controller.taskId},run.identity,run.id);
			if(id!==token.current||key!==current.current)return;
			setSurface({key,run,geometry});setHidden(geometry.regions.length>1&&run.proposal.operation==="junction"?["air"]:[]);
		} catch(e){if(id===token.current)setError(e instanceof Error?e.message:String(e));}
		finally{if(id===token.current)setPending(false);}
	}
	return {payload,pending,error,show,hide,run:display?.run,regions:display?.geometry.regions.map(r=>r.region)??[],hidden,
		toggle:(name:string)=>setHidden(old=>old.includes(name)?old.filter(v=>v!==name):[...old,name])};
}
