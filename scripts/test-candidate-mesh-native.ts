/** Real isolated STEP → Cartesian writer → strict OpenFOAM → persisted diagnostic receipt. No solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, symlink, writeFile, stat, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { homeLayout, ensureHome, childEnv } from "../src/platform/home.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { TaskCandidateMesh } from "../src/app/main/simulation-workflow/candidate-mesh.ts";
import type { CandidateMeshReview } from "../src/app/shared/candidate-mesh.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root=resolve(import.meta.dirname,"..");
const runtimeRoot=process.env.THERMAL_HOME??join(root,".thermal-home");
const work=await mkdtemp(join(tmpdir(),"thermal-candidate-native-"));
const home=homeLayout(join(work,"home"));ensureHome(home);
await symlink(join(runtimeRoot,"runtime"),home.runtime);
const project=join(work,"project");await mkdir(project);
const sourceFile=join(project,"fixture.step");
const gmshEnv=join(home.runtime,"gmsh/gmsh-env.sh");
execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"fixture",gmshEnv,`
import os,sys
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber('General.Terminal',0)
gmsh.model.add('isolated-two-box-candidate')
gmsh.model.occ.addBox(0,0,0,8,8,8)
gmsh.model.occ.addBox(12,0,0,8,8,8)
gmsh.model.occ.synchronize()
gmsh.write(sys.argv[1])
gmsh.finalize()
`,sourceFile],{env:childEnv(home),stdio:"pipe"});
const worker=new GeometryWorker(gmshEnv,{env:childEnv(home),script:join(root,"src/engine/cad/worker.py")});
const inventory=await worker.inspect(sourceFile,join(work,"inspect"));
assert.equal(inventory.overlapCheck?.complete,true);assert.equal(inventory.bodies.length,2);
const spec:SimulationSpec={schemaVersion:"0.1",title:"Isolated candidate native test",scale:"device",runtime:{distribution:"esi",version:"v2512"},
	geometry:{kind:"cad",format:"step",file:"fixture.step",units:"mm",unitsConfirmedByUser:true,bodies:inventory.bodies.map((b,i)=>({id:`solid_${i}`,cadName:b.cadName,role:"solid",material:"al"}))},
	materials:{al:{kind:"solid",name:"Aluminium",densityKgPerM3:2700,specificHeatJPerKgK:900,conductivity:{kind:"isotropic",wPerMK:200},source:{kind:"library",libraryId:"al6063"}},air:{kind:"fluid",name:"Air",preset:"air"}},
	fluidDomain:{kind:"enclosure",material:"air",paddingMm:{xMin:4,xMax:4,yMin:4,yMax:4,zMin:4,zMax:4}},
	heatSources:[],boundaries:[],interfaces:[],assumptions:[],physics:{time:{kind:"steady"},flowRegime:"laminar",gravity:{kind:"off"},radiation:"none",initialTemperatureC:25},
	mesh:{mesher:"auto",resolution:"coarse",maxCells:100_000,boundaryLayers:false},outputs:{metrics:["maxTemperature"],probes:[]}};
const originalSpec=JSON.stringify(spec),sourceSha256=(await inspectedSource(sourceFile)).sha256,identity="a".repeat(64);
const basis=async(request:string)=>{assert.equal(request,identity);return{identity,sourceFile,sourceSha256,spec};};
let service=new TaskCandidateMesh(home,project,"native-candidate-test",basis,join(root,"src/engine/cad/worker.py"));
async function settled():Promise<CandidateMeshReview>{
	const deadline=Date.now()+180_000;
	while(Date.now()<deadline){const view=await service.view(identity);if(view&&!['generating','checking'].includes(view.status))return view;await new Promise(resolve=>setTimeout(resolve,100));}
	throw new Error("Native candidate operation timed out.");
}
await service.generate(identity,4);
let generated=await settled();assert.equal(generated.status,"ready",generated.message);assert.equal(generated.regions.length,3);assert.ok(generated.caseDir);
await service.check(identity,generated.id);
const checked=await settled();assert.equal(checked.status,"passed",checked.message);assert.equal(checked.quality?.regions.length,3);assert.ok(checked.quality?.regions.every(r=>r.status==='passed'&&r.cells!>0));
assert.ok(checked.strictReceiptFile);
const firstReceiptBytes=await readFile(checked.strictReceiptFile!);
assert.equal((await stat(checked.strictReceiptFile!)).mode&0o222,0,"retained strict receipt is read-only");
const log=await readFile(checked.logFile!,"utf8");assert.match(log,/Enabling all geometry checks/);assert.match(log,/Enabling all \(cell, face, edge, point\) topology checks/);
assert.equal(await service.reviewGridView(identity),undefined);
await assert.rejects(()=>service.stageReviewGrid(identity,generated.id,"0".repeat(64)),/strict checks pass/);
await service.stageReviewGrid(identity,generated.id,checked.meshSha256!);
const stagedA=await service.reviewGridView(identity);assert.equal(stagedA?.status,"current");assert.equal(stagedA?.selection?.caseDir,generated.caseDir);
const legacyStrictFile=checked.strictReceiptFile!.replace(/\.json$/,"-legacy.json");
const legacyStrict={...JSON.parse(firstReceiptBytes.toString()),strictReceiptFile:legacyStrictFile};delete legacyStrict.settingsBound;
await writeFile(legacyStrictFile,JSON.stringify(legacyStrict),{mode:0o444,flag:"wx"});
await writeFile(checked.receiptFile,JSON.stringify(legacyStrict));
service=new TaskCandidateMesh(home,project,"native-candidate-test",basis);
assert.equal((await service.view(identity))?.settingsBound,true,"legacy settings provenance is freshly verified against the manifest");
await service.stageReviewGrid(identity,generated.id,checked.meshSha256!);
assert.equal((await service.reviewGridView(identity))?.status,"current","legacy strict receipt without settingsBound remains stageable through fresh verification");
const copiedCase=join(project,"grid-b");await cp(generated.caseDir!,copiedCase,{recursive:true});
await service.select(identity,copiedCase);const candidateB=await service.view(identity);
assert.equal((await service.reviewGridView(identity))?.selection?.candidateId,generated.id,"selecting candidate B does not replace staged grid A");
await service.check(identity,candidateB!.id);const checkedB=await settled();assert.equal(checkedB.status,"passed",checkedB.message);
const whileB=await service.reviewGridView(identity);assert.equal(whileB?.selection?.candidateId,generated.id);assert.equal(whileB?.candidate?.caseDir,generated.caseDir);
assert.ok((await service.reviewProgress(identity))?.evidence.includes(generated.caseDir!),"main stage evidence belongs to selected A rather than B");
await service.stageReviewGrid(identity,checkedB.id,checkedB.meshSha256!);
assert.equal((await service.reviewGridView(identity))?.selection?.candidateId,checkedB.id,"replacement is explicit");
const bPoints=join(checkedB.caseDir!,"constant",checkedB.regions[0],"polyMesh/points");await appendFile(bPoints,"\n");
assert.equal((await service.reviewGridView(identity))?.status,"stale","native metadata changes after staging invalidate the selected grid");
await assert.rejects(()=>service.stageReviewGrid(identity,checkedB.id,checkedB.meshSha256!),/strict checks pass/);
await service.check(identity,checkedB.id);const refreshedB=await settled();assert.equal(refreshedB.status,"passed",refreshedB.message);
await service.stageReviewGrid(identity,refreshedB.id,refreshedB.meshSha256!);
spec.mesh.maxCells++;
assert.equal((await service.reviewGridView(identity))?.status,"stale","current settings changes invalidate the selection");
await assert.rejects(()=>service.stageReviewGrid(identity,refreshedB.id,refreshedB.meshSha256!),/different simulation settings/);
spec.mesh.maxCells--;
await service.clearReviewGrid(identity);assert.equal(await service.reviewGridView(identity),undefined);
const clearedReopen=new TaskCandidateMesh(home,project,"native-candidate-test",basis);assert.equal(await clearedReopen.reviewGridView(identity),undefined);
await service.stageReviewGrid(identity,refreshedB.id,refreshedB.meshSha256!);
const selectedReopen=new TaskCandidateMesh(home,project,"native-candidate-test",basis);assert.equal((await selectedReopen.reviewGridView(identity))?.selection?.candidateId,refreshedB.id);
assert.equal((await service.reviewGridView("b".repeat(64)))?.status,"stale","identity changes do not reuse a selected grid");
await service.select(identity,generated.caseDir!);generated={...generated,id:(await service.view(identity))!.id};
await service.check(identity,generated.id);assert.equal((await settled()).status,"passed");
const reloaded=new TaskCandidateMesh(home,project,"native-candidate-test",basis);
assert.equal((await reloaded.view(identity))?.status,"passed","source-bound strict receipt survives reopen");
const display=await service.preview(identity,generated.id);assert.ok(display.sampledFaces>0&&display.sampledFaces<=60_000);assert.equal(display.bundle.patches.every(p=>p.regionKind==='solid'),true);
const patch=checked.boundaries!.find(p=>p.neighbour&&p.faces>0)!;
const selected=await service.preview(identity,generated.id,{region:patch.region,patch:patch.name});assert.ok(selected.bundle.patches.length===1);assert.ok(selected.sampledFaces>0);
await appendFile(join(generated.caseDir!,"constant",generated.regions[0],"polyMesh/points"),"\n");
assert.equal((await reloaded.view(identity))?.status,"failed","changed native mesh invalidates saved PASS");
assert.equal((await service.reviewGridView(identity))?.selection?.candidateId,refreshedB.id,"changing unselected grid A does not change selected grid B");
const pointsFile=join(generated.caseDir!,"constant",generated.regions[0],"polyMesh/points");
const validPoints=await readFile(pointsFile,"utf8");
const pointLines=validPoints.split("\n"),listStart=pointLines.findIndex(line=>line.trim()==="(");
assert.ok(listStart>=0);pointLines[listStart+1]=pointLines[listStart+2];
await writeFile(pointsFile,pointLines.join("\n"));
await service.check(identity,generated.id);
const nativeFailure=await settled();assert.equal(nativeFailure.status,"failed","real collapsed native point must fail strict checks");
assert.ok(nativeFailure.strictReceiptFile);const failedReceiptBytes=await readFile(nativeFailure.strictReceiptFile!);
assert.equal(JSON.parse(failedReceiptBytes.toString()).status,"failed");
await writeFile(pointsFile,validPoints);
const manifestFile=join(generated.caseDir!,"candidate-mesh.json");
const legacyManifest=JSON.parse(await readFile(manifestFile,"utf8"));
await writeFile(manifestFile,JSON.stringify({...legacyManifest,settingsSha256:"0".repeat(64)}));
await assert.rejects(service.select(identity,generated.caseDir!),/different simulation settings/);
delete legacyManifest.settingsSha256;
delete legacyManifest.regions.find((row:{name:string})=>row.name==='air').bodyId;
delete legacyManifest.geometryEvidence;
await writeFile(manifestFile,JSON.stringify(legacyManifest));
await service.select(identity,generated.caseDir!);
const selectedCandidate=await service.view(identity);assert.equal(selectedCandidate?.status,"ready");
await service.check(identity,selectedCandidate!.id);
const finalReceipt=await settled();assert.equal(finalReceipt.status,"passed",finalReceipt.message);
await assert.rejects(()=>service.stageReviewGrid(identity,finalReceipt.id,finalReceipt.meshSha256!),/no exact current-settings provenance/);
assert.equal((await service.reviewGridView(identity))?.selection?.candidateId,refreshedB.id);
assert.deepEqual(await readFile(checked.strictReceiptFile!),firstReceiptBytes,"later checks preserve successful history");
assert.deepEqual(await readFile(nativeFailure.strictReceiptFile!),failedReceiptBytes,"later checks preserve failed history");
assert.equal(JSON.stringify(spec),originalSpec);assert.equal((await inspectedSource(sourceFile)).sha256,sourceSha256);
console.log(JSON.stringify({passed:true,work,regions:checked.quality?.regions.map(r=>({name:r.name,cells:r.cells,status:r.status})),sampledFaces:display.sampledFaces,selectedPatch:patch.name,sourceAndSettingsPreserved:true,modifiedMeshInvalidatesPass:true,nativeFailureRetainedImmutably:true,explicitHashedReviewGridStage:true,selectedGridIndependentOfOtherCandidate:true,legacyStagingFreshlyVerified:true,legacyManifestSelectedAndStrictlyChecked:true,logFile:finalReceipt.logFile,receiptFile:finalReceipt.receiptFile},null,2));
