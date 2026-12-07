/** Runs only explicit saved-field sampling in an isolated post-processing case. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { shellQuote, type RuntimeAdapter } from "./runtime.ts";
import type { SliceRequest } from "./slices.ts";

/** Local v2512 surface writer is forced to legacy ASCII for the existing parser. */
export function savedPlaneDictionary(request: SliceRequest, field: "T" | "U"): string {
	const point = [0,0,0]; const normal = [0,0,0]; const axis = {x:0,y:1,z:2}[request.axis];
	point[axis] = request.positionMm / 1000; normal[axis] = 1;
	return `FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }
application postProcess;
startFrom latestTime; startTime 0; stopAt endTime; endTime ${request.time}; deltaT 1;
writeControl timeStep; writeInterval 1; writeFormat ascii; writePrecision 10;
functions {
 thermalSlice {
  type surfaces; libs (sampling); region ${request.region}; writeControl timeStep;
  fields (${field}); interpolationScheme cellPoint; surfaceFormat vtk;
  formatOptions { vtk { legacy true; format ascii; precision 10; } }
  surfaces { plane { type cuttingPlane; planeType pointAndNormal;
   pointAndNormalDict { basePoint (${point.join(" ")}); normalVector (${normal.join(" ")}); }
   interpolate true; triangulate true; snap false;
  } }
 }
}
`;
}

export class SavedPlaneSampler<Result> {
	private latest = new Map<string, number>();
	private tail: Promise<unknown> = Promise.resolve();
	private pending = new Map<string, Promise<Result>>();
	private cache = new Map<string, Result>();

	private readonly field: "T" | "U";
	private readonly decode: (file: string | null, request: SliceRequest, kind: "solid" | "fluid") => Result;
	constructor(field: "T" | "U", decode: (file: string | null, request: SliceRequest, kind: "solid" | "fluid") => Result) { this.field=field; this.decode=decode; }

	sample(runtime: RuntimeAdapter, caseDir: string, cacheDir: string, request: SliceRequest, regionKind: "solid" | "fluid"): Promise<Result> {
		const files = [join(caseDir,request.time,request.region,this.field), ...["points","faces","owner","neighbour","boundary"].map(f=>join(caseDir,"constant",request.region,"polyMesh",f))];
		const stamp = files.map(file=>{const s=statSync(file);return [file,s.size,s.mtimeMs];});
		// Field-specific keys keep T/U separate; snap=false preserves a common exact plane.
		const key=createHash("sha256").update(JSON.stringify([3,this.field,request,stamp])).digest("hex");
		const hit=this.cache.get(key); if(hit) return Promise.resolve(hit);
		const pending=this.pending.get(key); if(pending) return pending;
		// Solid and fluid siblings must not supersede each other in a combined plane.
		const family = JSON.stringify([caseDir, request.runId, request.region]);
		const generation = (this.latest.get(family) ?? 0) + 1;
		this.latest.set(family, generation);
		const work=this.tail.catch(()=>undefined).then(async()=>{
			if(generation!==this.latest.get(family)) throw new Error("A newer slice request replaced this one.");
			const directory=join(cacheDir,key);
			const output=join(directory,"postProcessing","thermalSlice",request.time,"plane.vtk");
			const candidates=[output,join(directory,"postProcessing",request.region,"thermalSlice",request.time,"plane.vtk")];
			const emptyFile = join(directory, "empty-plane.json");
			if(!candidates.some(existsSync) && !existsSync(emptyFile)) {
				mkdirSync(join(directory,"system"),{recursive:true});
				for(const name of ["constant",request.time]) if(!existsSync(join(directory,name))) symlinkSync(resolve(caseDir,name),join(directory,name),"dir");
				const regionSystem=join(caseDir,"system",request.region);
				if(existsSync(regionSystem) && !existsSync(join(directory,"system",request.region))) symlinkSync(resolve(regionSystem),join(directory,"system",request.region),"dir");
				for(const name of ["fvSchemes","fvSolution"])if(existsSync(join(caseDir,"system",name)) && !existsSync(join(directory,"system",name)))symlinkSync(resolve(caseDir,"system",name),join(directory,"system",name));
				writeFileSync(join(directory,"system","controlDict"),savedPlaneDictionary(request,this.field));
				// Only this custom controlDict is loaded; the original case monitors and settings stay untouched.
				const result=await runtime.run(`postProcess -region ${shellQuote(request.region)} -time ${shellQuote(request.time)} -fields '(${this.field})'`,{cwd:directory,logFile:join(directory,"sampling.log"),signal:AbortSignal.timeout(45000)});
				if(result.code!==0) throw new Error(`Saved-field sampling failed (${result.code}):\n${result.output.slice(-1800)}`);
				// v2512 omits VTK entirely for a plane outside this region's mesh.
				// Only an explicit successful diagnostic establishes an empty result.
				if (/plane\s*:\s*Plane[^\n]*does not intersect the mesh bounds/.test(result.output)) writeFileSync(emptyFile, JSON.stringify({ empty:true }));
			}
			// Some writer configurations include the region in the output path.
			const file=candidates.find(existsSync);
			const empty = !file && existsSync(emptyFile) && JSON.parse(readFileSync(emptyFile,"utf8")).empty === true;
			if(!file && !empty) throw new Error(`Saved-field sampling produced no VTK plane. See ${join(directory,"sampling.log")}`);
			const slice = this.decode(file ?? null,request,regionKind);
			this.cache.set(key,slice); if(this.cache.size>12) this.cache.delete(this.cache.keys().next().value!);
			return slice;
		});
		this.tail=work;
		this.pending.set(key,work);
		void work.finally(()=>this.pending.delete(key)).catch(()=>undefined);
		return work;
	}
}
