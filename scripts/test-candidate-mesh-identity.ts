/** Filesystem identity/reopen regression only. Native quality is tested separately. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateMeshFileInventory, candidateMeshSnapshot, candidateFileInventoryMatches } from "../src/engine/foam/candidate-mesh-identity.ts";
import { CurrentReviewGridStore } from "../src/app/main/simulation-workflow/current-review-grid.ts";
import { TaskCandidateMesh } from "../src/app/main/simulation-workflow/candidate-mesh.ts";
import type { CandidateMeshReview } from "../src/app/shared/candidate-mesh.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const work=await realpath(await mkdtemp(join(tmpdir(),"thermal-candidate-identity-")));
const identity="a".repeat(64),sourceSha256="b".repeat(64),settingsSha256="c".repeat(64),regions=["solid","air"];
const nativeFiles=["points","faces","owner","neighbour","boundary"];
async function writeMesh(folder:string){
	await mkdir(folder,{recursive:true});
	for(const file of nativeFiles)await writeFile(join(folder,file),file==="boundary"?"FoamFile {version 2.0; format ascii; class polyBoundaryMesh; object boundary;}\n0\n(\n)\n":`FoamFile {version 2.0; format ascii; class ${file==="points"?"vectorField":file==="faces"?"faceList":"labelList"}; object ${file};}\n0\n(\n)\n`);
}
async function fixture(name:string,parent:boolean){
	const project=join(work,name),caseDir=join(project,"case"),folder=join(project,".thermal/simulation-workflow/identity/candidate-mesh");
	await mkdir(join(caseDir,"system"),{recursive:true});await mkdir(folder,{recursive:true});
	for(const region of regions)await writeMesh(join(caseDir,"constant",region,"polyMesh"));
	if(parent)await writeMesh(join(caseDir,"constant/polyMesh"));
	await writeFile(join(caseDir,"candidate-mesh.json"),JSON.stringify({sourceHash:sourceSha256,settingsSha256,regions:regions.map(name=>({name}))}));
	await writeFile(join(caseDir,"constant/regionProperties"),"regions (solid (solid) fluid (air));\n");
	await writeFile(join(caseDir,"system/controlDict"),"application checkMesh;\n");
	const snapshot=await candidateMeshSnapshot(caseDir,regions,new AbortController().signal);
	const expected=["candidate-mesh.json","constant/regionProperties","system/controlDict",...(parent?nativeFiles.map(f=>`constant/polyMesh/${f}`):[]),...regions.flatMap(r=>nativeFiles.map(f=>`constant/${r}/polyMesh/${f}`))];
	assert.deepEqual(snapshot.files.map(row=>row.file),expected,"existing fingerprint sequence must not change");
	const legacyHash=createHash("sha256");
	for(const file of expected)legacyHash.update(file+createHash("sha256").update(await readFile(join(caseDir,file))).digest("hex"));
	assert.equal(snapshot.hash,legacyHash.digest("hex"),"existing receipt hashes remain byte-compatible");
	const receiptFile=join(folder,"receipt.json"),strictReceiptFile=join(folder,"check-identity.json");
	const receipt:CandidateMeshReview={id:name,identity,status:"passed",message:"Identity-storage test fixture, not native quality evidence",sourceSha256,settingsSha256,regions:[...regions],cells:2,caseDir,receiptFile,strictReceiptFile,meshSha256:snapshot.hash,checkedFiles:snapshot.files,
		quality:{mode:"strict",passed:true,exitCode:0,regions:regions.map(name=>({name,status:"passed",cells:1,findings:[]})),problems:[]}};
	await writeFile(receiptFile,JSON.stringify(receipt));await writeFile(strictReceiptFile,JSON.stringify(receipt));
	const store=new CurrentReviewGridStore(folder);
	await store.select({version:1,candidateId:receipt.id,identity,sourceSha256,settingsSha256,meshSha256:snapshot.hash,caseDir,strictReceiptFile,selectedAt:new Date().toISOString(),cells:2,regions:[...regions]});
	const reopen=()=>new CurrentReviewGridStore(folder).view(identity,undefined,async()=>true);
	assert.equal((await reopen())?.status,"current");assert.equal((await reopen())?.status,"current");
	return{project,caseDir,folder,receipt,snapshot,reopen};
}
for(const parent of [false,true]){
	const f=await fixture(`valid-${parent}`,parent);
	assert.equal((await candidateMeshFileInventory(f.caseDir,regions)).length,parent?18:13);
	assert(candidateFileInventoryMatches(await candidateMeshFileInventory(f.caseDir,regions),f.snapshot.files));
	assert(!candidateFileInventoryMatches(await candidateMeshFileInventory(f.caseDir,regions),[...f.snapshot.files.slice(1),f.snapshot.files[1]]));
}
const mutations:Array<[string,boolean,(f:Awaited<ReturnType<typeof fixture>>)=>Promise<unknown>]>= [
	["add-parent",false,f=>writeMesh(join(f.caseDir,"constant/polyMesh"))],
	["add-empty-parent",false,f=>mkdir(join(f.caseDir,"constant/polyMesh"))],
	["remove-parent",true,f=>rm(join(f.caseDir,"constant/polyMesh"),{recursive:true})],
	["remove-parent-file",true,f=>rm(join(f.caseDir,"constant/polyMesh/owner"))],
	["tamper-parent-file",true,f=>appendFile(join(f.caseDir,"constant/polyMesh/points"),"\n")],
	["nested-parent-layout",true,f=>mkdir(join(f.caseDir,"constant/polyMesh/polyMesh"))],
	["add-region",true,f=>writeMesh(join(f.caseDir,"constant/extra/polyMesh"))],
	["remove-region",false,f=>rm(join(f.caseDir,"constant/solid"),{recursive:true})],
	["rename-region",true,f=>rename(join(f.caseDir,"constant/solid"),join(f.caseDir,"constant/renamed"))],
	["manifest-regions",true,f=>writeFile(join(f.caseDir,"candidate-mesh.json"),JSON.stringify({sourceHash:sourceSha256,settingsSha256,regions:[{name:"other"}]}))],
	["region-properties",false,f=>writeFile(join(f.caseDir,"constant/regionProperties"),"regions (solid (other) fluid (air));\n")],
	["linked-parent",false,async f=>{const linked=join(f.project,"linked-parent");await writeMesh(linked);await symlink(linked,join(f.caseDir,"constant/polyMesh"));}],
	["linked-parent-file",true,async f=>{const path=join(f.caseDir,"constant/polyMesh/points"),target=join(f.project,"points");await rename(path,target);await symlink(target,path);}],
	["hardlinked-parent-file",true,f=>link(join(f.caseDir,"constant/polyMesh/points"),join(f.project,"points-link"))],
];
for(const [name,parent,mutate] of mutations){
	const f=await fixture(name,parent);await mutate(f);
	assert.equal((await f.reopen())?.status,"stale",name);assert.equal((await f.reopen())?.status,"stale",`${name} on repeated reopen`);
	const service=new TaskCandidateMesh(undefined,f.project,"identity",async()=>({identity,sourceFile:"unused identity-storage fixture",sourceSha256,spec:{} as SimulationSpec}));
	assert.equal((await service.view(identity))?.status,"failed",`${name} invalidates active candidate metadata too`);
}
const illegal=await fixture("illegal-input",false);
await assert.rejects(()=>candidateMeshFileInventory(illegal.caseDir,["air","air"]),/unique legal/);
await assert.rejects(()=>candidateMeshFileInventory(illegal.caseDir,["..","solid"]),/unique legal/);
console.log(JSON.stringify({passed:true,work,scope:"Native path identity and metadata/reopen only",compatibleParentAndNoParentHashes:true,staleMutations:mutations.map(([name])=>name)}));
