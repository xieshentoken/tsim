import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ProjectState } from "../src/agent/project-state.ts";
import { TaskModelReview } from "../src/app/main/simulation-workflow/model-operation-review.ts";
import { adoptLocalJunction } from "../src/app/main/simulation-workflow/interface-refinement.ts";
import { protectOutsideSourceFaces } from "../src/app/main/simulation-workflow/cad-preprocessing-protection.ts";
import { localCandidateBindings, uniqueSourceRegionBodies } from "../src/app/main/simulation-workflow/cad-preprocessing-bindings.ts";
import { mapBodies } from "../src/engine/cad/plan.ts";
import { writeWorkflowRecord, readNativeJson } from "../src/app/main/simulation-workflow/execution-store.ts";
import { projectGeometryDirectory } from "../src/engine/cad/project-diagnostics.ts";
import type { ThermalDomainPreview } from "../src/engine/cad/thermal-domain-preview.ts";
import type { SimulationEngine } from "../src/engine/types.ts";
import type { CadPreprocessingIssue } from "../src/app/shared/cad-preprocessing.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const project=await realpath(await mkdtemp(join(tmpdir(),"thermal-cad-binding-"))),sourceSha256="a".repeat(64);
const state=new ProjectState(project,"v2512"),spec=JSON.parse(await readFile(resolve("examples/cold-plate.spec.json"),"utf8")) as SimulationSpec;
spec.boundaries=[{id:"in",where:{kind:"domainFace",face:"xMin"},condition:{kind:"inlet",temperatureC:25,flow:{kind:"velocity",mPerS:1}}},
	{id:"out",where:{kind:"domainFace",face:"xMax"},condition:{kind:"outlet",gaugePressurePa:0}}];
spec.assumptions.push({path:"/mesh",source:"default",rationale:"Retain the existing mesh resolution assumption."});
state.restoreDraft({...spec});
if(spec.geometry.kind!=="cad")throw new Error("CAD fixture required.");
const inspected=["reserved","remaining"].map((cadName,index)=>({index,cadName,volumeMm3:1,minMm:[index,0,0] as [number,number,number],maxMm:[index+1,1,1] as [number,number,number],thinnestMm:1,boxShaped:true}));
const rules={...spec.geometry,bodies:[{id:"specific",cadName:"reserved",role:"solid" as const,material:"copper"},{id:"fallback",cadName:"*",role:"solid" as const,material:"copper"}]};
assert.deepEqual([...uniqueSourceRegionBodies(rules,inspected)],[['specific',0],['fallback',1]]);
assert.deepEqual([...uniqueSourceRegionBodies(rules,inspected)],mapBodies(rules,{lengthUnit:"mm",bodies:inspected,overlaps:[]}).map(body=>[body.id,body.indices[0]]));
assert.deepEqual([...uniqueSourceRegionBodies(rules,[inspected[0]])],[['specific',0]]); // Later wildcard cannot claim the same instance.
const ignored={...rules,bodies:[{...rules.bodies[0],role:"ignore" as const},rules.bodies[1]]};
assert.deepEqual([...uniqueSourceRegionBodies(ignored,inspected)],[['fallback',1]]);
assert.deepEqual([...uniqueSourceRegionBodies({...rules,bodies:[rules.bodies[1],rules.bodies[0]]},[inspected[0]])],[['fallback',0]]);
const review=new TaskModelReview(state,"ports",{} as SimulationEngine,()=>({file:spec.geometry.kind==="cad"?spec.geometry.file:"",sha256:sourceSha256,revision:0}),()=>undefined,()=>{},()=>undefined,async()=>{},(_next,save)=>save());
const identity=review.view()!.identity,previewIdentity=review.view()!.previewIdentity;
const face=(id:string,regionId:string,role:"boundary"|"inlet"|"outlet",patchId:string,side:"xMin"|"xMax"|"zMin"|"zMax")=>({id,regionId,patchId,role,areaMm2:1,centerMm:[0,0,0],normal:[1,0,0],faceTags:[1],selector:{kind:"domainFace",face:side}});
const data={identity:{geometrySha256:sourceSha256},regions:[{id:"water",kind:"fluid",sourceBodyIndices:[]},{id:"other",kind:"fluid",sourceBodyIndices:[]}],
	faces:[face("in-face","water","inlet","in","xMin"),face("out-face","water","outlet","out","xMax"),face("spare","water","boundary","spare","zMax"),
		face("wrong-fluid","other","boundary","other","zMin")]} as unknown as ThermalDomainPreview;
