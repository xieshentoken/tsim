import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { FlowSliceSampler, readFlowSlice, type FlowSlicePatch } from "../src/engine/flow-slices.ts";
import { integratePlanarFlow } from "../src/engine/planar-flow.ts";
import { integrateFlowInWorker } from "../src/engine/planar-flow-client.ts";
import { FLOW_SEED_CANDIDATE_LIMIT, flowSeedGrid, flowSamplingSettings } from "../src/engine/flow-sampling.ts";
import { savedPlaneDictionary } from "../src/engine/saved-plane.ts";
import { SliceSampler, type SliceAxis, type SliceRequest } from "../src/engine/slices.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { homeLayout } from "../src/platform/home.ts";

const scratch=mkdtempSync(join(tmpdir(),"thermal-flow-slice-"));
const request:SliceRequest={runId:"fixture",region:"coolant",time:"10",axis:"z",positionMm:3};
const meta={plan:{regions:[{name:"coolant",kind:"fluid"},{name:"plate",kind:"solid"}]}} as CaseMeta;
const vtkText=`# vtk DataFile Version 2.0\nvelocity plane\nASCII\nDATASET POLYDATA\nPOINTS 4 float\n0 0 .003 .01 0 .003 .01 .01 .003 0 .01 .003\nPOLYGONS 2 8\n3 0 1 2\n3 0 2 3\nPOINT_DATA 4\nFIELD FieldData 1\nU 3 4 float\n3 4 12 3 4 12 3 4 12 3 4 12\n`;
const file=join(scratch,"plane.vtk");writeFileSync(file,vtkText);
const result=readFlowSlice(file,request);assert.ok(result.patch);
assert.deepEqual(result.rangeMps,[13,13]);assert.ok(result.streamlines.offsets.length>1);
assert.ok(result.streamlines.speedMps.every(v=>Math.abs(v-13)<1e-5));
assert.match(savedPlaneDictionary(request,"U"),/fields \(U\)/);
assert.match(savedPlaneDictionary(request,"U"),/basePoint \(0 0 0.003\)/);
assert.doesNotMatch(savedPlaneDictionary(request,"U"),/chtMultiRegion|run_solver/);
writeFileSync(file,vtkText.replace('U 3 4','U 1 4'));assert.throws(()=>readFlowSlice(file,request),/valid point velocity/);
writeFileSync(file,vtkText.replace('3 0 1 2','3 0 1 99'));assert.throws(()=>readFlowSlice(file,request),/connectivity/);
writeFileSync(file,vtkText.replace('3 4 12 3 4 12','NaN 4 12 3 4 12'));assert.throws(()=>readFlowSlice(file,request),/valid point velocity/);
writeFileSync(file,vtkText.replaceAll('.003','.004'));assert.throws(()=>readFlowSlice(file,request),/requested plane/);

