/** Sample saved temperature fields in a separate post-processing case. Never runs a solver. */
import { readFileSync } from "node:fs";
import { parseLegacyVtk, type SurfacePatch } from "./surfaces.ts";
import type { RuntimeAdapter } from "./runtime.ts";
import { SavedPlaneSampler, savedPlaneDictionary } from "./saved-plane.ts";
import type { CaseMeta } from "./analysis.ts";
export type SliceAxis = "x" | "y" | "z";
export interface SliceRequest { runId: string; region: string; time: string; axis: SliceAxis; positionMm: number }
/** A plane can legitimately miss one of the regions in a combined view. */
export type SliceResult = { request: SliceRequest } & (
	| { patch: SurfacePatch; rangeC: [number, number] }
	| { patch: null; rangeC: null }
);


export function validateSlice(request: SliceRequest, meta: CaseMeta): "solid" | "fluid" {
	if (!request || typeof request !== "object" || !["x","y","z"].includes(request.axis) || !Number.isFinite(request.positionMm) || Math.abs(request.positionMm) > 1e9) throw new Error("Invalid slice plane.");
	if (typeof request.time !== "string" || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(request.time)) throw new Error("Invalid result time.");
	const region = meta.plan.regions.find(r => r.name === request.region);
	if (typeof request.region !== "string" || !/^[\w-]+$/.test(request.region) || !region || !["solid", "fluid"].includes(region.kind)) throw new Error("This result has no selected temperature region.");
	return region.kind;
}

/** Local v2512 surface writer is forced to legacy ASCII for the existing parser. */
export function sliceDictionary(request: SliceRequest): string { return savedPlaneDictionary(request, "T"); }

export function readSlice(file: string, request: SliceRequest, regionKind: "solid" | "fluid"): SliceResult {
	const text = readFileSync(file,"utf8");
	if (!/^\s*DATASET\s+POLYDATA\s*$/m.test(text) || !/^\s*POINTS\s+\d+\s+\w+/m.test(text) || !/^\s*POLYGONS\s+\d+\s+\d+/m.test(text)) throw new Error("Invalid sampled plane VTK geometry.");
	const vtk = parseLegacyVtk(text);
	const temperature = vtk.pointData.T;
	if (!vtk.points.every(Number.isFinite)) throw new Error("Invalid sampled plane geometry.");
	if (!vtk.polygons.length) return { request, patch: null, rangeC: null };
	if (!vtk.points.length || vtk.polygons.some(p => p.length < 3)) throw new Error("Invalid sampled plane geometry.");
	if (!temperature || temperature.length !== vtk.points.length/3 || !temperature.every(Number.isFinite) || !vtk.points.every(Number.isFinite)) throw new Error("The sampled plane has no valid point temperature field.");
	const triangles = vtk.polygons.flatMap(p => p.slice(1,-1).flatMap((_,k) => [p[0],p[k+1],p[k+2]]));
	if (!triangles.every(i => Number.isInteger(i) && i >= 0 && i < temperature.length)) throw new Error("Invalid sampled plane connectivity.");
	let lo=Infinity, hi=-Infinity;
	const temperatureC=Float32Array.from(temperature,t => {const c=t-273.15;lo=Math.min(lo,c);hi=Math.max(hi,c);return c;});
	return { request, rangeC:[lo,hi], patch:{region:request.region,regionKind,patch:"temperatureSlice",role:"section",positionsMm:Float32Array.from(vtk.points,x=>x*1000),triangles:Uint32Array.from(triangles),temperatureC} };
}

export class SliceSampler {
	private readonly planes = new SavedPlaneSampler<SliceResult>("T", (file, request, kind) => file ? readSlice(file, request, kind) : { request, patch:null, rangeC:null });
	sample(runtime: RuntimeAdapter, caseDir: string, cacheDir: string, meta: CaseMeta, request: SliceRequest): Promise<SliceResult> {
		return this.planes.sample(runtime, caseDir, cacheDir, request, validateSlice(request, meta));
	}
}
