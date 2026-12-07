/** Real STEP/native strict/binary mesh → independent Case → native two-iteration smoke. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { TaskCandidateMesh } from "../src/app/main/simulation-workflow/candidate-mesh.ts";
import { buildReviewGridCase, REVIEW_GRID_APPLICATION, type ReviewGridCaseSource } from "../src/engine/export/review-grid-case.ts";
import { findRuntime, shellQuote } from "../src/engine/runtime.ts";
import { sha } from "../src/engine/export/snapshot.ts";
import type { CandidateMeshReview } from "../src/app/shared/candidate-mesh.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root=resolve(import.meta.dirname,".."),work=await realpath(await mkdtemp(join(tmpdir(),"thermal-review-grid-case-")));
const home=homeLayout(join(work,"home"));ensureHome(home);
await symlink(join(process.env.THERMAL_HOME??join(root,".thermal-home"),"runtime"),home.runtime);
const runtime=findRuntime(home);assert(runtime);
const run=async(command:string,name:string,cwd:string)=>{const result=await runtime.run(command,{cwd,logFile:join(work,name+".log")});assert.equal(result.code,0,result.output);return result;};
const project=join(work,"project");await mkdir(project);
const sourceFile=join(project,"source.step"),gmshEnv=join(home.runtime,"gmsh/gmsh-env.sh"),workerScript=join(root,"src/engine/cad/worker.py");
execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"fixture",gmshEnv,`
import os,sys
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber('General.Terminal',0)
gmsh.model.add('review-grid-case-native')
gmsh.model.occ.addBox(0,0,0,8,8,8)
gmsh.model.occ.addBox(12,0,0,8,8,8)
gmsh.model.occ.synchronize()
gmsh.write(sys.argv[1])
gmsh.finalize()
`,sourceFile],{env:childEnv(home),stdio:"pipe"});
const inventory=await new GeometryWorker(gmshEnv,{env:childEnv(home),script:workerScript}).inspect(sourceFile,join(work,"inspect"));
const spec:SimulationSpec={schemaVersion:"0.1",title:"Isolated review-grid validation smoke",scale:"device",runtime:{distribution:"esi",version:"v2512"},
	geometry:{kind:"cad",format:"step",file:"source.step",units:"mm",unitsConfirmedByUser:true,bodies:inventory.bodies.map((b,i)=>({id:`solid_${i}`,cadName:b.cadName,role:"solid",material:"al"}))},
	materials:{al:{kind:"solid",name:"Aluminium",densityKgPerM3:2700,specificHeatJPerKgK:900,conductivity:{kind:"isotropic",wPerMK:200},emissivity:.9,source:{kind:"library",libraryId:"al6063"}},air:{kind:"fluid",name:"Air",preset:"air"}},
	fluidDomain:{kind:"enclosure",material:"air",paddingMm:{xMin:4,xMax:4,yMin:4,yMax:4,zMin:4,zMax:4}},
	heatSources:[{id:"heater",body:"solid_0",powerW:.001}],boundaries:(["xMin","xMax","yMin","yMax","zMin","zMax"] as const).map(face=>({id:`amb_${face}`,where:{kind:"domainFace",face},condition:{kind:"fixedTemperature",temperatureC:40}})),
	interfaces:[],assumptions:[],physics:{time:{kind:"steady"},flowRegime:"laminar",gravity:{kind:"on",directionDown:[0,0,-1]},radiation:"fvDOM",initialTemperatureC:40},
	mesh:{mesher:"auto",resolution:"coarse",maxCells:100_000,boundaryLayers:false},outputs:{metrics:["maxTemperature"],probes:[]}};
const sourceSha256=(await inspectedSource(sourceFile)).sha256,identity="a".repeat(64);
const service=new TaskCandidateMesh(home,project,"adapter-native",async()=>({identity,sourceFile,sourceSha256,spec}),workerScript);
async function settled():Promise<CandidateMeshReview>{const deadline=Date.now()+180_000;while(Date.now()<deadline){const v=await service.view(identity);if(v&&!['generating','checking'].includes(v.status))return v;await new Promise(r=>setTimeout(r,100));}throw new Error("Native fixture timeout");}
await service.generate(identity,4);let candidate=await settled();assert.equal(candidate.status,"ready",candidate.message);
await service.check(identity,candidate.id);candidate=await settled();assert.equal(candidate.status,"passed",candidate.message);
for(const region of candidate.regions){
	const conversion=join(work,`convert-${region}`);
	await mkdir(join(conversion,"constant"),{recursive:true});
	await cp(join(candidate.caseDir!,"constant",region,"polyMesh"),join(conversion,"constant/polyMesh"),{recursive:true});
	await cp(join(candidate.caseDir!,"system"),join(conversion,"system"),{recursive:true});
	await run("foamDictionary system/controlDict -entry writeFormat -set binary && foamFormatConvert -constant",`binary-conversion-${region}`,conversion);
	await cp(join(conversion,"constant/polyMesh"),join(candidate.caseDir!,"constant",region,"polyMesh"),{recursive:true});
}
// Real review grids may retain generic exterior patches. Adapt only the copied
// validation Case to the declared fixed-temperature/no-slip wall classification.
const airBoundary=join(candidate.caseDir!,"constant/air/polyMesh/boundary");
const genericExterior=(await readFile(airBoundary,"utf8")).replace(/\btype\s+wall;/g,"type patch;");
await writeFile(airBoundary,genericExterior);
await service.select(identity,candidate.caseDir!);candidate=(await service.view(identity))!;
await service.check(identity,candidate.id);candidate=await settled();assert.equal(candidate.status,"passed",candidate.message);
const source:ReviewGridCaseSource={caseDir:candidate.caseDir!,meshSha256:candidate.meshSha256!,sourceSha256,settingsSha256:candidate.settingsSha256,strictReceiptFile:candidate.strictReceiptFile!,regions:candidate.regions,cells:candidate.cells!};
const originalPoints=await readFile(join(source.caseDir,"constant/air/polyMesh/points"));assert.match(originalPoints.subarray(0,1024).toString(),/format\s+binary;/);
const outputParent=join(work,"outputs");await mkdir(outputParent);
const options={home,projectDir:project,source,spec,outputParent,interfaceModel:"declared-or-zero-resistance-validation" as const};
const built=await buildReviewGridCase(options);
assert.equal(built.summary.regions,3);assert.equal(built.summary.exteriorBoundaries,6);assert.equal(built.summary.totalPowerW,.001);
assert.equal(built.application,REVIEW_GRID_APPLICATION);assert.equal(built.serialOnly,true);
assert.deepEqual(await readFile(join(built.caseDir,"constant/air/polyMesh/points")),originalPoints,"binary topology copied exactly");
assert(!built.packageFiles.some(path=>path.startsWith("constant/polyMesh/")||path.startsWith("0.orig/")||/\.step$/i.test(path)));
const manifest=JSON.parse(await readFile(built.inputManifestFile,"utf8"));
for(const file of manifest.files){const bytes=await readFile(join(built.caseDir,file.path));assert.equal(bytes.length,file.bytes);assert.equal(sha(bytes),file.sha256);}
const metadata=JSON.parse(await readFile(built.validationReceiptFile,"utf8"));assert.equal(metadata.formalResultAdoption,false);assert.equal(metadata.physics.gravity.kind,"on");assert.equal(metadata.physics.radiation,"fvDOM");
assert.equal(metadata.patchTypeChanges.length,6);assert(metadata.patchTypeChanges.every((change:any)=>change.from==="patch"&&change.to==="wall"));
assert.equal((await readFile(airBoundary,"utf8")),genericExterior,"native source patch classification remains unchanged");
const smoke=join(work,"smoke");await cp(built.caseDir,smoke,{recursive:true});
await run("foamDictionary system/controlDict -entry endTime -set 2 && foamDictionary system/controlDict -entry writeInterval -set 2","smoke-limit",smoke);
const applicationPath=process.env.REVIEW_GRID_SOLVER;
let executable=applicationPath;
if(!executable){
	const build=join(work,"runtime-build");
	await run(`python3 ${shellQuote(join(built.caseDir,"runtime/build-component-cht.py"))} --openfoam-root "$WM_PROJECT_DIR" --output ${shellQuote(build)} --build`,"runtime-build",work);
	executable=join(build,"bin",REVIEW_GRID_APPLICATION);
}
const runtimeManifest=JSON.parse(await readFile(join(dirname(dirname(executable)),"build-manifest.json"),"utf8"));
for(const asset of ["build-component-cht.py","componentPressure.H"])assert.equal(sha(await readFile(join(built.caseDir,"runtime",asset))),runtimeManifest.overlaySha256[asset]);
await run(`${shellQuote(executable)} -noFunctionObjects`,"native-smoke",smoke);
const log=await readFile(join(work,"native-smoke.log"),"utf8");assert.match(log,/Time = 2/);assert.match(log,/End\s*$/);assert.doesNotMatch(log,/FOAM FATAL|(?:^|\n)Floating point exception(?:\s|$)/);
await assert.rejects(()=>buildReviewGridCase({...options,source:{...source,sourceSha256:"0".repeat(64)}}),/different current STEP/);
await assert.rejects(()=>buildReviewGridCase({...options,spec:{...spec,materials:{...spec.materials,al:spec.materials.air}}}),/Complete thermal settings/);
assert.deepEqual(await readFile(join(source.caseDir,"constant/air/polyMesh/points")),originalPoints,"native source preserved");
console.log(JSON.stringify({passed:true,work,cells:built.cells,binaryNativeMeshPreserved:true,strictNativeRegions:source.regions.length,application:built.application,summary:built.summary,nativeSmokeIterations:2,physicalAdoption:false,sourceAndPackagePreserved:true},null,2));
