import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readSlice, SliceSampler, sliceDictionary, validateSlice } from "../src/engine/slices.ts";
import { parseLegacyVtk } from "../src/engine/surfaces.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { homeLayout } from "../src/platform/home.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";
import type { SliceRequest } from "../src/app/shared/slices.ts";
const scratch = mkdtempSync(join(tmpdir(), "thermal-slice-"));
const request: SliceRequest = {runId:"test", region:"coolant", time:"10", axis:"z", positionMm:5};
const vtk = join(scratch,"plane.vtk");
const vtkText = `# vtk DataFile Version 2.0\nknown plane\nASCII\nDATASET POLYDATA\nPOINTS 3 float\n0 0 .005  .01 0 .005  0 .01 .005\nPOLYGONS 1 4\n3 0 1 2\nPOINT_DATA 3\nFIELD FieldData 1\nT 1 3 float\n298.15 308.15 318.15\n`;
writeFileSync(vtk,vtkText);
const plane=readSlice(vtk,request,"fluid");assert.ok(plane.patch);
assert.deepEqual([...plane.patch.positionsMm],[0,0,5,10,0,5,0,10,5]);
assert.deepEqual([...plane.patch.temperatureC],[25,35,45]);
assert.deepEqual([...plane.patch.triangles],[0,1,2]);
assert.deepEqual(plane.rangeC,[25,45]);
const solid=readSlice(vtk,{...request,region:"plate"},"solid");assert.ok(solid.patch);assert.equal(solid.patch.regionKind,"solid");
assert.match(sliceDictionary(request),/basePoint \(0 0 0.005\)/);
assert.match(sliceDictionary(request),/snap false;/);
assert.doesNotMatch(sliceDictionary(request),/run_solver|chtMultiRegion/);
const meta={plan:{regions:[{name:"coolant",kind:"fluid"},{name:"plate",kind:"solid"}]}} as CaseMeta;
assert.equal(validateSlice({...request,region:"plate"},meta),"solid");
assert.throws(()=>validateSlice({...request,region:"unknown"},meta),/no selected temperature/);
assert.throws(()=>validateSlice({...request,region:"../plate"},meta),/region/);
assert.throws(()=>validateSlice({...request,time:"../../etc"},meta),/time/);
assert.throws(()=>validateSlice({...request,positionMm:NaN},meta),/plane/);
writeFileSync(vtk,`# vtk DataFile Version 2.0\nempty\nASCII\nDATASET POLYDATA\nPOINTS 0 float\nPOLYGONS 0 0\n`);
assert.deepEqual(readSlice(vtk,request,"solid"),{request,patch:null,rangeC:null});
writeFileSync(vtk,"This is not a sampled plane");assert.throws(()=>readSlice(vtk,request,"solid"),/Invalid sampled/);
writeFileSync(vtk,vtkText.replace("298.15","NaN"));assert.throws(()=>readSlice(vtk,request,"solid"),/valid point temperature/);
writeFileSync(vtk,vtkText.replace("3 0 1 2","3 0 1 9"));assert.throws(()=>readSlice(vtk,request,"solid"),/connectivity/);
console.log("ok solid/fluid temperature units, plane geometry, empty intersections and invalid fields/requests");

// Exercise the public sampler queue with a deterministic external-runtime boundary.
const fakeCase=join(scratch,"source");
for(const region of ["coolant","plate"]){
 mkdirSync(join(fakeCase,"10",region),{recursive:true});writeFileSync(join(fakeCase,"10",region,"T"),"fixture");
 mkdirSync(join(fakeCase,"constant",region,"polyMesh"),{recursive:true});
 for(const file of ["points","faces","owner","neighbour","boundary"])writeFileSync(join(fakeCase,"constant",region,"polyMesh",file),"fixture");
}
const calls:string[]=[];
const fakeRuntime={run:async(command:string,options:{cwd?:string})=>{
 calls.push(command);const output=join(options.cwd!,"postProcessing/thermalSlice/10");mkdirSync(output,{recursive:true});writeFileSync(join(output,"plane.vtk"),vtkText);return {code:0,output:"sampled"};
}} as unknown as RuntimeAdapter;
const sampler=new SliceSampler();
const pair=await Promise.all([sampler.sample(fakeRuntime,fakeCase,join(scratch,"queue-cache"),meta,request),sampler.sample(fakeRuntime,fakeCase,join(scratch,"queue-cache"),meta,{...request,region:"plate"})]);
assert.deepEqual(pair.map(result=>result.patch?.regionKind),["fluid","solid"]);assert.equal(calls.length,2);
assert.equal(await sampler.sample(fakeRuntime,fakeCase,join(scratch,"queue-cache"),meta,request),pair[0]);assert.equal(calls.length,2);
const stale=await Promise.allSettled([sampler.sample(fakeRuntime,fakeCase,join(scratch,"queue-cache"),meta,{...request,positionMm:6}),sampler.sample(fakeRuntime,fakeCase,join(scratch,"queue-cache"),meta,{...request,positionMm:7})]);
assert.equal(stale[0].status,"rejected");assert.equal(stale[1].status,"fulfilled");
console.log("ok combined regions do not cancel each other, cache reuse and stale-plane replacement");

