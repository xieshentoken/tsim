import { join } from "node:path";
import type { InterfacePreview, InterfaceWindow } from "../../app/shared/interface-repair.ts";
import type { Home } from "../../platform/home.ts";
import type { SimulationSpec } from "../../spec/schema.ts";
import { inspectedSource } from "./inspection-cache.ts";
import { findGeometryWorker } from "./worker.ts";

export interface SourceWindowResult {
	sourceSha256:string; boundsMm:number[]; sourceRegions:InterfacePreview["regions"];
	sourceWarnings:string[]; sourceDeflectionMm:number;
}

export async function sourceWindowPreview(input:{
	home:Home; project:string; worker?:string; sourceFile:string; sourceSha256:string;
	spec:SimulationSpec; window:InterfaceWindow; signal:AbortSignal;
}) {
	const geometry = input.spec.geometry;
	if (geometry.kind !== "cad" || geometry.format !== "step") throw new Error("A STEP source is required for comparison.");
	const worker = findGeometryWorker(input.home,input.worker);
	if (!worker) throw new Error("Install the local CAD runtime to compare the source surfaces.");
	const source = await inspectedSource(input.sourceFile,input.signal);
	if (source.sha256 !== input.sourceSha256) throw new Error("The source STEP changed after the candidate was generated.");
	const directory = join(input.project,".thermal/geometry");
	const options = {signal:input.signal};
	const regions = input.window.regions;
	const assignments = geometry.bodies.map(({id,cadName}) => ({id,cadName}));
	const boundsMm = [...input.window.minMm,...input.window.maxMm];
	const result = await worker.previewSourceWindow({file:source.path,sourceSha256:source.sha256,regions,assignments,boundsMm},directory,options);
	if (result.sourceSha256 !== source.sha256 || JSON.stringify(result.boundsMm) !== JSON.stringify(boundsMm) ||
		!Array.isArray(result.sourceRegions) || !result.sourceRegions.length || result.sourceRegions.length > regions.length ||
		!Number.isFinite(result.sourceDeflectionMm) || result.sourceDeflectionMm <= 0 ||
		!Array.isArray(result.sourceWarnings) || !result.sourceWarnings.every(w => typeof w === "string"))
		throw new Error("Invalid original surface comparison evidence.");
	for (const patch of result.sourceRegions) {
		if (!input.window.regions.includes(patch.region) || !Array.isArray(patch.positions) || !Array.isArray(patch.indices) ||
			patch.positions.length % 3 || patch.indices.length % 3 || !patch.indices.length ||
			!patch.positions.every((v,i) => Number.isFinite(v) && v >= boundsMm[i%3]! && v <= boundsMm[3+i%3]!) ||
			!patch.indices.every(i => Number.isSafeInteger(i) && i >= 0 && i < patch.positions.length/3))
			throw new Error("Original skin coordinates or indices are outside their verified source window.");
	}
	return {sourceRegions:result.sourceRegions,sourceWarnings:result.sourceWarnings,sourceDeflectionMm:result.sourceDeflectionMm};
}
