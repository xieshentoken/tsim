import type { ViewRequest } from "../../engine/types.ts";
import type { SurfaceBundle } from "../../engine/surfaces.ts";
import { sectionAxis } from "../shared/result-view-plane.ts";

/** Reject a request before publishing a different field or plane in its place. */
export function verifyResultView(request: ViewRequest, bundle: SurfaceBundle, flowRegions: string[]): void {
	const { field, display, slice, region } = request;
	if (slice) {
		sectionAxis(slice.normal);
		if (slice.originMm.length !== 3 || !slice.originMm.every(Number.isFinite)) throw new Error("Specify three finite coordinates in millimetres.");
	}
	if (region && !bundle.patches.some(p => p.region === region)) throw new Error("The selected region is absent from this result.");
	if (display === "streamlines") {
		if (field !== "U") throw new Error("Select U to show velocity streamlines with the solid section temperature.");
		if (bundle.twoD || !flowRegions.length || !bundle.patches.some(p => p.regionKind === "solid")) {
			throw new Error("A flow and solid section needs a 3D result with a saved fluid velocity field and a solid temperature field.");
		}
		if (region && !flowRegions.includes(region)) throw new Error("Select a fluid region with a saved velocity field for the streamlines.");
		return;
	}
	if (display === "slice" && (field !== "T" || bundle.fields?.length || !slice)) {
		throw new Error("Select T and specify an axis-aligned plane to display a saved temperature section.");
	}
	const fieldIds: Partial<Record<ViewRequest["field"], string>> = { displacement: "displacementUm", vonMises: "vonMisesMPa" };
	const fieldId = fieldIds[field];
	if (field !== "T" && !bundle.fields?.some(f => f.id === fieldId)) {
		throw new Error(`The result viewer cannot display ${field} as a ${display}. Select U with streamlines for a velocity section.`);
	}
}