const emptyRequest={...request,positionMm:99};
let emptyCalls=0;
const emptyRuntime={run:async()=>{emptyCalls++;return {code:0,output:"plane : Plane (0 0 1) (0 0 .099) does not intersect the mesh bounds (0 0 0) (.1 .1 .01)"};}} as unknown as RuntimeAdapter;
const emptyCache=join(scratch,"empty-cache");
assert.deepEqual(await new SliceSampler().sample(emptyRuntime,fakeCase,emptyCache,meta,emptyRequest),{request:emptyRequest,patch:null,rangeC:null});
assert.deepEqual(await new SliceSampler().sample(emptyRuntime,fakeCase,emptyCache,meta,emptyRequest),{request:emptyRequest,patch:null,rangeC:null});
assert.equal(emptyCalls,1);
const missingRuntime={run:async()=>({code:0,output:"Finished without an output file"})} as unknown as RuntimeAdapter;
await assert.rejects(new SliceSampler().sample(missingRuntime,fakeCase,join(scratch,"missing-cache"),meta,emptyRequest),/no VTK plane/);
console.log("ok explicit empty-plane diagnostics persist across sampler instances; unexplained missing output remains an error");

if(process.env.THERMAL_SAMPLE_CASE){
 const caseDir=process.env.THERMAL_SAMPLE_CASE;
 const metadata=JSON.parse(readFileSync(join(caseDir,".thermal/case.json"),"utf8")) as CaseMeta;
 const time=readdirSync(caseDir).filter(n=>/^\d+(\.\d+)?$/.test(n)).sort((a,b)=>Number(b)-Number(a))[0];
 const run=JSON.parse(readFileSync(join(caseDir,".thermal/run.json"),"utf8"));
 const regions=metadata.plan.regions;
 const files=[join(caseDir,".thermal/case.json"),join(caseDir,".thermal/run.json"),join(caseDir,"system/controlDict"),...regions.flatMap(r=>[join(caseDir,time,r.name,"T"),...["points","faces","owner","neighbour","boundary"].map(f=>join(caseDir,"constant",r.name,"polyMesh",f))])];
 const hashes=()=>files.map(f=>createHash("sha256").update(readFileSync(f)).digest("hex"));const before=hashes();
 const bounds=[Infinity,-Infinity],extents:number[][]=[];
 for(const region of regions){
  const extent=[Infinity,-Infinity];extents.push(extent);
  const dir=join(caseDir,"VTK-viewer",region.name);
  for(const patch of readdirSync(dir)){const name=readdirSync(join(dir,patch)).find(f=>f.endsWith(".vtk"));if(!name)continue;const v=parseLegacyVtk(readFileSync(join(dir,patch,name),"utf8"));for(let i=2;i<v.points.length;i+=3){bounds[0]=Math.min(bounds[0],v.points[i]*1000);bounds[1]=Math.max(bounds[1],v.points[i]*1000);extent[0]=Math.min(extent[0],v.points[i]*1000);extent[1]=Math.max(extent[1],v.points[i]*1000);}}
 }
 const runtime=findRuntime(homeLayout(process.env.THERMAL_HOME!))!;assert.ok(runtime);
 const liveSampler=new SliceSampler();const start=Date.now();
 const lo=Math.max(...extents.map(e=>e[0])),hi=Math.min(...extents.map(e=>e[1]));
 const requests=regions.map(r=>({...request,region:r.name,runId:run.runId,time,positionMm:hi>lo?(lo+hi)/2:(bounds[0]+bounds[1])/2}));
 const slices=await Promise.all(requests.map(req=>liveSampler.sample(runtime,caseDir,join(scratch,"cache"),metadata,req)));
 assert.ok(slices.some(slice=>slice.patch));
 for(const [index,slice]of slices.entries()){
  if(slice.patch){
   assert.equal(slice.patch.regionKind,regions[index].kind);
   assert.ok(slice.patch.triangles.length>0);for(let i=2;i<slice.patch.positionsMm.length;i+=3)assert.ok(Math.abs(slice.patch.positionsMm[i]-slice.request.positionMm)<1e-4);
   assert.ok(slice.rangeC?.every(Number.isFinite));
  } else assert.equal(slice.rangeC,null);
  assert.equal(await liveSampler.sample(runtime,caseDir,join(scratch,"cache"),metadata,slice.request),slice);
 }
 assert.deepEqual(hashes(),before);
 writeFileSync(join(scratch,"qa.json"),JSON.stringify({requests,bounds,slices:slices.map(slice=>({region:slice.request.region,kind:slice.patch?.regionKind,rangeC:slice.rangeC,triangles:(slice.patch?.triangles.length??0)/3})),elapsedMs:Date.now()-start,preservedFiles:files.length},null,2));
 console.log("ok live OpenFOAM multi-region slices and cache, unchanged source files: "+scratch);
}
