/** Join independently bounded jobs only after exact native inventory binding. */
import {createHash} from "node:crypto";
import type {ContactMappingPreview} from "../../app/shared/contact-mapping.ts";
import {attachCurvedContactProofs,curvedFaceStatus,type CurvedContactProofReport,type CurvedOverlapApproval} from "./curved-contact-map.ts";
type Face=CurvedContactProofReport["faces"][number];
type Piece=Face["pieces"][number];
type NativeRow={region:string;neighbour:string;face:number;neighbourFace:number;quadrature:{areaMm2:number;facets:Array<{index:number;areaMm2:number;vertices:number[][]}>}};
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const key=(f:{region:string;face:number})=>JSON.stringify([f.region,f.face]);
function triangle(vertices:number[][],path:string):number[][] {
	const mid=(a:number[],b:number[])=>a.map((v,i)=>(v+b[i])/2);
	for(const code of path){const [a,b,c]=vertices,ab=mid(a,b),bc=mid(b,c),ca=mid(c,a);vertices=[[a,ab,ca],[ab,b,bc],[ca,bc,c],[ab,bc,ca]][Number(code)];}
	return vertices;
}
export function mergeCurvedContactProofReports(preview:ContactMappingPreview,fullNativeFacesJson:string,batches:Array<{nativeFacesJson:string;report:CurvedContactProofReport}>,options:{approvedOverlap?:CurvedOverlapApproval}={}) {
	if(digest(fullNativeFacesJson)!==preview.nativeGeometrySha256||!batches.length)throw new Error("Curved batch merge does not bind the complete current native inventory.");
	const full=JSON.parse(fullNativeFacesJson) as NativeRow[],inventory=new Map(full.map(f=>[key(f),f])),grouped=new Map<string,Face[]>(),bodyCounts=new Set(batches.map(b=>b.report.sourceBodyCount).filter((n):n is number=>n!==undefined));
	if(bodyCounts.size>1)throw new Error("Curved batch source material inventory counts differ.");
	for(const batch of batches){
		const report=batch.report,rows=JSON.parse(batch.nativeFacesJson) as NativeRow[];
		if(digest(batch.nativeFacesJson)!==report.nativeGeometrySha256||rows.length!==report.faces.length)throw new Error("Curved batch geometry identity or coverage changed.");
		for(const field of ["sourceSha256","sourceBrepSha256","candidateSha256"] as const)if(report[field]!==preview[field])throw new Error("Curved batches belong to different source/native Cases.");
		for(const [i,row] of rows.entries()){
			const actual=inventory.get(key(row)),proof=report.faces[i];
			if(!actual||JSON.stringify(row)!==JSON.stringify(actual)||key(row)!==key(proof)||row.neighbour!==proof.neighbour||row.neighbourFace!==proof.neighbourFace)throw new Error("Curved batch is not an exact subset of this native geometry.");
			const subPreview=structuredClone(preview);subPreview.nativeGeometrySha256=report.nativeGeometrySha256;subPreview.faces=preview.faces.filter(f=>f.regions[0]===row.region&&f.faces[0]===row.face);
			attachCurvedContactProofs(subPreview,{...report,faces:[proof]},options);
			const values=grouped.get(key(row))??[];values.push(proof);grouped.set(key(row),values);
		}
	}
	const faces:Face[]=full.map(row=>{
		const versions=grouped.get(key(row));if(!versions)throw new Error("An actual native face has no completed bounded proof job.");
		const pieces:Piece[]=[];
		for(const facet of row.quadrature.facets){
			const leaves=versions.flatMap(v=>v.pieces.filter(p=>p.facet===facet.index));
			const proved=leaves.filter(p=>p.status!=="unresolved");
			for(const [i,a] of proved.entries())for(const b of proved.slice(i+1))if(a.status!==b.status&&(a.path.startsWith(b.path)||b.path.startsWith(a.path)))throw new Error("Positive and negative source certificates overlap on the same native subdomain.");
			function join(prefix:string):void {
				const proved=leaves.find(p=>p.path===prefix&&p.status!=="unresolved");if(proved){pieces.push(proved);return;}
				if(leaves.some(p=>p.path.startsWith(prefix)&&p.path.length>prefix.length)){for(const code of "0123")join(prefix+code);return;}
				let reasons=[...new Set(leaves.filter(p=>prefix.startsWith(p.path)).map(p=>p.reason??"Unresolved source geometry"))];
				const geometric=reasons.filter(reason=>!/^Bounded curved proof/.test(reason));if(geometric.length)reasons=geometric;
				if(!reasons.length)throw new Error("Curved batch union has an unexamined triangle.");
				pieces.push({facet:facet.index,path:prefix,status:"unresolved",verticesMm:triangle(facet.vertices,prefix),areaMm2:facet.areaMm2/4**prefix.length,reason:reasons.join(" | ")});
			}
			join("");
		}
		const provedPositiveAreaMm2=pieces.reduce((s,p)=>s+(p.status==="curved_positive_gap_proved"?p.areaMm2:0),0),provedApprovedOverlapAreaMm2=pieces.reduce((s,p)=>s+(p.status==="curved_approved_overlap_proved"?p.areaMm2:0),0),unresolvedAreaMm2=pieces.reduce((s,p)=>s+(p.status==="unresolved"?p.areaMm2:0),0);
		return {region:row.region,neighbour:row.neighbour,face:row.face,neighbourFace:row.neighbourFace,facetedAreaMm2:row.quadrature.areaMm2,status:curvedFaceStatus(provedPositiveAreaMm2,provedApprovedOverlapAreaMm2,unresolvedAreaMm2),provedPositiveAreaMm2,provedApprovedOverlapAreaMm2,unresolvedAreaMm2,pieces};
	});
	const merged:CurvedContactProofReport={schemaVersion:1,sourceSha256:preview.sourceSha256,sourceBrepSha256:preview.sourceBrepSha256,candidateSha256:preview.candidateSha256,nativeGeometrySha256:preview.nativeGeometrySha256,sourceBodyCount:[...bodyCounts][0],faces};
	attachCurvedContactProofs(preview,merged,options);return merged;
}