function grid(axis:SliceAxis,velocity:(x:number,y:number)=>[number,number,number],hole=false):FlowSlicePatch {
	const axes=({x:[1,2],y:[0,2],z:[0,1]} as const)[axis],normal={x:0,y:1,z:2}[axis];
	const p:number[]=[],v:number[]=[],speed:number[]=[],t:number[]=[];
	for(let y=0;y<=20;y++)for(let x=0;x<=20;x++){
		const xyz=[0,0,0];xyz[normal]=3;xyz[axes[0]]=x/2;xyz[axes[1]]=y/2;p.push(...xyz);
		const uv=velocity(x/2,y/2),u=[0,0,0];u[axes[0]]=uv[0];u[axes[1]]=uv[1];u[normal]=uv[2];v.push(...u);speed.push(Math.hypot(...u));
	}
	for(let y=0;y<20;y++)for(let x=0;x<20;x++){
		if(hole&&x>=8&&x<12&&y>=8&&y<12)continue;
		const a=y*21+x,b=a+1,c=a+21,d=c+1;t.push(a,b,d,a,d,c);
	}
	return {positionsMm:Float32Array.from(p),velocityMps:Float32Array.from(v),speedMps:Float32Array.from(speed),triangles:Uint32Array.from(t)};
}
for(const axis of ["x","y","z"] as const){
	const axes=({x:[1,2],y:[0,2],z:[0,1]} as const)[axis],normal={x:0,y:1,z:2}[axis];
	const flow=integratePlanarFlow(grid(axis,()=>[3,4,12],true),axis);
	assert.ok(flow.offsets.length>10);
	for(const speed of flow.speedMps)assert.ok(Math.abs(speed-13)<1e-4);
	for(let l=0;l<flow.offsets.length-1;l++)for(let i=flow.offsets[l];i<flow.offsets[l+1];i++){
		assert.equal(flow.positionsMm[3*i+normal],3);
		const x=flow.positionsMm[3*i+axes[0]],y=flow.positionsMm[3*i+axes[1]];
		assert.ok(x>=-1e-6&&x<=10+1e-6&&y>=-1e-6&&y<=10+1e-6);
		assert.ok(!(x>4+1e-6&&x<6-1e-6&&y>4+1e-6&&y<6-1e-6));
		if(i>flow.offsets[l]){
			const dx=x-flow.positionsMm[3*(i-1)+axes[0]],dy=y-flow.positionsMm[3*(i-1)+axes[1]];
			assert.ok(Math.abs(dy/dx-4/3)<.005);
			for(let k=1;k<10;k++){const px=x-dx*k/10,py=y-dy*k/10;assert.ok(!(px>4+1e-6&&px<6-1e-6&&py>4+1e-6&&py<6-1e-6));}
		}
	}
	const normalOnly=integratePlanarFlow(grid(axis,()=>[0,0,12]),axis);assert.equal(normalOnly.speedMps.length,0);
}
const rotating=integratePlanarFlow(grid("z",(x,y)=>[-(y-5),x-5,2]),"z");
assert.ok(rotating.offsets.length>3);
for(let l=0;l<rotating.offsets.length-1;l++){
	let min=Infinity,max=0;
	for(let i=rotating.offsets[l];i<rotating.offsets[l+1];i++){
		const x=rotating.positionsMm[3*i]-5,y=rotating.positionsMm[3*i+1]-5,r=Math.hypot(x,y);min=Math.min(min,r);max=Math.max(max,r);
		assert.ok(Math.abs(rotating.speedMps[i]-Math.sqrt(r*r+4))<1e-5);
	}
	assert.ok(max-min<.01,"RK4 should retain circular streamline radius");
}
// A barrier much thinner than an integration step must still split every line.
const thinBarrier:FlowSlicePatch={
	positionsMm:Float32Array.from([0,0,3,4.9999,0,3,4.9999,10,3,0,10,3,5.0001,0,3,10,0,3,10,10,3,5.0001,10,3]),
	triangles:Uint32Array.from([0,1,2,0,2,3,4,5,6,4,6,7]),
	velocityMps:Float32Array.from(Array.from({length:8},()=>[1,0,2]).flat()),speedMps:Float32Array.from({length:8},()=>Math.sqrt(5)),
};
const split=integratePlanarFlow(thinBarrier,"z");
for(let l=0;l<split.offsets.length-1;l++){
	const x=Array.from({length:split.offsets[l+1]-split.offsets[l]},(_,i)=>split.positionsMm[3*(split.offsets[l]+i)]);
	assert.ok(Math.max(...x)<=5||Math.min(...x)>=5,"a streamline crossed a thin solid barrier");
}
const defaults = integratePlanarFlow(grid("z",()=>[3,4,12]),"z");
assert.deepEqual(integratePlanarFlow(grid("z",()=>[3,4,12]),"z",{spacingMm:10/48,continuity:"standard"}),defaults,"explicit defaults must preserve every streamline value");
const settings = flowSamplingSettings(grid("z",()=>[3,4,12]),"z")!;
assert.deepEqual(settings,{spacingMm:10/48,autoSpacingMm:10/48,minSpacingMm:.02,maxSpacingMm:Number((10/12).toPrecision(7)),legacyMaxSpacingMm:10,continuity:"standard"});
for (const spacingMm of [0,-1,NaN,Infinity,1e-100,11]) assert.throws(()=>integratePlanarFlow(thinBarrier,"z",{spacingMm}),/spacing/);
assert.throws(()=>integratePlanarFlow(thinBarrier,"z",{continuity:"invalid" as "long"}),/continuity/);
for (const continuity of ["standard","long"] as const) {
	const controlled = integratePlanarFlow(thinBarrier,"z",{spacingMm:10/96,continuity});
	for(let l=0;l<controlled.offsets.length-1;l++){
		const x=Array.from({length:controlled.offsets[l+1]-controlled.offsets[l]},(_,i)=>controlled.positionsMm[3*(controlled.offsets[l]+i)]);
		assert.ok(Math.max(...x)<=5||Math.min(...x)>=5,"a controlled streamline crossed a thin solid barrier");
	}
	const circular = integratePlanarFlow(grid("z",(x,y)=>[-(y-5),x-5,2]),"z",{spacingMm:10/96,continuity});
	for(let l=0;l<circular.offsets.length-1;l++){
		const radii=Array.from({length:circular.offsets[l+1]-circular.offsets[l]},(_,i)=>{const p=circular.offsets[l]+i;return Math.hypot(circular.positionsMm[3*p]-5,circular.positionsMm[3*p+1]-5);});
		assert.ok(Math.max(...radii)-Math.min(...radii)<.01,"controlled RK4 should retain circular streamline radius");
	}
}
function rectangle(axis: SliceAxis, width: number, height: number): FlowSlicePatch {
	const patch = grid(axis, () => [3, 4, 12]);
	const [a, b] = ({ x: [1, 2], y: [0, 2], z: [0, 1] } as const)[axis];
	for (let i = 0; i < patch.positionsMm.length; i += 3) {
		patch.positionsMm[i + a] *= width / 10;
		patch.positionsMm[i + b] *= height / 10;
	}
	return patch;
}
for (const axis of ["x", "y", "z"] as const) {
	for (const [width, height, expectedMinimum] of [[168, 168, .25], [168, 68, .2], [68, 168, .2], [168, 1, .02], [10, 10, .02], [.01, .01, .00002]]) {
		const patch = rectangle(axis, width, height), actual = flowSamplingSettings(patch, axis)!;
		assert.ok(Math.abs(actual.minSpacingMm - expectedMinimum) < expectedMinimum * 1e-6, `${axis}: ${width}×${height} minimum ${actual.minSpacingMm}`);
		assert.ok(Math.abs(actual.maxSpacingMm - Math.max(width, height) / 12) < Math.max(width, height) * 1e-6);
		assert.equal(actual.autoSpacingMm, actual.spacingMm);
		assert.ok(flowSeedGrid(width, height, actual.minSpacingMm).count <= FLOW_SEED_CANDIDATE_LIMIT);
		assert.equal(flowSamplingSettings(patch, axis, { spacingMm: actual.legacyMaxSpacingMm })!.spacingMm, actual.legacyMaxSpacingMm, "legacy coarse values retain their exact setting");
		assert.throws(() => flowSamplingSettings(patch, axis, { spacingMm: actual.minSpacingMm / 2 }), /spacing/);
	}
	const fine = integratePlanarFlow(rectangle(axis, 168, 68), axis, { spacingMm: .2 });
	assert.ok(fine.offsets.length > 100);
	assert.ok(fine.speedMps.every(speed => Math.abs(speed - 13) < 1e-4));
}
for (const [width, height] of [[1e12, 1], [1, 1e12], [1e-30, 1e-30]]) {
	const value = flowSamplingSettings(rectangle("z", width, height), "z")!;
	assert.ok([value.spacingMm, value.minSpacingMm, value.maxSpacingMm, value.legacyMaxSpacingMm].every(n => Number.isFinite(n) && n > 0));
	assert.ok(value.minSpacingMm < value.autoSpacingMm);
}
assert.ok(integratePlanarFlow(rectangle("z", .0000001, .0000001), "z").offsets.length > 10, "small valid fluid triangles must not be discarded by an absolute area threshold");
const finer = integratePlanarFlow(grid("z", () => [3, 4, 12]), "z", { spacingMm: .02 });
assert.ok(finer.offsets.length > defaults.offsets.length, "a finer supported spacing produces greater coverage");
assert.ok(integratePlanarFlow(rectangle("z", 168, 168), "z", { spacingMm: .25 }).offsets.length > 100);
assert.ok(integratePlanarFlow(rectangle("z", 168, 68), "z", { spacingMm: 14 }).offsets.length > 1, "recommended upper endpoint remains usable");
assert.ok(integratePlanarFlow(rectangle("z", 168, 68), "z", { spacingMm: 168 }).offsets.length > 1, "previous coarse values remain readable");
// Preserve the established per-trajectory display-length cap for old narrow channels.
const veryThin = rectangle("z", 168, .01);
for (let i = 1; i < veryThin.velocityMps.length; i += 3) veryThin.velocityMps[i] = 0;
assert.ok(integratePlanarFlow(veryThin, "z").offsets.length > 1);
assert.ok(integratePlanarFlow(veryThin, "z", { spacingMm: 168 }).offsets.length > 1);
const abort = new AbortController();
const cancelled = integrateFlowInWorker(grid("z",()=>[3,4,12]),"z",{},abort.signal);
abort.abort();
await assert.rejects(cancelled,/replaced/);
// A packaged app has no adjacent .ts source: exercise the same bundled fallback.
const built = join(scratch,"built");
for (const [entry,name] of [["planar-flow-client","client"],["planar-flow-worker","planar-flow-worker"]]) await build({
	entryPoints:[join(import.meta.dirname,`../src/engine/${entry}.ts`)],outfile:join(built,`${name}.mjs`),
	bundle:true,platform:"node",format:"esm",packages:"external",logLevel:"silent",
});
const bundled = await import(join(built,"client.mjs")) as typeof import("../src/engine/planar-flow-client.ts");
assert.deepEqual(await bundled.integrateFlowInWorker(thinBarrier,"z",{spacingMm:10/96,continuity:"long"},new AbortController().signal),integratePlanarFlow(thinBarrier,"z",{spacingMm:10/96,continuity:"long"}));
console.log("ok three-axis projection, full |U|, normal-only field, wall/hole containment and recirculating area seeds");