(review as unknown as {loaded:{key:string;data:ThermalDomainPreview}}).loaded={key:previewIdentity,data};
const bindings=review.localPortBindings(identity),inlet=bindings.find(b=>b.id==="boundary:in")!;
assert.ok(inlet.choices.includes("spare"));assert.ok(!inlet.choices.includes("wrong-fluid"));assert.ok(inlet.choices.includes("out-face"));
inlet.candidateRegion="spare";inlet.candidateFaceId="spare";
const changes=review.localPortChanges(identity,bindings);assert.deepEqual(changes.map(c=>[c.path,c.value]),[["/boundaries/0/where",{kind:"domainFace",face:"zMax"}]]);
const before=structuredClone(state.draft),basis={identity,sourceFile:join(project,"source.step"),sourceSha256,workflowSettingsSha256:state.hash(),spec:state.spec()!};
adoptLocalJunction(state,()=>{},basis,{receiptFile:".thermal/checked-receipt.json",receiptSha256:"b".repeat(64)},changes);
assert.ok(state.spec()!.assumptions.some(a=>a.path==="/mesh"&&a.rationale==="Retain the existing mesh resolution assumption."));
assert.deepEqual(state.spec()!.boundaries[0].where,{kind:"domainFace",face:"zMax"});assert.deepEqual(state.draft.heatSources,before.heatSources);
assert.equal(review.localPortBindings(identity).length,0);assert.throws(()=>review.localPortChanges(identity,bindings),/changed/);

state.restoreDraft(before);
const evidenceId=randomUUID(),dir=projectGeometryDirectory(project,".thermal/face-groups"),file=join(dir,`${evidenceId}.json`);
writeWorkflowRecord(file,{fileSha256:sourceSha256,faces:[{bodyIndex:0,boundsMm:[100,100,100,101,101,101]}]});
const group={id:"outside-load",evidenceId,evidenceSha256:readNativeJson(file).hash};
if(spec.geometry.kind!=="cad")throw new Error("CAD fixture required.");
const protectedSpec={...spec,geometry:{...spec.geometry,faceGroups:[group]},boundaries:[{id:"load",where:{kind:"faceGroup" as const,id:group.id},condition:{kind:"surfacePower" as const,powerW:5}}]};
const protectedBasis={...basis,spec:protectedSpec},issue:CadPreprocessingIssue={id:"local",title:"local",severity:"warning",kind:"diagnostic",regions:["coldPlate"],boundsMm:{min:[0,0,0],max:[1,1,1]},precision:"bounds",evidence:{label:"scope",sourceSha256,scope:"test scope"},protection:[]};
let preserved=localCandidateBindings(protectedBasis,issue,true);protectOutsideSourceFaces(project,protectedBasis,issue,preserved);
assert.equal(preserved.find(b=>b.id==="boundary:load")?.status,"protected");
writeWorkflowRecord(file,{fileSha256:sourceSha256,faces:[{bodyIndex:0,boundsMm:[0,0,0,1,1,1]}]});group.evidenceSha256=readNativeJson(file).hash;
preserved=localCandidateBindings(protectedBasis,issue,true);protectOutsideSourceFaces(project,protectedBasis,issue,preserved);assert.equal(preserved.find(b=>b.id==="boundary:load")?.status,"unresolved");
group.evidenceSha256="c".repeat(64);preserved=localCandidateBindings(protectedBasis,issue,true);protectOutsideSourceFaces(project,protectedBasis,issue,preserved);assert.equal(preserved.find(b=>b.id==="boundary:load")?.status,"unresolved");
console.log("PASS native preview face alternatives, same-fluid mapping, atomic local adoption, stale selection and source-bound outside-window surface protection.");
