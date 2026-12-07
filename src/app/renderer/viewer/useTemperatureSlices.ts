import { useEffect, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import type { SliceAxis } from "../../shared/slices.ts";
import type { SurfacePatch } from "../../../engine/surfaces.ts";

interface SampleBatch { owner: ViewPayload; key: string; patches: SurfacePatch[]; empty: string[]; errors: string[] }
const EMPTY_PATCHES: SurfacePatch[] = [];

/** Sample one common plane across the selected regions; never mix responses from different planes. */
export function useTemperatureSlices(payload: ViewPayload | undefined, enabled: boolean, regions: string[], axis: SliceAxis, positionMm: number) {
	const [batch, setBatch] = useState<SampleBatch>();
	const key = JSON.stringify([payload?.request.runId, payload?.bundle.time, regions, axis, positionMm]);
	const valid = enabled && !!payload && regions.length > 0 && Number.isFinite(positionMm);
	useEffect(() => {
		if (!valid || !payload) return;
		let current = true;
		const timer = setTimeout(() => {
			void Promise.allSettled(regions.map(region => window.thermal.sampleSlice({ runId:payload.request.runId, time:payload.bundle.time, region, axis, positionMm }))).then(results => {
				if (!current) return;
				const next: SampleBatch = { owner:payload, key, patches:[], empty:[], errors:[] };
				results.forEach((result, index) => {
					if (result.status === "rejected") next.errors.push(`${regions[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
					else if (result.value.patch) next.patches.push(result.value.patch);
					else next.empty.push(regions[index]);
				});
				setBatch(next);
			});
		}, 300);
		return () => { current = false; clearTimeout(timer); };
	}, [payload, valid, key]);
	const ready = valid && batch?.owner === payload && batch.key === key ? batch : undefined;
	const error = ready?.errors.join("\n") ?? "";
	const notice = !enabled ? "" : !regions.length ? "Select an object to display its slice." : !Number.isFinite(positionMm) ? "This result has no valid slice bounds."
		: ready?.empty.length ? ready.patches.length ? `No intersection: ${ready.empty.join(", ")}.` : error ? `No intersection: ${ready.empty.join(", ")}.` : "This plane does not intersect the selected regions. Move the slice or select other objects." : "";
	return { patches:ready?.patches ?? EMPTY_PATCHES, sampling:valid && !ready, error, notice };
}