const source=join(scratch,"case");
for(const name of ["U","T"]){mkdirSync(join(source,"10","coolant"),{recursive:true});writeFileSync(join(source,"10","coolant",name),"fixture");}
mkdirSync(join(source,"constant","coolant","polyMesh"),{recursive:true});
for(const f of ["points","faces","owner","neighbour","boundary"])writeFileSync(join(source,"constant","coolant","polyMesh",f),"fixture");
let calls=0;
const runtime={run:async(command:string,options:{cwd:string})=>{
	assert.match(command,/^postProcess /);assert.match(command,/-fields '\(U\)'/);calls++;
	const out=join(options.cwd,"postProcessing","thermalSlice","10");mkdirSync(out,{recursive:true});writeFileSync(join(out,"plane.vtk"),vtkText);return {code:0,output:"sampled"};
}} as RuntimeAdapter;
const sampler=new FlowSliceSampler(),cache=join(scratch,"cache");
const a=await sampler.sample(runtime,source,cache,meta,request);
assert.equal(await sampler.sample(runtime,source,cache,meta,request),a);assert.equal(calls,1);
assert.deepEqual(a.streamlines,result.streamlines,"the real worker preserves synchronous default results");
const adjusted=await sampler.sample(runtime,source,cache,meta,{...request,spacingMm:10/96,continuity:"long"});
assert.equal(adjusted.patch,a.patch,"presentation controls must reuse the same velocity patch");
assert.deepEqual(adjusted.sampling,{spacingMm:10/96,autoSpacingMm:10/48,minSpacingMm:.02,maxSpacingMm:Number((10/12).toPrecision(7)),legacyMaxSpacingMm:10,continuity:"long"});
assert.equal(calls,1,"changing controls must not rerun postProcess");
assert.equal(await sampler.sample(runtime,source,cache,meta,request),a,"switching back reuses deterministic streamline output");
assert.equal(calls,1);
await assert.rejects(sampler.sample(runtime,source,cache,meta,{...request,spacingMm:1e-100}),/spacing/);
assert.equal(calls,1,"reject overly dense requests without another postProcess");
const replacement = await Promise.allSettled([
	sampler.sample(runtime,source,cache,meta,{...request,spacingMm:1,continuity:"standard"}),
	sampler.sample(runtime,source,cache,meta,{...request,spacingMm:2,continuity:"long"}),
]);
assert.equal(replacement[0].status,"rejected","superseded settings must not publish an old result");
assert.equal(replacement[1].status,"fulfilled");
assert.equal(calls,1);
const duplicate = await Promise.all([sampler.sample(runtime,source,cache,meta,request),sampler.sample(runtime,source,cache,meta,request)]);
assert.equal(duplicate[0],duplicate[1],"identical concurrent requests share one result");
writeFileSync(join(source,"10","coolant","U"),"changed saved velocity");
const changed=await sampler.sample(runtime,source,cache,meta,request);
assert.notEqual(changed.patch,a.patch,"changed saved U must invalidate the geometry and streamline cache");
assert.equal(calls,2);
let release!: () => void;
const gate = new Promise<void>(resolve => {release=resolve;});
const waitingRuntime = {run:async(command:string,options:{cwd:string})=>{await gate;return runtime.run(command,options);}} as RuntimeAdapter;
const waitingSampler = new FlowSliceSampler(),beforePending=calls;
const whileSampling = Promise.allSettled([
	waitingSampler.sample(waitingRuntime,source,join(scratch,"pending-controls"),meta,{...request,spacingMm:1}),
	waitingSampler.sample(waitingRuntime,source,join(scratch,"pending-controls"),meta,{...request,spacingMm:2,continuity:"long"}),
]);
release();
const settled = await whileSampling;
assert.equal(settled[0].status,"rejected");
assert.equal(settled[1].status,"fulfilled");
assert.equal(calls,beforePending+1,"controls edited during postProcess must share the pending velocity sample");
assert.throws(()=>sampler.sample(runtime,source,cache,meta,{...request,region:"plate"}),/fluid region/);
assert.throws(()=>sampler.sample(runtime,source,cache,meta,{...request,time:"../10"}),/time/);
const missing={run:async()=>({code:0,output:"No output"})} as unknown as RuntimeAdapter;
await assert.rejects(new FlowSliceSampler().sample(missing,source,join(scratch,"missing"),meta,request),/no VTK/);
const empty={run:async()=>({code:0,output:"plane : Plane (0 0 1) (0 0 .003) does not intersect the mesh bounds (0 0 0) (1 1 1)"})} as unknown as RuntimeAdapter;
assert.equal((await new FlowSliceSampler().sample(empty,source,join(scratch,"empty"),meta,request)).patch,null);
// Worker-side range rejection and sampler rejection must leave completed cache
// entries intact and allow another request without sampling saved U again.
await assert.rejects(bundled.integrateFlowInWorker(thinBarrier, "z", { spacingMm: 1e-100 }, new AbortController().signal), /spacing/);
const callsBeforeRejectedRange = calls;
for (let retry = 0; retry < 2; retry++) await assert.rejects(
	sampler.sample(runtime, source, cache, meta, { ...request, spacingMm: 1e-100 }), /spacing/,
);
assert.equal(await sampler.sample(runtime, source, cache, meta, request), changed);
assert.equal(calls, callsBeforeRejectedRange, "failed range checks do not discard the velocity-plane cache");
console.log("ok read-only postProcess command, validation, cache, explicit empty and unexplained missing output");

