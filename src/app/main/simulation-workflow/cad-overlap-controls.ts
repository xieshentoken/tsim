import type { LocalOverlapJob } from "../../../engine/cad/local-overlap.ts";
import { measuredOverlapControls } from "../../shared/measured-overlap-controls.ts";
import type { CandidateBasis } from "./candidate-mesh.ts";

/** Original source occupancy only: partition ownership is never substituted for source classification. */
export function cadOverlapControls(basis:CandidateBasis,regions:string[],indices:Map<string,number>):Pick<LocalOverlapJob,"overlapWitnesses"|"scopeControls"> {
	const controls=measuredOverlapControls(basis.sourceSha256,regions);
	const configured=basis.spec.mesh?.cadBoundaryRefinement;
	if(configured?.sourceSha256===basis.sourceSha256)for(const row of configured.partitionWitnesses??[])controls.push({
		label:`spec:${row.label}`,pointMm:row.point.map(v=>v*1000) as [number,number,number],sourceRegions:row.sourceRegions,
	});
	const overlapWitnesses:NonNullable<LocalOverlapJob["overlapWitnesses"]>=[],scopeControls:NonNullable<LocalOverlapJob["scopeControls"]>=[];
	for(const row of controls){
		if(row.sourceRegions.some(r=>!regions.includes(r)||!indices.has(r))||!row.pointMm.every(Number.isFinite))continue;
		if(row.sourceRegions.length===2&&regions.every(r=>row.sourceRegions.includes(r)))overlapWitnesses.push({label:row.label,pointMm:row.pointMm});
		else scopeControls.push({label:row.label,pointMm:row.pointMm,expectedInsideBodyIndices:row.sourceRegions.map(r=>indices.get(r)!)});
		if(overlapWitnesses.length+scopeControls.length===256)break;
	}
	return {...(overlapWitnesses.length&&{overlapWitnesses}),...(scopeControls.length&&{scopeControls})};
}
