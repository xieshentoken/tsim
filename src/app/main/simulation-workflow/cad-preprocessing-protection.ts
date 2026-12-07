import { join, resolve } from "node:path";
import type { CadPreprocessingBinding, CadPreprocessingIssue } from "../../shared/cad-preprocessing.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";
import type { FaceGroupEvidence } from "../../../engine/cad/face-groups.ts";
import { parseSurfacePatch } from "../../../engine/cad/feature-envelope.ts";
import { readNativeJson } from "./execution-store.ts";

const outside=(bounds:number[],min:number[],max:number[])=>bounds.length===6&&bounds.every(Number.isFinite)&&[0,1,2].every(k=>bounds[k]<=bounds[k+3])&&
	[0,1,2].some(k=>bounds[k+3]<min[k]||bounds[k]>max[k]);

/** Original source face evidence can prove a protected surface lies outside the finite edit. */
export function protectOutsideSourceFaces(project:string,basis:CandidateBasis,issue:CadPreprocessingIssue,bindings:CadPreprocessingBinding[]){
	if(!issue.boundsMm||basis.spec.geometry.kind!=="cad")return;
	const {min,max}=issue.boundsMm;
	for(const boundary of basis.spec.boundaries){
		const binding=bindings.find(row=>row.id===`boundary:${boundary.id}`),where=boundary.where;
		if(!binding||where.kind!=="faceGroup"&&where.kind!=="cadPatch")continue;
		try{
			let indices:number[]=[];
			if(where.kind==="faceGroup"){
				const group=basis.spec.geometry.faceGroups?.find(row=>row.id===where.id);
				if(!group||!/^[a-f0-9-]{36}$/.test(group.evidenceId))throw new Error("Saved source face group is unavailable.");
				const saved=readNativeJson(join(project,".thermal/face-groups",`${group.evidenceId}.json`)),evidence=saved.value as FaceGroupEvidence;
				if(saved.hash!==group.evidenceSha256||evidence.fileSha256!==basis.sourceSha256||!Array.isArray(evidence.faces)||!evidence.faces.length||
					!evidence.faces.every(face=>Array.isArray(face.boundsMm)&&outside(face.boundsMm,min,max)&&Number.isSafeInteger(face.bodyIndex)&&face.bodyIndex>=0))throw new Error("The source face group is unproved or intersects the repair window.");
				indices=evidence.faces.map(face=>face.bodyIndex);
			}else{
				if(!/^[a-f0-9-]{36}$/.test(where.evidenceId))throw new Error("Invalid surface patch evidence identity.");
				const saved=readNativeJson(join(project,".thermal/geometry/feature-evidence",`${where.evidenceId}.json`));
				const {file,evidenceId,evidenceFile,envelopeEvidenceId,...raw}=saved.value as Record<string,unknown>,patch=parseSurfacePatch(raw);
				if(saved.hash!==where.evidenceSha256||evidenceId!==where.evidenceId||typeof file!=="string"||resolve(project,file)!==basis.sourceFile||
					patch.source.sha256!==basis.sourceSha256||!patch.eligible||!outside([patch.boundsMm.min[0],patch.boundsMm.min[1],patch.plate.bottomZMm,
						patch.boundsMm.max[0],patch.boundsMm.max[1],patch.plate.bottomZMm],min,max))throw new Error("The source patch is unproved or intersects the repair window.");
				indices=[patch.plate.bodyIndex];
			}
			binding.status="protected";binding.candidateRegion=binding.sourceRegion;binding.choices=[binding.sourceRegion];binding.sourceBodyIndices=[...new Set(indices)];
			binding.label=`Preserved source surface outside local edit · ${boundary.id}`;
		}catch(error){binding.status="unresolved";binding.choices=[];binding.label=`${boundary.id} · ${error instanceof Error?error.message:String(error)}`;}
	}
}
