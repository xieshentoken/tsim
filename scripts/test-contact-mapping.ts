import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import type {CurvedContactProofReport} from "../src/engine/cad/curved-contact-map.ts";
import { buildContactMappingPreview, type MappingNativeFace, type MappingProbeReport, type MappingVoidReport } from "../src/engine/cad/contact-mapping.ts";
import { contactFacetQuadrature } from "../src/engine/foam/contact-facet-quadrature.ts";
const vertices=[[0,0,0],[1,0,0],[1,1,0],[0,1,0]];
const hashes={sourceSha256:"1".repeat(64),sourceBrepSha256:"2".repeat(64),candidateSha256:"3".repeat(64),nativeGeometrySha256:"4".repeat(64)};
const nativeFaces:MappingNativeFace[]=[{region:"a",face:4,ownerCell:0,pointsMm:vertices,cellCentreMm:[.5,.5,-1],cellVolumeMm3:1,areaVectorMm2:[0,0,1]},{region:"b",face:7,ownerCell:1,pointsMm:structuredClone(vertices.toReversed()),cellCentreMm:[.5,.5,1],cellVolumeMm3:1,areaVectorMm2:[0,0,-1]}];
nativeFaces.forEach(f=>f.pointsM=f.pointsMm.map(p=>p.map(v=>v*.001)));
const q=contactFacetQuadrature(vertices,[0,0,1]);
const probes:MappingProbeReport={...hashes,numericalToleranceMm:1e-7,faces:[{region:"a",neighbour:"b",face:4,neighbourFace:7,actualSourceOwnershipAgrees:true,probes:q.facets.flatMap(f=>f.samples.map(s=>({...s,facet:f.index,category:"positive_normal_gap",sourceGapMm:.1})))}]};
const voids:MappingVoidReport={...hashes,segments:probes.faces[0].probes.map((p,i)=>({regions:["a","b"],face:4,neighbourFace:7,probe:i,status:"source_free_open_segment",sourceGapMm:p.sourceGapMm!}))};
const input={nativeFaces,probes,voids,expectedSourceSha256:hashes.sourceSha256,expectedCandidateSha256:hashes.candidateSha256,conductivityWPerMK:.025};
const result=buildContactMappingPreview(input);
assert.equal(result.faces[0].classification,"sampled_positive_gap");
assert.equal(result.coverage.sourceAreaCoverageCertified,false);
assert.equal(result.physicalAdoption,false);
assert(Math.abs(result.faces[0].continuumDiagnostic!.sampledConductanceWPerK-.00025)<1e-15);
assert(Math.abs(result.faces[0].continuumDiagnostic!.sampledAreaResistanceM2KPerW-.004)<1e-15);
for(const [mutate,pattern] of [
 [(x:typeof input)=>{x.expectedCandidateSha256="9".repeat(64);},/identity/],
 [(x:typeof input)=>{x.nativeFaces[1].pointsMm[0][0]+=.0001;},/cycles/],
 [(x:typeof input)=>{x.nativeFaces[1].areaVectorMm2=[0,0,1];},/orientations/],
 [(x:typeof input)=>{x.probes.faces[0].probes.pop();},/inventory/],
 [(x:typeof input)=>{x.probes.faces[0].probes.reverse();},/order/],
 [(x:typeof input)=>{x.probes.faces[0].probes[0].weightMm2*=2;},/area/],
 [(x:typeof input)=>{x.voids.segments.pop();},/missing/],
 [(x:typeof input)=>{x.nativeFaces.push(x.nativeFaces[0]);},/Duplicate/],
] as const){const copy=structuredClone(input);mutate(copy);assert.throws(()=>buildContactMappingPreview(copy),pattern);}
const occupied=structuredClone(input);occupied.voids.segments[0].status="occupied_by_source";
assert.equal(buildContactMappingPreview(occupied).faces[0].continuumDiagnostic,undefined);
const mismatch=structuredClone(input);mismatch.probes.faces[0].actualSourceOwnershipAgrees=false;
assert.equal(buildContactMappingPreview(mismatch).faces[0].continuumDiagnostic,undefined);
for(const category of ["zero_normal_gap","negative_normal_gap","unresolved_numerical_sign"]){
 const changed=structuredClone(input);changed.voids.segments=[];
 changed.probes.faces[0].probes.forEach(p=>{p.category=category;p.sourceGapMm=category.startsWith("zero")?0:category.startsWith("negative")?-.1:1e-8;});
 const mapped=buildContactMappingPreview(changed);assert.equal(mapped.faces[0].continuumDiagnostic,undefined);assert.equal(mapped.physicalAdoption,false);
}
console.log("Source-native mapping: reciprocal faces, node/area coverage, analytic continuum diagnostic, occupied source, stale/missing/duplicate evidence fail closed.");
const {attachCurvedContactProofs}=await import("../src/engine/cad/curved-contact-map.ts");
const curved={schemaVersion:1 as const,...hashes,faces:[{region:"a",neighbour:"b",face:4,neighbourFace:7,status:"partial_curved_coverage",facetedAreaMm2:1,provedPositiveAreaMm2:q.facets[0].areaMm2,unresolvedAreaMm2:1-q.facets[0].areaMm2,pieces:q.facets.map((f,i)=>({facet:f.index,path:"",status:i?"unresolved":"curved_positive_gap_proved",areaMm2:f.areaMm2,verticesMm:f.vertices,proof:i?undefined:{status:"certified-positive-source-patch",nativeExact:{finitePatchesPassed:true,completeOriginalFacesPassed:[true,true]},allSourceBoundaryExclusion:{passed:true},integral:{exactFootprintAreaClosed:true,unresolvedAreaMm2:0,directedGapBoundsMm:[.09,.11],conductanceBoundsWPerK:[.001,.002]}}}))}]};
const curvedPreview=buildContactMappingPreview(input);attachCurvedContactProofs(curvedPreview,curved);
assert.equal(curvedPreview.faces[0].curvedProof!.provedPositiveAreaMm2,q.facets[0].areaMm2);
assert.equal(curvedPreview.proposedFaceContactResistance,undefined);
for(const mutate of [
 (x:typeof curved)=>{x.nativeGeometrySha256="9".repeat(64);},
 (x:typeof curved)=>{x.faces[0].pieces.pop();},
 (x:typeof curved)=>{x.faces[0].pieces.push(x.faces[0].pieces[0]);},
 (x:typeof curved)=>{x.faces[0].pieces[0].verticesMm[0][0]+=.01;},
 (x:typeof curved)=>{x.faces[0].pieces[0].proof!.integral.exactFootprintAreaClosed=false;},
 (x:typeof curved)=>{x.faces[0].pieces[0].proof!.nativeExact.finitePatchesPassed=false;},
]){const changed=structuredClone(curved);mutate(changed);assert.throws(()=>attachCurvedContactProofs(buildContactMappingPreview(input),changed));}
const finiteOnly=structuredClone(curved);finiteOnly.faces[0].pieces[0].proof!.nativeExact.completeOriginalFacesPassed=[false,false];
const finiteOnlyPreview=buildContactMappingPreview(input);attachCurvedContactProofs(finiteOnlyPreview,finiteOnly);
assert.equal(finiteOnlyPreview.faces[0].curvedProof!.completeSourceFacesExactValid,false);
assert.equal(finiteOnlyPreview.proposedFaceContactResistance,undefined);
const {mergeCurvedContactProofReports}=await import("../src/engine/cad/merge-curved-contact-map.ts");
const nativeJson=JSON.stringify([{region:"a",neighbour:"b",face:4,neighbourFace:7,quadrature:q}]),nativeHash=createHash("sha256").update(nativeJson).digest("hex");
const firstBatch={...structuredClone(curved),nativeGeometrySha256:nativeHash},secondBatch=structuredClone(firstBatch);
const originalPiece=secondBatch.faces[0].pieces[1],[ta,tb,tc]=originalPiece.verticesMm;
const mid=(a:number[],b:number[])=>a.map((v,i)=>(v+b[i])/2),ab=mid(ta,tb),bc=mid(tb,tc),ca=mid(tc,ta);
secondBatch.faces[0].pieces=secondBatch.faces[0].pieces.flatMap(p=>p.facet!==1?[{...p,status:"unresolved",proof:undefined}]:[[ta,ab,ca],[ab,tb,bc],[ca,bc,tc],[ab,bc,ca]].map((vertices,i)=>({...p,path:String(i),verticesMm:vertices,areaMm2:p.areaMm2/4,status:i?"unresolved":"curved_positive_gap_proved",proof:i?undefined:firstBatch.faces[0].pieces[0].proof})));
secondBatch.faces[0].provedPositiveAreaMm2=q.facets[1].areaMm2/4;secondBatch.faces[0].unresolvedAreaMm2=1-secondBatch.faces[0].provedPositiveAreaMm2;
const joinedPreview=buildContactMappingPreview(input);joinedPreview.nativeGeometrySha256=nativeHash;
mergeCurvedContactProofReports(joinedPreview,nativeJson,[{nativeFacesJson:nativeJson,report:firstBatch},{nativeFacesJson:nativeJson,report:secondBatch}]);
assert.equal(joinedPreview.curvedAreaCoverage!.provedPositiveAreaMm2,q.facets[0].areaMm2+q.facets[1].areaMm2/4);
assert.equal(joinedPreview.proposedFaceContactResistance,undefined);
assert.throws(()=>mergeCurvedContactProofReports(joinedPreview,nativeJson,[{nativeFacesJson:nativeJson,report:{...firstBatch,candidateSha256:"9".repeat(64)}}]),/different/);
const approval={policy:"idealContact" as const,sourceSha256:hashes.sourceSha256,regions:["a","b"] as [string,string]};
const negativeReport={...hashes,schemaVersion:1 as const,sourceBodyCount:2,faces:[{region:"a",neighbour:"b",face:4,neighbourFace:7,status:"curved_approved_overlap_proved",facetedAreaMm2:1,provedPositiveAreaMm2:0,provedApprovedOverlapAreaMm2:1,unresolvedAreaMm2:0,pieces:q.facets.map(f=>({facet:f.index,path:"",status:"curved_approved_overlap_proved",areaMm2:f.areaMm2,verticesMm:f.vertices,proof:{status:"certified-negative-source-patch",sourceRegions:["a","b"],approvedIdealContact:approval,nativeNormalTubeBetweenOwnerCentres:true,nativeExact:{finitePatchesPassed:true,completeOriginalFacesPassed:[true,true]},allSourceBoundaryExclusion:{passed:true,sourceMaterialDomainComplete:true,completeNativeOwnerCentreTubeChecked:true,consideredBodies:2,ownerBodyIndices:[0,1],ownerSeedState:"IN",thirdBodySeedState:"OUT"},integral:{exactFootprintAreaClosed:true,unresolvedAreaMm2:0,directedGapBoundsMm:[-.11,-.09],overlapVolumeBoundsMm3:[.09,.11]}}}))}]};
const engineering=()=>{const p=buildContactMappingPreview(input);p.meshIdentity={kind:"engineering-case",nativeMeshSha256:hashes.candidateSha256,caseDir:"/isolated/accepted-case"};return p;};
const ideal=engineering();attachCurvedContactProofs(ideal,negativeReport,{approvedOverlap:approval,completePatchFaces:1});
assert.equal(ideal.curvedAreaCoverage!.provedApprovedOverlapAreaMm2,1);assert.equal(ideal.proposedFaceContactResistance!.faces[0].m2KPerW,0);
assert.throws(()=>attachCurvedContactProofs(engineering(),negativeReport),/approval/);
for(const mutate of [
 (r:typeof negativeReport)=>{r.faces[0].pieces[0].proof.nativeNormalTubeBetweenOwnerCentres=false;},
 (r:typeof negativeReport)=>{r.faces[0].pieces[0].proof.allSourceBoundaryExclusion.sourceMaterialDomainComplete=false;},
 (r:typeof negativeReport)=>{r.faces[0].pieces[0].proof.allSourceBoundaryExclusion.thirdBodySeedState="IN";},
 (r:typeof negativeReport)=>{r.faces[0].pieces[0].proof.integral.directedGapBoundsMm=[-.1,.001];},
]){const changed=structuredClone(negativeReport);mutate(changed);assert.throws(()=>attachCurvedContactProofs(engineering(),changed,{approvedOverlap:approval,completePatchFaces:1}));}
const review=buildContactMappingPreview(input);review.meshIdentity={kind:"candidate-review-grid",nativeMeshSha256:hashes.candidateSha256,caseDir:"/isolated/review-grid"};attachCurvedContactProofs(review,negativeReport,{approvedOverlap:approval,completePatchFaces:1});assert.equal(review.proposedFaceContactResistance,undefined);
const partial=structuredClone(negativeReport);partial.faces[0].status="partial_curved_coverage";partial.faces[0].provedApprovedOverlapAreaMm2=q.facets[0].areaMm2;partial.faces[0].unresolvedAreaMm2=1-q.facets[0].areaMm2;partial.faces[0].pieces.forEach((p,i)=>{if(i)p.status="unresolved";});
const partialPreview=engineering();attachCurvedContactProofs(partialPreview,partial,{approvedOverlap:approval,completePatchFaces:1});assert.equal(partialPreview.proposedFaceContactResistance,undefined);
attachCurvedContactProofs(ideal,partial,{approvedOverlap:approval,completePatchFaces:1});assert.equal(ideal.proposedFaceContactResistance,undefined);
const mixedReport:CurvedContactProofReport=structuredClone(negativeReport);mixedReport.faces[0].pieces[0]=structuredClone(curved.faces[0].pieces[0]);mixedReport.faces[0].provedPositiveAreaMm2=q.facets[0].areaMm2;mixedReport.faces[0].provedApprovedOverlapAreaMm2=1-q.facets[0].areaMm2;mixedReport.faces[0].status="curved_mixed_gap_overlap_proved";
const mixedPreview=engineering();attachCurvedContactProofs(mixedPreview,mixedReport,{approvedOverlap:approval,completePatchFaces:1});assert.equal(mixedPreview.proposedFaceContactResistance,undefined);
const wrongOwner=engineering();wrongOwner.faces[0].blockedReasons.push("source_owner_mismatch");attachCurvedContactProofs(wrongOwner,negativeReport,{approvedOverlap:approval,completePatchFaces:1});assert.equal(wrongOwner.proposedFaceContactResistance,undefined);assert.equal(wrongOwner.curvedAreaCoverage!.nativeOwnerMismatchApprovedOverlapAreaMm2,1);
// Independent complete-area proof may propose the existing solver contract;
// selected partial patches and unresolved faces may never do so.
const {attachPlanarContactProofs}=await import("../src/engine/cad/planar-contact-map.ts");
const proof={...hashes,faces:[{region:"a",neighbour:"b",face:4,neighbourFace:7,status:"planar_positive_gap_proved",sourcePlaneGapMm:.1,m2KPerW:.004}]};
const full=attachPlanarContactProofs(buildContactMappingPreview(input),proof,{completePatchFaces:1});
assert.equal(full.proposedFaceContactResistance!.faces[0].m2KPerW,.004);
assert.equal(attachPlanarContactProofs(buildContactMappingPreview(input),proof,{completePatchFaces:2}).proposedFaceContactResistance,undefined);
assert.equal(attachPlanarContactProofs(buildContactMappingPreview(input),{...proof,faces:[{...proof.faces[0],status:"unresolved_trimmed_planar_coverage"}]},{completePatchFaces:1}).proposedFaceContactResistance,undefined);
assert.throws(()=>attachPlanarContactProofs(buildContactMappingPreview(input),{...proof,nativeGeometrySha256:"9".repeat(64)},{completePatchFaces:1}),/identity/);