if(process.env.THERMAL_FLOW_CASE){
	const caseDir=process.env.THERMAL_FLOW_CASE;
	const metadata=JSON.parse(readFileSync(join(caseDir,".thermal/case.json"),"utf8")) as CaseMeta;
	const run=JSON.parse(readFileSync(join(caseDir,".thermal/run.json"),"utf8"));
	const time=process.env.THERMAL_FLOW_TIME??readdirSync(caseDir).filter(n=>/^\d+(\.\d+)?$/.test(n)).sort((a,b)=>+b-+a)[0];
	const regions=metadata.plan.regions;
	const files=[join(caseDir,".thermal/case.json"),join(caseDir,".thermal/run.json"),join(caseDir,"system/controlDict"),...regions.flatMap(r=>[join(caseDir,time,r.name,"T"),...(r.kind==="fluid"?[join(caseDir,time,r.name,"U")]:[]),...["points","faces","owner","neighbour","boundary"].map(f=>join(caseDir,"constant",r.name,"polyMesh",f))])];
	const hashes=()=>files.map(f=>createHash("sha256").update(readFileSync(f)).digest("hex")),before=hashes();
	const rt=findRuntime(homeLayout(process.env.THERMAL_HOME!));assert.ok(rt);
	const fluid=regions.find(r=>r.kind==="fluid")!,solid=regions.find(r=>r.kind==="solid")!;
	const live=new FlowSliceSampler(),temperature=new SliceSampler(),start=Date.now();
	const plane={...request,runId:run.runId,time,region:fluid.name,positionMm:3};
	const flow=await live.sample(rt,caseDir,join(scratch,"live"),metadata,plane);assert.ok(flow.patch);assert.ok(flow.streamlines.offsets.length>10);assert.ok(flow.rangeMps?.every(Number.isFinite));
	const thermal=await temperature.sample(rt,caseDir,join(scratch,"live-t"),metadata,{...plane,region:solid.name});assert.ok(thermal.patch);assert.ok(thermal.rangeC?.every(Number.isFinite));
	const bounds=[Infinity,-Infinity,Infinity,-Infinity,Infinity,-Infinity];
	for(let i=0;i<flow.patch.positionsMm.length;i++)bounds[2*(i%3)]=Math.min(bounds[2*(i%3)],flow.patch.positionsMm[i]),bounds[2*(i%3)+1]=Math.max(bounds[2*(i%3)+1],flow.patch.positionsMm[i]);
	for(const axis of ["x","y"] as const){
		const k={x:0,y:1}[axis],cut=await live.sample(rt,caseDir,join(scratch,"live"),metadata,{...plane,axis,positionMm:(bounds[2*k]+bounds[2*k+1])/2});assert.ok(cut.patch);assert.ok(cut.streamlines.offsets.length>1);
	}
	assert.deepEqual(hashes(),before);
	writeFileSync(join(scratch,"live-result.json"),JSON.stringify({request:plane,rangeMps:flow.rangeMps,rangeC:thermal.rangeC,triangles:flow.patch.triangles.length/3,streamlines:flow.streamlines.offsets.length-1,points:flow.streamlines.speedMps.length,bounds,preservedFiles:files.length,elapsedMs:Date.now()-start},null,2));
	console.log("ok saved real U and solid T, Z=3 mm plus X/Y cuts, source hashes unchanged: "+scratch);
}
