/** Saved velocity sections; integration uses only the in-plane components. */
import { readFileSync } from "node:fs";
import type { CaseMeta } from "./analysis.ts";
import { SavedPlaneSampler } from "./saved-plane.ts";
import type { RuntimeAdapter } from "./runtime.ts";
import { validateSlice, type SliceRequest } from "./slices.ts";
import { parseLegacyVtk } from "./surfaces.ts";
import { integratePlanarFlow } from "./planar-flow.ts";
import { flowSamplingSettings, validateFlowOptions, type FlowSamplingSettings, type FlowSliceRequest } from "./flow-sampling.ts";
import { integrateFlowInWorker } from "./planar-flow-client.ts";
export type { FlowContinuity, FlowSamplingOptions, FlowSamplingSettings, FlowSliceRequest } from "./flow-sampling.ts";

export interface FlowSlicePatch {
	positionsMm: Float32Array;
	triangles: Uint32Array;
	/** Full three-component sampled U, in m/s, per point. */
	velocityMps: Float32Array;
	/** Full |U|, including the component normal to the section. */
	speedMps: Float32Array;
}
export interface FlowStreamlines {
	positionsMm: Float32Array;
	speedMps: Float32Array;
	/** Point offsets, including the final total. Each pair bounds one polyline. */
	offsets: Uint32Array;
}
export interface FlowSliceResult {
	request: FlowSliceRequest;
	patch: FlowSlicePatch | null;
	rangeMps: [number, number] | null;
	streamlines: FlowStreamlines;
	/** Geometry-specific seed-grid range; integration also enforces resource limits. */
	sampling: FlowSamplingSettings | null;
}

type FlowPlane = Pick<FlowSliceResult, "patch" | "rangeMps">;

export function emptyFlowSlice(request: FlowSliceRequest): FlowSliceResult {
	return { request, patch:null, rangeMps:null, sampling:null, streamlines:{positionsMm:new Float32Array(), speedMps:new Float32Array(), offsets:new Uint32Array([0])} };
}

function readFlowPlane(file: string, request: SliceRequest): FlowPlane {
	const text = readFileSync(file, "utf8");
	if (!/^\s*DATASET\s+POLYDATA\s*$/m.test(text) || !/^\s*POINTS\s+\d+\s+\w+/m.test(text) || !/^\s*POLYGONS\s+\d+\s+\d+/m.test(text)) throw new Error("Invalid sampled velocity plane VTK geometry.");
	const vtk = parseLegacyVtk(text);
	if (!vtk.points.every(Number.isFinite)) throw new Error("Invalid sampled velocity plane geometry.");
	if (!vtk.polygons.length) return { patch:null, rangeMps:null };
	const velocity = vtk.pointData.U;
	if (!vtk.points.length || vtk.polygons.some(p => p.length < 3) || !velocity || velocity.length !== vtk.points.length || !velocity.every(Number.isFinite)) throw new Error("The sampled plane has no valid point velocity field.");
	const triangles = vtk.polygons.flatMap(p => p.slice(1,-1).flatMap((_,k) => [p[0],p[k+1],p[k+2]]));
	if (!triangles.every(i => Number.isInteger(i) && i >= 0 && i < vtk.points.length/3)) throw new Error("Invalid sampled velocity plane connectivity.");
	const normal = {x:0,y:1,z:2}[request.axis];
	for (let i=normal;i<vtk.points.length;i+=3) if (Math.abs(vtk.points[i]*1000-request.positionMm)>1e-4) throw new Error("Velocity sample does not lie on the requested plane.");
	let lo=Infinity,hi=-Infinity;
	const speedMps=Float32Array.from({length:velocity.length/3}, (_,i) => {
		const speed=Math.hypot(velocity[3*i],velocity[3*i+1],velocity[3*i+2]);lo=Math.min(lo,speed);hi=Math.max(hi,speed);return speed;
	});
	const patch: FlowSlicePatch={positionsMm:Float32Array.from(vtk.points,p=>p*1000), triangles:Uint32Array.from(triangles), velocityMps:Float32Array.from(velocity), speedMps};
	if (![patch.positionsMm,patch.velocityMps,patch.speedMps].every(values=>values.every(Number.isFinite))) throw new Error("Sampled velocity plane exceeds the supported numeric range.");
	return {patch,rangeMps:[lo,hi]};
}

