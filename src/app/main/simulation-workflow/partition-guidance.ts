/** Read-only join of exact-source partition receipts and the saved native inventory. */
import { join } from "node:path";
import type { SimulationSpec } from "../../../spec/schema.ts";
import type { MeshFailureEvidence } from "../../../engine/mesh-failure.ts";
import { cadNameMatches } from "../../../engine/cad/plan.ts";
import { readMeshPartitionEvidence } from "../../../engine/cad/mesh-partition-evidence.ts";
import { partitionFailureGuidance } from "../../../engine/cad/partition-failure-guidance.ts";
import { cachedSourceInspection } from "../../../engine/cad/worker.ts";
import { inspectedSource, inspectedSourceIsCurrent, type InspectedSource } from "../../../engine/cad/inspection-cache.ts";
import { projectStepFile } from "../../../engine/cad/project-diagnostics.ts";
import type { InspectResult } from "../../../engine/cad/inspection-result.ts";
import type { PartitionGuidanceView } from "../../shared/partition-guidance.ts";
export interface PartitionGuidanceInput {
	sourceFile:string;sourceSha256:string;spec?:SimulationSpec;
	failures:Array<{label:string;failure?:MeshFailureEvidence}>;
}
export class TaskPartitionFailureGuidance {
	private inventory?:{source:InspectedSource;value:InspectResult};
	private readonly project:string;
	private readonly readInventory:typeof cachedSourceInspection;
	constructor(project:string,readInventory= cachedSourceInspection){this.project=project;this.readInventory=readInventory;}
	async view(input:PartitionGuidanceInput):Promise<PartitionGuidanceView|undefined> {
		const failures=input.failures.filter(row=>row.failure?.meshPartition?.inputSha256===input.sourceSha256&&(!row.failure.sourceSha256||row.failure.sourceSha256===input.sourceSha256));
		if(!failures.length)return;
		const unavailable=(message:string):PartitionGuidanceView=>({sourceSha256:input.sourceSha256,status:"unavailable",message,sources:[]});
		if(!/^[a-f0-9]{64}$/.test(input.sourceSha256)||input.spec?.geometry.kind!=="cad"||input.spec.geometry.format!=="step")return unavailable("Current STEP assignments are required to locate partition volume changes.");
		try {
			const file=projectStepFile(this.project,input.sourceFile);
			if(!this.inventory||this.inventory.source.path!==file||!inspectedSourceIsCurrent(this.inventory.source)){
				const source=await inspectedSource(file);
				if(source.sha256!==input.sourceSha256)return unavailable("The STEP changed after this partition receipt. Review its current geometry before locating the failure.");
				const value=this.readInventory(source,join(this.project,".thermal/geometry"));
				if(!value)return unavailable("The source-bound native body inventory is unavailable. Inspect the current STEP to restore it.");
				this.inventory={source,value};
			}
			const {source,value}=this.inventory;
			if(source.sha256!==input.sourceSha256)return unavailable("The saved partition receipt belongs to a different STEP.");
			const rules=input.spec.geometry.bodies;
			const assignments=value.bodies.flatMap(body=>{
				const matches=rules.filter(rule=>cadNameMatches(rule.cadName,body.cadName));
				return matches.length===1&&matches[0].role==="solid"?[{index:body.index,region:matches[0].id}]:[];
			});
			const sources:PartitionGuidanceView["sources"]=[],seen=new Set<string>();
			for(const row of failures){
				const evidence=readMeshPartitionEvidence(row.failure!.meshPartition,{sha256:source.sha256,sizeBytes:source.size});
				// Partition sourceCount may include a generated enclosure; source
				// indices and names below bind recommendations to original CAD bodies.
				if(!evidence)continue;
				const key=JSON.stringify(evidence);if(seen.has(key))continue;seen.add(key);
				// Current assignment identity must agree; old material/region names
				// are not silently translated into a new operation target.
				const current={...evidence,issues:evidence.issues.filter(issue=>issue.sourceIndex!==undefined&&assignments.some(a=>a.index===issue.sourceIndex&&a.region===issue.region))};
				const bodies=partitionFailureGuidance(current,value.bodies,assignments);
				if(bodies.length)sources.push({label:row.label,issueCount:evidence.issueCount,omittedIssueCount:evidence.omittedIssueCount,bodies});
			}
			if(!sources.length)return unavailable("No partition volume changes match the current STEP body inventory and region assignments.");
			return {sourceSha256:source.sha256,status:"ready",message:"Measured source-to-partition volume changes. Neighbour windows use source bounding boxes for inspection; CAD contact is unverified.",sources};
		}catch(error){return unavailable(error instanceof Error?error.message:String(error));}
	}
}
