import type { ContactMappingPreview } from "../../app/shared/contact-mapping.ts";
import { contactFacetQuadrature } from "../foam/contact-facet-quadrature.ts";
import {faceContactValues} from "../../spec/face-contact.ts";
import {wholePlanarContactResistance} from "./planar-contact-map.ts";

export interface CurvedOverlapApproval {policy:"idealContact";sourceSha256:string;regions:[string,string]}
export interface CurvedSourceProof {
	status:string;sourceRegions?:string[];approvedIdealContact?:CurvedOverlapApproval;nativeNormalTubeBetweenOwnerCentres?:boolean;
	nativeExact?:{finitePatchesPassed:boolean;completeOriginalFacesPassed:boolean[]};
	allSourceBoundaryExclusion?:{passed:boolean;sourceMaterialDomainComplete?:boolean;completeNativeOwnerCentreTubeChecked?:boolean;consideredBodies?:number;ownerBodyIndices?:number[];ownerSeedState?:string;thirdBodySeedState?:string};
	integral?:{exactFootprintAreaClosed:boolean;unresolvedAreaMm2:number;directedGapBoundsMm:number[];conductanceBoundsWPerK?:number[];overlapVolumeBoundsMm3?:number[]};
}
export interface CurvedContactPiece {facet:number;path:string;status:string;areaMm2:number;verticesMm:number[][];reason?:string;proof?:CurvedSourceProof}
export interface CurvedContactFaceProof {region:string;neighbour:string;face:number;neighbourFace:number;status:string;facetedAreaMm2:number;provedPositiveAreaMm2:number;provedApprovedOverlapAreaMm2?:number;unresolvedAreaMm2:number;pieces:CurvedContactPiece[]}

export interface CurvedContactProofReport {
	schemaVersion:1;sourceSha256:string;sourceBrepSha256:string;candidateSha256:string;nativeGeometrySha256:string;
	sourceBodyCount?:number;faces:CurvedContactFaceProof[];
}
const close=(a:number,b:number)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=1e-11*Math.max(1,Math.abs(a),Math.abs(b));
const positiveInterval=(values:unknown):values is [number,number]=>Array.isArray(values)&&values.length===2&&values.every(Number.isFinite)&&values[0]>0&&values[1]>=values[0];
const negativeInterval=(values:unknown):values is [number,number]=>Array.isArray(values)&&values.length===2&&values.every(Number.isFinite)&&values[0]<=values[1]&&values[1]<0;
const samePair=(a:string[],b:string[])=>a.length===2&&b.length===2&&JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
export function curvedFaceStatus(positive:number,negative:number,unresolved:number) {
	return unresolved>0?(positive+negative>0?"partial_curved_coverage":"unresolved"):positive>0&&negative>0?"curved_mixed_gap_overlap_proved":negative>0?"curved_approved_overlap_proved":"curved_positive_gap_proved";
}
const midpoint=(a:number[],b:number[])=>a.map((v,i)=>(v+b[i])/2);
function triangleAt(vertices:number[][],path:string):number[][] {
	for(const code of path){const [a,b,c]=vertices,ab=midpoint(a,b),bc=midpoint(b,c),ca=midpoint(c,a);vertices=[[a,ab,ca],[ab,b,bc],[ca,bc,c],[ab,bc,ca]][Number(code)];}
	return vertices;
}
function completeTree(paths:Set<string>,prefix=""):boolean {
	if(paths.has(prefix))return ![...paths].some(p=>p!==prefix&&p.startsWith(prefix));
	return [...paths].some(p=>p.startsWith(prefix))&&[0,1,2,3].every(i=>completeTree(paths,prefix+i));
}

