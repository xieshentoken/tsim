import type { CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { MeshFailureEvidence } from "../../../engine/mesh-failure.ts";
import type { PartitionGuidanceView } from "../../shared/partition-guidance.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import { jsonHash } from "./execution-store.ts";
import type { CadProblem } from "../../shared/model-window.ts";

export interface CadPreprocessingSources {
	partition?:PartitionGuidanceView;
	failures?:Array<{label:string;failure?:MeshFailureEvidence}>;
	diagnostics?:CadProblem[];
}
const protection=["Preserve the original STEP and all positive air-gap witnesses.",
	"Only the finite overlap belongs to the selected solid. Whole-source partition and strict mesh acceptance remain required."];
/** Presets are measurements for one immutable source, while saved receipts work for any model. */
export function cadPreprocessingIssues(basis:CandidateBasis,sources:CadPreprocessingSources={}):CadPreprocessingIssue[] {
	const assigned=basis.spec.geometry.kind==="cad"?basis.spec.geometry.bodies.filter(b=>b.role==="solid").map(b=>b.id):[];
	const result:CadPreprocessingIssue[]=[];
	for(const {label,failure} of sources.failures??[]){
		if(!failure||(failure.sourceSha256!==basis.sourceSha256&&failure.meshPartition?.inputSha256!==basis.sourceSha256))continue;
		if(failure.meshPartition?.inputSha256===basis.sourceSha256)for(const row of failure.meshPartition.issues){
			const regions=[...new Set([...(row.ownerRegions??[]),...(row.region?[row.region]:[])])].filter(id=>assigned.includes(id));
			result.push({id:`partition-issue:${jsonHash([label,row]).slice(0,20)}`,title:`${regions.join(" / ")||"Partition"} · ${row.kind.replaceAll("-"," ")}`,
				severity:"error",kind:row.kind==="source-volume-changed"?"partition-volume":"diagnostic",regions,precision:"unknown",
				actualMaterials:row.ownerRegions,evidence:{label,sourceSha256:basis.sourceSha256,sha256:jsonHash(failure.meshPartition),
					scope:`Saved native fragment-lineage receipt. ${row.sourceVolumeMm3===undefined?"No source volume was measured.":`Source volume ${row.sourceVolumeMm3} mm³.`} No finite spatial or face location was saved.`},protection:[...protection]});
		}
		for(const row of failure.sourceSha256===basis.sourceSha256?failure.sourceShell?.witnesses??[]:[]){
			const regionSet=[...new Set([...row.source.inside,...row.candidate.inside].filter(id=>assigned.includes(id)))];
			const matching=result.find(issue=>issue.pointMm?.every((p,i)=>p===row.pointMm[i])&&issue.expectedMaterial===row.expectedRegion);
			const id=`receipt:${jsonHash([label,row.label,row.pointMm,row.expectedRegion]).slice(0,20)}`;
			result.push({id,title:`${row.label} · ${row.passed?"preserved material witness":"material ownership conflict"}`,severity:row.passed?"info":"error",
				kind:row.expectedRegion==="air"?"positive-gap":"material-conflict",regions:regionSet,pointMm:row.pointMm,
				actualMaterials:row.candidate.inside,expectedMaterial:row.expectedRegion,precision:"point",
				evidence:{label,sourceSha256:basis.sourceSha256,sha256:jsonHash(failure.sourceShell),scope:"Saved source-shell partition receipt. Native point classification; no finite face or volume proof."},
				...(matching?.proposal&&{proposal:matching.proposal,boundsMm:matching.boundsMm}),protection:[...protection]});
		}
	}
	if(sources.partition?.sourceSha256===basis.sourceSha256)for(const source of sources.partition.sources)for(const body of source.bodies){
		result.push({id:`partition:${jsonHash([source.label,body.sourceIndex,body.region]).slice(0,20)}`,title:`${body.region} · partition volume changed`,severity:"error",kind:"partition-volume",
			regions:[body.region],boundsMm:{min:body.bodyBoundsMm.minMm,max:body.bodyBoundsMm.maxMm},precision:"bounds",
			evidence:{label:source.label,sourceSha256:basis.sourceSha256,sha256:jsonHash(body),scope:`Source ${body.sourceVolumeMm3} mm³; partition ${body.partitionVolumeMm3} mm³. Body bounds locate inspection only; contact and face correspondence are unverified.`},protection:[...protection]});
	}
	for(const row of sources.diagnostics??[])result.push({id:`diagnostic:${row.id}`,title:row.message,severity:"warning",kind:"diagnostic",regions:[],
		bodyIndices:row.bodyIndices,face:row.face,precision:row.face?"face":"unknown",evidence:{label:"Source-bound native CAD inspection",sourceSha256:basis.sourceSha256,
			sha256:jsonHash(row),scope:row.detail},protection:[...protection]});
	return result;
}