/** Synchronous reader for offline tools; the desktop sampler integrates in a worker. */
export function readFlowSlice(file: string, request: FlowSliceRequest): FlowSliceResult {
	validateFlowOptions(request);
	const plane = readFlowPlane(file, request);
	if (!plane.patch) return emptyFlowSlice(request);
	return { request, ...plane, sampling:flowSamplingSettings(plane.patch,request.axis,request), streamlines:integratePlanarFlow(plane.patch,request.axis,request) };
}

export class FlowSliceSampler {
	private readonly planes = new SavedPlaneSampler<FlowPlane>("U", (file,request) => file ? readFlowPlane(file,request) : { patch:null, rangeMps:null });
	private readonly results = new WeakMap<FlowPlane, Map<string, FlowSliceResult>>();
	private readonly pending = new WeakMap<FlowPlane, Map<string, { signal: AbortSignal; result: Promise<FlowSliceResult> }>>();
	private readonly active = new Map<string, { signature: string; controller: AbortController }>();
	private tail: Promise<unknown> = Promise.resolve();

	sample(runtime: RuntimeAdapter, caseDir: string, cacheDir: string, meta: CaseMeta, input: FlowSliceRequest): Promise<FlowSliceResult> {
		const request = { ...input };
		if (validateSlice(request,meta)!=="fluid") throw new Error("Velocity sections require a fluid region.");
		validateFlowOptions(request);
		// Presentation settings must never enter the saved-field/postProcess cache key.
		const planeRequest: SliceRequest = { runId:request.runId, region:request.region, time:request.time, axis:request.axis, positionMm:request.positionMm };
		const family = JSON.stringify([caseDir,request.runId,request.region]);
		const signature = JSON.stringify([planeRequest,request.spacingMm ?? null,request.continuity ?? null]);
		let active = this.active.get(family);
		if (!active || active.signature !== signature) {
			active?.controller.abort();
			active = { signature, controller:new AbortController() };
			this.active.set(family,active);
		}
		return this.sampleCurrent(runtime,caseDir,cacheDir,planeRequest,request,signature,active.controller.signal);
	}

	private async sampleCurrent(runtime: RuntimeAdapter, caseDir: string, cacheDir: string, planeRequest: SliceRequest, request: FlowSliceRequest, key: string, signal: AbortSignal): Promise<FlowSliceResult> {
		const plane = await this.planes.sample(runtime,caseDir,cacheDir,planeRequest,"fluid");
		signal.throwIfAborted();
		let results = this.results.get(plane);
		if (!results) { results = new Map(); this.results.set(plane,results); }
		const hit = results.get(key);
		if (hit) return hit;
		let pending = this.pending.get(plane);
		if (!pending) { pending = new Map(); this.pending.set(plane,pending); }
		const existing = pending.get(key);
		if (existing?.signal === signal) return existing.result;
		const sampling = plane.patch ? flowSamplingSettings(plane.patch,request.axis,request) : null;
		const work = this.tail.catch(()=>undefined).then(async () => {
			signal.throwIfAborted();
			const result = plane.patch ? { request, ...plane, sampling, streamlines:await integrateFlowInWorker(plane.patch,request.axis,request,signal) } : emptyFlowSlice(request);
			signal.throwIfAborted();
			results.set(key,result);
			if (results.size > 12) results.delete(results.keys().next().value!);
			return result;
		});
		this.tail = work;
		const entry = { signal, result:work };
		pending.set(key,entry);
		void work.finally(()=> { if (pending.get(key) === entry) pending.delete(key); }).catch(()=>undefined);
		return work;
	}
}
