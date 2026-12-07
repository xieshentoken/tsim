import type { ContactMappingPreview } from "../../app/shared/contact-mapping.ts";
import type { FaceContactResistance } from "../../spec/face-contact.ts";
import { faceContactValues } from "../../spec/face-contact.ts";
export interface PlanarContactProofReport {
	sourceSha256:string;candidateSha256:string;sourceBrepSha256:string;nativeGeometrySha256:string;
	faces:Array<{region:string;neighbour:string;face:number;neighbourFace:number;status:string;sourcePlaneGapMm?:number;m2KPerW?:number}>;
}
export function wholePlanarContactResistance(p:Pick<PlanarContactProofReport["faces"][number],"status"|"sourcePlaneGapMm"|"m2KPerW">):number|undefined {
	const eligible=(p.status==="planar_zero_contact_proved"&&p.sourcePlaneGapMm===0&&p.m2KPerW===0)||(p.status==="planar_approved_overlap_contact_proved"&&p.sourcePlaneGapMm!<0&&p.m2KPerW===0)||(p.status==="planar_positive_gap_proved"&&p.sourcePlaneGapMm!>0&&p.m2KPerW!>0);
	return eligible&&Number.isFinite(p.m2KPerW)?p.m2KPerW:undefined;
}
/** Only the full native patch and complete independent CAD area proofs can
 * produce an actual proposed solver map. Calling this never writes fields.
 */
export function attachPlanarContactProofs(preview:ContactMappingPreview,proof:PlanarContactProofReport,coverage:{completePatchFaces:number}) {
	if(preview.sourceSha256!==proof.sourceSha256||preview.candidateSha256!==proof.candidateSha256||preview.sourceBrepSha256!==proof.sourceBrepSha256||preview.nativeGeometrySha256!==proof.nativeGeometrySha256)throw new Error("Planar contact proof source or native identity changed.");
	if(proof.faces.length!==preview.faces.length)throw new Error("Planar contact proof face coverage differs.");
	const key=(r:string,n:string,f:number,g:number)=>JSON.stringify([r,n,f,g]);
	const proofs=new Map(proof.faces.map(f=>[key(f.region,f.neighbour,f.face,f.neighbourFace),f]));
	if(proofs.size!==proof.faces.length)throw new Error("Duplicate planar contact proof face.");
	const proposed:FaceContactResistance={kind:"faceContactResistance",sourceSha256:preview.sourceSha256,faces:[]};
	for(const face of preview.faces){
		const p=proofs.get(key(...face.regions,...face.faces));if(!p)throw new Error("A native face lacks matching planar proof.");
		face.planarProof={status:p.status,sourcePlaneGapMm:p.sourcePlaneGapMm,m2KPerW:p.m2KPerW};
		const resistance=wholePlanarContactResistance(p);
		if(resistance!==undefined&&face.pointsM)proposed.faces.push({verticesM:face.pointsM.map(p=>[p[0],p[1],p[2]] as [number,number,number]),m2KPerW:resistance});
	}
	if(preview.faces.length===coverage.completePatchFaces&&proposed.faces.length===coverage.completePatchFaces){
		faceContactValues(proposed);preview.proposedFaceContactResistance=proposed;
	}
	return preview;
}
