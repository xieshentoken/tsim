import type { PartitionBodyGuidance } from "../../engine/cad/partition-failure-guidance.ts";
import type { InterfaceWindow } from "./interface-repair.ts";

export interface PartitionGuidanceView {
	sourceSha256:string;
	status:"ready"|"unavailable";
	message:string;
	sources:Array<{ label:string; issueCount:number; omittedIssueCount:number; bodies:PartitionBodyGuidance[] }>;
}
/** A region pair is available only when both source bodies have distinct current assignments. */
export function partitionGuidanceWindow(body:PartitionBodyGuidance,neighbourIndex:number,windowIndex:number):InterfaceWindow|undefined {
	const neighbour=body.neighbours[neighbourIndex],window=neighbour?.windows[windowIndex];
	if(!neighbour?.region||neighbour.region===body.region||!window)return;
	if(window.minMm.some((v,i)=>!Number.isFinite(v)||!Number.isFinite(window.maxMm[i])||v>=window.maxMm[i]))return;
	return {regions:[body.region,neighbour.region],minMm:window.minMm,maxMm:window.maxMm};
}