/** Consume whole-area evidence only after identity and actual subdivision close. */
export function attachCurvedContactProofs(preview:ContactMappingPreview,report:CurvedContactProofReport,options:{approvedOverlap?:CurvedOverlapApproval;completePatchFaces?:number}={}) {
	if(preview.faces.some(face=>face.curvedProof?.wholeFaceApprovedIdealContactM2KPerW===0))delete preview.proposedFaceContactResistance;
	for(const field of ["sourceSha256","sourceBrepSha256","candidateSha256","nativeGeometrySha256"] as const)if(report[field]!==preview[field])throw new Error(`Curved contact ${field} differs from the actual mapping.`);
	if(report.faces.length!==preview.faces.length)throw new Error("Curved native face inventory differs.");
	for(const [index,face] of preview.faces.entries()){
		const proof=report.faces[index];
		if(proof.region!==face.regions[0]||proof.neighbour!==face.regions[1]||proof.face!==face.faces[0]||proof.neighbourFace!==face.faces[1]||!close(proof.facetedAreaMm2,face.facetedAreaMm2))throw new Error("Curved reciprocal face or area differs.");
		const vector=[0,0,0];for(const [i,a] of face.pointsMm.entries()){const b=face.pointsMm[(i+1)%face.pointsMm.length];vector[0]+=(a[1]*b[2]-a[2]*b[1])/2;vector[1]+=(a[2]*b[0]-a[0]*b[2])/2;vector[2]+=(a[0]*b[1]-a[1]*b[0])/2;}
		const quadrature=contactFacetQuadrature(face.pointsMm,vector),paths=new Map<number,Set<string>>();let passed=0,negative=0,unresolved=0;
		for(const piece of proof.pieces){
			if(!Number.isSafeInteger(piece.facet)||!quadrature.facets[piece.facet]||!/^[0-3]{0,3}$/.test(piece.path))throw new Error("Invalid curved native subdivision path.");
			const facet=quadrature.facets[piece.facet],expected=triangleAt(facet.vertices,piece.path),seen=paths.get(piece.facet)??new Set<string>();
			if(seen.has(piece.path)||!close(piece.areaMm2,facet.areaMm2/4**piece.path.length)||piece.verticesMm.length!==3||piece.verticesMm.some((p,i)=>p.length!==3||p.some((v,d)=>!close(v,expected[i][d]))))throw new Error("Curved native triangle differs from its declared complete subdivision.");
			seen.add(piece.path);paths.set(piece.facet,seen);
			if(piece.status==="curved_positive_gap_proved"||piece.status==="curved_approved_overlap_proved"){
				const p=piece.proof,g=p?.integral;
				const exact=p?.nativeExact;
				const exactValid=exact?.finitePatchesPassed===true&&Array.isArray(exact.completeOriginalFacesPassed)&&exact.completeOriginalFacesPassed.length===2&&exact.completeOriginalFacesPassed.every(v=>typeof v==="boolean");
				if(!exactValid||p?.allSourceBoundaryExclusion?.passed!==true||g?.exactFootprintAreaClosed!==true||g.unresolvedAreaMm2!==0)throw new Error("Curved coverage lacks a finite exact-native/source/trim/tube/integral certificate.");
				if(piece.status==="curved_positive_gap_proved"){
					if(p.status!=="certified-positive-source-patch"||!positiveInterval(g.directedGapBoundsMm)||!positiveInterval(g.conductanceBoundsWPerK))throw new Error("Curved positive source intervals are incomplete.");
					passed+=piece.areaMm2;
				}else{
					const approval=options.approvedOverlap,record=p.approvedIdealContact,material=p.allSourceBoundaryExclusion,owners=material.ownerBodyIndices;
					if(!approval||approval.policy!=="idealContact"||approval.sourceSha256!==preview.sourceSha256||!samePair(approval.regions,face.regions)||record?.policy!=="idealContact"||record.sourceSha256!==approval.sourceSha256||!samePair(record.regions,face.regions)||!p.sourceRegions||JSON.stringify(p.sourceRegions)!==JSON.stringify(face.regions))throw new Error("Curved overlap lacks explicit source/region-bound ideal-contact approval.");
					if(p.status!=="certified-negative-source-patch"||p.nativeNormalTubeBetweenOwnerCentres!==true||!negativeInterval(g.directedGapBoundsMm)||!positiveInterval(g.overlapVolumeBoundsMm3)||material.sourceMaterialDomainComplete!==true||material.completeNativeOwnerCentreTubeChecked!==true||material.ownerSeedState!=="IN"||material.thirdBodySeedState!=="OUT"||!Number.isSafeInteger(report.sourceBodyCount)||(report.sourceBodyCount??0)<2||material.consideredBodies!==report.sourceBodyCount||!owners||owners.length!==2||owners[0]===owners[1]||owners.some(v=>!Number.isSafeInteger(v)||v<0||v>=report.sourceBodyCount!))throw new Error("Curved overlap lacks complete two-owner material and third-body exclusion on its native normal tube.");
					negative+=piece.areaMm2;
				}
			}else if(piece.status==="unresolved")unresolved+=piece.areaMm2;
			else throw new Error("Unknown curved piece classification.");
		}
		if(paths.size!==quadrature.facets.length||[...paths.values()].some(p=>!completeTree(p))||!close(passed,proof.provedPositiveAreaMm2)||!close(negative,proof.provedApprovedOverlapAreaMm2??0)||!close(unresolved,proof.unresolvedAreaMm2)||!close(passed+negative+unresolved,face.facetedAreaMm2))throw new Error("Curved native subdomain coverage is incomplete or duplicated.");
		if(proof.status!==curvedFaceStatus(passed,negative,unresolved))throw new Error("Curved face classification disagrees with proved area coverage.");
		face.curvedProof={status:proof.status,nativeOwnerSamplesAgree:!face.blockedReasons.includes("source_owner_mismatch"),provedPositiveAreaMm2:passed,provedApprovedOverlapAreaMm2:negative,unresolvedAreaMm2:unresolved,pieces:proof.pieces.map(p=>({facet:p.facet,path:p.path,status:p.status,areaMm2:p.areaMm2,verticesMm:p.verticesMm,reason:p.reason,gapBoundsMm:p.proof?.integral?.directedGapBoundsMm,conductanceBoundsWPerK:p.proof?.integral?.conductanceBoundsWPerK,overlapVolumeBoundsMm3:p.proof?.integral?.overlapVolumeBoundsMm3}))};
		if(passed+negative>0)face.curvedProof.completeSourceFacesExactValid=proof.pieces.filter(p=>p.status!=="unresolved").every(p=>p.proof!.nativeExact!.completeOriginalFacesPassed.every(Boolean));
		if(negative>0&&passed===0&&unresolved===0&&face.curvedProof.nativeOwnerSamplesAgree)face.curvedProof.wholeFaceApprovedIdealContactM2KPerW=0;
	}
	const planar=(face:ContactMappingPreview["faces"][number])=>["planar_zero_contact_proved","planar_positive_gap_proved","planar_approved_overlap_contact_proved"].includes(face.planarProof?.status??"");
	preview.curvedAreaCoverage={
		fullyCurvedProvedFaces:preview.faces.filter(f=>f.curvedProof?.unresolvedAreaMm2===0).length,
		fullyApprovedOverlapFaces:preview.faces.filter(f=>f.curvedProof?.wholeFaceApprovedIdealContactM2KPerW===0).length,
		provedPositiveAreaMm2:preview.faces.reduce((s,f)=>s+f.curvedProof!.provedPositiveAreaMm2,0),
		provedApprovedOverlapAreaMm2:preview.faces.reduce((s,f)=>s+(f.curvedProof!.provedApprovedOverlapAreaMm2??0),0),
		unresolvedAreaMm2:preview.faces.reduce((s,f)=>s+f.curvedProof!.unresolvedAreaMm2,0),
		nativeOwnerCompatibleApprovedOverlapAreaMm2:preview.faces.reduce((s,f)=>s+(f.curvedProof!.nativeOwnerSamplesAgree?(f.curvedProof!.provedApprovedOverlapAreaMm2??0):0),0),
		nativeOwnerMismatchApprovedOverlapAreaMm2:preview.faces.reduce((s,f)=>s+(f.curvedProof!.nativeOwnerSamplesAgree?0:(f.curvedProof!.provedApprovedOverlapAreaMm2??0)),0),
		nativeOwnerCompatibleProvedAreaMm2:preview.faces.reduce((s,f)=>s+(f.curvedProof!.nativeOwnerSamplesAgree?f.curvedProof!.provedPositiveAreaMm2+(f.curvedProof!.provedApprovedOverlapAreaMm2??0):0),0),
		nativeOwnerMismatchProvedAreaMm2:preview.faces.reduce((s,f)=>s+(f.curvedProof!.nativeOwnerSamplesAgree?0:f.curvedProof!.provedPositiveAreaMm2+(f.curvedProof!.provedApprovedOverlapAreaMm2??0)),0),
		combinedWithPlanarProvedAreaMm2:preview.faces.reduce((s,f)=>s+(planar(f)?f.facetedAreaMm2:f.curvedProof!.provedPositiveAreaMm2+(f.curvedProof!.provedApprovedOverlapAreaMm2??0)),0),
		combinedUnresolvedAreaMm2:preview.faces.reduce((s,f)=>s+(planar(f)?0:f.curvedProof!.unresolvedAreaMm2),0),
		physicalAdoption:false,
	};
	// Never average mixed source signs within an original native face. A new
	// overlap map is available only for a complete accepted engineering patch.
	if(options.approvedOverlap&&preview.meshIdentity?.kind==="engineering-case"&&preview.faces.length===options.completePatchFaces&&preview.faces.some(f=>f.curvedProof?.wholeFaceApprovedIdealContactM2KPerW===0)){
		const faces=preview.faces.flatMap(face=>{
			const plane=face.planarProof,overlap=face.curvedProof?.wholeFaceApprovedIdealContactM2KPerW===0;
			const m2KPerW=overlap?0:plane?wholePlanarContactResistance(plane):undefined;
			return m2KPerW!==undefined&&Number.isFinite(m2KPerW)&&m2KPerW>=0&&face.pointsM?[{verticesM:face.pointsM.map(p=>[p[0],p[1],p[2]] as [number,number,number]),m2KPerW}]:[];
		});
		if(faces.length===options.completePatchFaces){const proposed={kind:"faceContactResistance" as const,sourceSha256:preview.sourceSha256,faces};faceContactValues(proposed);preview.proposedFaceContactResistance=proposed;}
	}
}
