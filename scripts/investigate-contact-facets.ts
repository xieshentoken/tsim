/** Read-only bounded investigation. Never reruns the whole contact audit or alters a case. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { findRuntime, shellQuote } from "../src/engine/runtime.ts";
import { candidateMeshSnapshot } from "../src/engine/foam/candidate-mesh-identity.ts";
import { readHistoricalFoamList } from "../src/engine/foam/historical-mesh-ascii.ts";
import { contactFaceKey } from "../src/spec/face-contact.ts";
import { contactFacetQuadrature } from "../src/engine/foam/contact-facet-quadrature.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";

const auditPath=process.argv[2];
if(!auditPath)throw new Error("Usage: node scripts/investigate-contact-facets.ts <existing-bound-audit.json> [output-directory]");
const root=resolve(import.meta.dirname,".."),audit=JSON.parse(await readFile(auditPath,"utf8"));
assert.equal(audit.method,"occt-normal-ray-native-polyhedra-v2");
if(process.argv[3]){
	const destination=resolve(process.argv[3]);
	const canonical=existsSync(destination)?await realpath(destination):join(await realpath(dirname(destination)),basename(destination));
	const candidate=await realpath(audit.caseDir);
	assert(canonical!==candidate&&!canonical.startsWith(candidate+sep),"Diagnostic output must be outside the current candidate case.");
}
const nativeHome=homeLayout(process.env.THERMAL_HOME??join(root,".thermal-home"));
const work=await mkdtemp(join(tmpdir(),"thermal-native-contact-facets-"));
const isolated=homeLayout(join(work,"home"));ensureHome(isolated);
const home={...isolated,runtime:nativeHome.runtime};
const runtime=findRuntime(home);assert(runtime,"The native OpenFOAM runtime is required.");
const manifest=JSON.parse(await readFile(join(audit.caseDir,"candidate-mesh.json"),"utf8"));
const regionNames=manifest.regions.map((r:{name:string})=>r.name);
const before=await candidateMeshSnapshot(audit.caseDir,regionNames,new AbortController().signal);
assert.equal(before.hash,audit.candidateSha256,"Existing audit does not match current native candidate.");
console.log("Verified current native identity; selecting existing unresolved witnesses.");
const selected=audit.pairs.flatMap((pair:any)=>["unsupported_native_polygon","unsupported_native_cell"].flatMap(category=>pair.witnesses.filter((w:any)=>w.category===category).slice(0,2)));
assert(selected.length>0&&selected.length<=512,"A bounded unresolved witness set is required.");
const addresses=new Map<string,Map<number,number>>();
const inverse=new Map<string,Map<number,number>>();
for(const region of new Set<string>(selected.flatMap((w:any)=>[w.region,w.neighbour]))){
	const forward=new Map<number,number>(),reverse=new Map<number,number>();let index=0;
	await readHistoricalFoamList(join(audit.caseDir,"constant",region,"polyMesh/faceRegionAddressing"),{object:"faceRegionAddressing",className:/^labelList$/,maxCount:100_000_000,start:()=>({token(token:string){const key=Math.abs(Number(token));assert(Number.isSafeInteger(key)&&key>0);forward.set(index,key);reverse.set(key,index++);return true;}})},4*1024*1024*1024);
	addresses.set(region,forward);inverse.set(region,reverse);
}
const requests=new Set<string>();
for(const face of selected){
	const originalFace=addresses.get(face.region)!.get(face.face);assert(originalFace!==undefined);
	face.neighbourFace=inverse.get(face.neighbour)!.get(originalFace);assert(face.neighbourFace!==undefined,"Reciprocal native face addressing missing.");
	requests.add(`${face.region} ${face.face}`);requests.add(`${face.neighbour} ${face.neighbourFace}`);
}
const tool=join(work,"tool");await mkdir(join(tool,"Make"),{recursive:true});
await copyFile(join(root,"src/engine/foam/contact_native_faces.cpp"),join(tool,"contactNativeFaces.C"));
await writeFile(join(tool,"Make/files"),"contactNativeFaces.C\n\nEXE = contactNativeFaces\n");
await writeFile(join(tool,"Make/options"),"EXE_INC =\nEXE_LIBS = -lOpenFOAM\n");
const build=await runtime.run("wmake",{cwd:tool,logFile:join(work,"build.log")});assert.equal(build.code,0,build.output);
console.log(`Exporting actual OpenFOAM cell/face geometry for ${selected.length} selected witnesses.`);
const selection=join(work,"selection.txt"),nativeFile=join(work,"native-faces.ndjson");
await writeFile(selection,[...requests].join("\n")+"\n");
const exported=await runtime.run(`${shellQuote(join(tool,"contactNativeFaces"))} -case ${shellQuote(audit.caseDir)} -selection ${shellQuote(selection)} -output ${shellQuote(nativeFile)}`,{cwd:work,logFile:join(work,"native-export.log")});assert.equal(exported.code,0,exported.output);
const native=new Map((await readFile(nativeFile,"utf8")).trim().split("\n").map(line=>{const r=JSON.parse(line);return [`${r.region} ${r.face}`,r] as const;}));
const faces=[],rejected=[];
for(const previous of selected){
	const face=native.get(`${previous.region} ${previous.face}`),other=native.get(`${previous.neighbour} ${previous.neighbourFace}`);assert(face&&other);
	assert.equal(contactFaceKey(face.pointsMm),contactFaceKey(other.pointsMm),"Reciprocal native vertex cycles differ.");
	assert(face.cellVolumeMm3>0&&other.cellVolumeMm3>0);
	for(let i=0;i<3;i++)assert(Math.abs(face.areaVectorMm2[i]+other.areaVectorMm2[i])<1e-9*Math.hypot(...face.areaVectorMm2));
	try{faces.push({...face,neighbour:other.region,neighbourFace:other.face,neighbourCellCentreMm:other.cellCentreMm,
		previousCategory:previous.category,quadrature:contactFacetQuadrature(face.pointsMm,face.areaVectorMm2)});}
	catch(error){rejected.push({region:face.region,neighbour:other.region,face:face.face,reason:String(error)});}
}
const facesFile=join(work,"faces.json");await writeFile(facesFile,JSON.stringify(faces));
const output=join(work,"facet-probes.json"),job=join(work,"probe.job.json");
await writeFile(job,JSON.stringify({auditJob:join(dirname(auditPath),"audit.job.json"),auditReceipt:auditPath,candidateSha256:before.hash,facesFile,output}));
const env=appNumericEnvironment(home,appCadEnvironment(home,childEnv(home)));
const result=await promisify(execFile)(join(home.runtime,"python/bin/python3"),["-I","-B",join(root,"src/engine/cad/contact_facet_probe.py"),job],{env,maxBuffer:1024*1024});
console.log(result.stdout.trim());
const voidJob=join(work,"void.job.json"),voidOutput=join(work,"source-void-segments.json");
await writeFile(voidJob,JSON.stringify({probeReport:output,auditJob:join(dirname(auditPath),"audit.job.json"),candidateSha256:before.hash,facesFile,output:voidOutput}));
console.log("Checking the bounded positive segments against every original source solid.");
const voidResult=await promisify(execFile)(join(home.runtime,"python/bin/python3"),["-I","-B",join(root,"src/engine/cad/contact_void_segments.py"),voidJob],{env,maxBuffer:1024*1024});
console.log(voidResult.stdout.trim());
const report=JSON.parse(await readFile(output,"utf8"));
const voidReport=JSON.parse(await readFile(voidOutput,"utf8"));
// A source-gap witness requests refinement only. Its cellSet is written outside
// the case and must be applied to a new copy with fresh source classification.
const neededCells=new Map<string,Set<number>>(),seedCells=new Set<number>(),addressingHashes:Record<string,string>={};
const seededFaces=new Map<string,{region:string;face:number;ownerCell:number;globalCell?:number;cellCentreMm:number[]}>();
for(const segment of voidReport.segments.filter((s:any)=>s.usableAsLocalRefinementWitness)){
	for(const [region,face] of [[segment.regions[0],segment.face],[segment.regions[1],segment.neighbourFace]]){
		const row=native.get(`${region} ${face}`);assert(row);
		seededFaces.set(`${region} ${face}`,row);
		const ids=neededCells.get(region)??new Set<number>();ids.add(row.ownerCell);neededCells.set(region,ids);
	}
}
for(const [region,needed] of neededCells){
	const file=join(audit.caseDir,"constant",region,"polyMesh/cellRegionAddressing"),bytes=await readFile(file);
	addressingHashes[region]=createHash("sha256").update(bytes).digest("hex");let local=0;
	const mapping=new Map<number,number>();
	await readHistoricalFoamList(file,{object:"cellRegionAddressing",className:/^labelList$/,maxCount:100_000_000,start:()=>({token(token:string){const global=Number(token);assert(Number.isSafeInteger(global)&&global>=0&&global<manifest.cells);if(needed.has(local))mapping.set(local,global);local++;return true;}})},1024*1024*1024);
	assert.equal(local,manifest.regions.find((r:any)=>r.name===region).cells);assert.equal(mapping.size,needed.size);
	assert.equal(createHash("sha256").update(await readFile(file)).digest("hex"),addressingHashes[region],"Native cell addressing changed during extraction.");
	for(const row of seededFaces.values())if(row.region===region){row.globalCell=mapping.get(row.ownerCell)!;seedCells.add(row.globalCell);}
}
const sortedCells=[...seedCells].sort((a,b)=>a-b);
await writeFile(join(work,"source-gap-refinement.cellSet"),`FoamFile {version 2.0; format ascii; class cellSet; object sourceGapWitnessRefine;}\n${sortedCells.length}\n(\n${sortedCells.join("\n")}\n)\n`);
await writeFile(join(work,"refinement-seeds.json"),JSON.stringify({schemaVersion:1,sourceSha256:audit.sourceSha256,candidateSha256:before.hash,
	voidReportSha256:createHash("sha256").update(await readFile(voidOutput)).digest("hex"),addressingHashes,cells:sortedCells,faces:[...seededFaces.values()],
	physicalAdoption:false,limits:["Local refinement requests only; global cell labels come from the native cellRegionAddressing files recorded above.","Apply only to a separate exact-hash mesh copy; refinement must be followed by source classification of every new cell, source-void remeasurement and strict native checks. A cellSet alone does not resolve a gap or grant material/contact acceptance."]},null,2));
const after=await candidateMeshSnapshot(audit.caseDir,regionNames,new AbortController().signal);assert.equal(after.hash,before.hash,"Candidate changed; discard diagnostic.");
const summary={method:report.method,sourceSha256:report.sourceSha256,candidateSha256:before.hash,completeNativeHashBeforeAndAfter:true,
	selectedWitnessFaces:selected.length,probedFaces:faces.length,rejected,probes:report.faces.reduce((s:number,f:any)=>s+f.probes.length,0),
	sourceVoidSegments:voidReport.categories,localRefinementWitnesses:voidReport.segments.filter((s:any)=>s.usableAsLocalRefinementWitness).length,
	refinementSeedCells:sortedCells.length,
	globalAuditUnresolvedPairs:audit.pairs.filter((p:any)=>p.categories.unsupported_native_polygon||p.categories.unsupported_native_cell).map((p:any)=>({regions:p.regions,totalFaces:p.totalFaces,unsupportedPolygon:p.categories.unsupported_native_polygon??0,unsupportedCell:p.categories.unsupported_native_cell??0})),
	pairs:[...new Set<string>(report.faces.map((f:any)=>[f.region,f.neighbour].join(" / ")))].map(pair=>{
		const rows=report.faces.filter((f:any)=>[f.region,f.neighbour].join(" / ")===pair), categories:Record<string,number>={};
		for(const f of rows)for(const [k,v] of Object.entries(f.categories))categories[k]=(categories[k]??0)+(v as number);
		const segments=voidReport.segments.filter((s:any)=>s.regions.join(" / ")===pair);
		const witnessedFaces=new Set(segments.filter((s:any)=>s.usableAsLocalRefinementWitness).map((s:any)=>s.face)).size;
		return {pair,faces:rows.length,splitFaces:rows.filter((f:any)=>f.vertices>4).length,maxWarpageMm:Math.max(...rows.map((f:any)=>f.warpageMm)),mixedRawSigns:rows.filter((f:any)=>f.sampledRawSignsMixed).length,mixedResolvedSigns:rows.filter((f:any)=>f.sampledResolvedSignsMixed).length,sourceOwnerMismatch:rows.filter((f:any)=>!f.actualSourceOwnershipAgrees).length,categories,
			sourceFreeSegments:segments.filter((s:any)=>s.status==="source_free_open_segment").length,facesWithUsableVoidWitness:witnessedFaces,facesWithoutUsableVoidWitness:rows.length-witnessedFaces};}),
	limits:report.limits,work};
await writeFile(join(work,"summary.json"),JSON.stringify(summary,null,2));
if(process.argv[3]){const destination=resolve(process.argv[3]);await mkdir(destination,{recursive:true});for(const file of ["summary.json","facet-probes.json","source-void-segments.json","refinement-seeds.json","source-gap-refinement.cellSet","void.job.json","faces.json","native-faces.ndjson","probe.job.json","selection.txt","build.log","native-export.log"])await copyFile(join(work,file),join(destination,file));}
console.log(JSON.stringify(summary,null,2));
