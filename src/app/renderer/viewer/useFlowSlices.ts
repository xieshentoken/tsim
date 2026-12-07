import { useEffect, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { SliceAxis } from "../../shared/slices.ts";
import type { FlowSamplingInfo } from "./flowSpacing.ts";
import type { FlowSliceResult } from "../../shared/flow-slices.ts";

interface FlowBatch { owner: ViewPayload; key: string; planeKey: string; results: FlowSliceResult[]; errors: string[]; samplingInfo: FlowSamplingInfo[] }
const EMPTY: FlowSliceResult[] = [];
const EMPTY_SAMPLING: FlowSamplingInfo[] = [];

/** Keep fluid responses tied to one result and exact plane, including during rapid edits. */
export function useFlowSlices(payload: ViewPayload | undefined, enabled: boolean, regions: string[], axis: SliceAxis, positionMm: number, spacingMm?: number, continuity: "standard" | "long" = "standard") {
	const [batch, setBatch] = useState<FlowBatch>();
	const planeKey = JSON.stringify([payload?.request.runId, payload?.bundle.time, regions, axis, positionMm]);
	const key = JSON.stringify([planeKey, spacingMm, continuity]);
	const valid = enabled && !!payload && regions.length > 0 && Number.isFinite(positionMm);
	useEffect(() => {
		if (!valid || !payload) return;
		let current = true;
		const timer = setTimeout(() => {
			void Promise.allSettled(regions.map(region => window.thermal.sampleFlowSlice({runId:payload.request.runId,time:payload.bundle.time,region,axis,positionMm,...(spacingMm !== undefined ? {spacingMm} : {}),continuity}))).then(results => {
				if (!current) return;
				const next: FlowBatch = {owner:payload,key,planeKey,results:[],errors:[],samplingInfo:[]};
				results.forEach((result,index) => {
					if (result.status === "fulfilled") {
						next.results.push(result.value);
						if (result.value.sampling) next.samplingInfo.push({region:regions[index],settings:result.value.sampling});
					}
					else next.errors.push(`${regions[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
				});
				setBatch(previous => {
					// Retain only small range metadata for this plane, so failed custom sampling can be corrected.
					if (previous?.owner === payload && previous.planeKey === planeKey) {
						for (const info of previous.samplingInfo) if (!next.samplingInfo.some(item=>item.region === info.region)) next.samplingInfo.push(info);
					}
					return next;
				});
			});
		}, 300);
		return () => {current = false;clearTimeout(timer);};
	}, [payload,valid,key]);
	const ready = valid && batch?.owner === payload && batch.key === key ? batch : undefined;
	const results = ready?.results ?? EMPTY;
	const lineCount = results.reduce((sum,result) => sum + Math.max(0,result.streamlines.offsets.length - 1),0);
	const pointCount = results.reduce((sum,result) => sum + result.streamlines.speedMps.length,0);
	const notice = !enabled ? "" : !regions.length ? "Select a fluid region to display streamlines." : ready && !ready.errors.length && !lineCount ? "No in-plane streamlines on this section. Choose another plane or fluid region." : "";
	const samplingInfo = batch && batch.owner === payload && batch.planeKey === planeKey ? batch.samplingInfo : EMPTY_SAMPLING;
	return {results,samplingInfo,lineCount,pointCount,sampling:valid && !ready,error:ready?.errors.join("\n") ?? "",notice};
}
