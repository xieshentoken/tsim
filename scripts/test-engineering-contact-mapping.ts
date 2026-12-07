/** Ordinary accepted P3 Case -> the same native/source face audit. No solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile, appendFile, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { engineeringContactMeshContext, auditEngineeringCaseContactMapping } from "../src/engine/cad/engineering-contact-mapping.ts";
import { materialMeshSnapshot } from "../src/engine/cad/material-mesh-acceptance.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

const root=resolve(import.meta.dirname,".."),work=await realpath(await mkdtemp(join(tmpdir(),"thermal-engineering-contact-test-")));
const input=process.env.THERMAL_ENGINEERING_CASE??(()=>{
	const output=execFileSync(process.execPath,[join(root,"scripts/test-junction-graft.ts")],{cwd:root,encoding:"utf8",maxBuffer:8*1024*1024});
	const result=JSON.parse(output.trim().split("\n").filter(line=>line.startsWith("{")).at(-1)!);assert.equal(result.passed,true);return result.caseDir as string;
})();
const caseDir=await realpath(input),projectDir=resolve(caseDir,"../.."),load=async(file:string)=>JSON.parse(await readFile(file,"utf8"));
const meta=await load(join(caseDir,".thermal/case.json")),receipt=await load(join(caseDir,".thermal/material-mesh-acceptance.json"));
const home=homeLayout(join(work,"home"));ensureHome(home);
const boundHome={...home,runtime:homeLayout(process.env.THERMAL_HOME??join(root,".thermal-home")).runtime};
const pair=meta.plan.interfaces.find((pair:string[])=>pair.every(id=>meta.spec.geometry.bodies.some((b:{id:string;role:string})=>b.id===id&&b.role==="solid")));
assert.ok(pair,"The accepted fixture needs one native solid/solid patch");
const options={home:boundHome,projectDir,sourceFile:join(projectDir,meta.spec.geometry.file),sourceSha256:receipt.sourceSha256,spec:meta.spec,caseDir,outputParent:join(work,"audit"),geometryWorkerPath:join(root,"src/engine/cad/worker.py"),expectedNativeMeshSha256:receipt.nativeMeshSha256,selection:{regions:pair as [string,string]},conductivityWPerMK:.02551};
const names=meta.plan.regions.map((r:{name:string})=>r.name),before=await materialMeshSnapshot(caseDir,names);
assert.equal(before,receipt.nativeMeshSha256);
await assert.rejects(lstat(join(caseDir,"candidate-mesh.json")),{code:"ENOENT"});
const invalidOutput=join(caseDir,"contact-audit-must-not-create");
await assert.rejects(auditEngineeringCaseContactMapping({...options,outputParent:invalidOutput}),/outside the original case/);
await assert.rejects(lstat(invalidOutput),{code:"ENOENT"});
const context=await engineeringContactMeshContext(options);
assert.equal(context.kind,"engineering-case");assert.equal((await context.snapshot()).hash,before);
const result=await auditEngineeringCaseContactMapping(options);
assert.equal(result.meshIdentity?.kind,"engineering-case");assert.equal(result.meshIdentity?.nativeMeshSha256,before);
assert.equal(result.meshIdentity?.settingsSha256,receipt.settingsSha256);assert.equal(result.coverage.nativeFacePairingComplete,true);
assert.equal(result.coverage.sourceAreaCoverageCertified,false);assert.ok(result.coverage.pairedFaces>0);
assert.ok(result.proposedFaceContactResistance,"Complete planar native patch should propose a complete source-bound law");
assert.equal(result.proposedFaceContactResistance.faces.length,result.coverage.pairedFaces);
assert.equal(await materialMeshSnapshot(caseDir,names),before,"Contact audit must not change any original engineering Case input");
await assert.rejects(lstat(join(caseDir,"candidate-mesh.json")),{code:"ENOENT"});
await assert.rejects(engineeringContactMeshContext({...options,expectedNativeMeshSha256:"0".repeat(64)}),/identity changed/);
await assert.rejects(engineeringContactMeshContext({...options,sourceSha256:"0".repeat(64)}),/current source/);
const settings=structuredClone(options.spec);settings.title+=" changed";
await assert.rejects(engineeringContactMeshContext({...options,spec:settings}),/settings differ/);
const noRefinement=structuredClone(options.spec);delete noRefinement.mesh.cadBoundaryRefinement;
await assert.rejects(engineeringContactMeshContext({...options,spec:noRefinement}),/explicit CAD material/);

// A byte-identical mesh copy has the same strict results. Only its frozen
// provenance paths and resulting inventory seal are relocated for negative
// mutation checks; the original Case remains untouched.
const copy=join(work,"engineering-copy");await cp(caseDir,copy,{recursive:true});
const graftFile=join(copy,".thermal/junction-grafts.json");
try{
	const grafts=await load(graftFile);for(const graft of grafts)graft.receiptFile=graft.receiptFile.replace(caseDir,copy);
	await writeFile(graftFile,JSON.stringify(grafts));
}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
const copiedHash=await materialMeshSnapshot(copy,names),copiedReceipt=await load(join(copy,".thermal/material-mesh-acceptance.json")),copiedReport=await load(join(copy,".thermal/mesh.json"));
copiedReceipt.nativeMeshSha256=copiedHash;copiedReport.materialMeshAcceptance.nativeMeshSha256=copiedHash;
await writeFile(join(copy,".thermal/material-mesh-acceptance.json"),JSON.stringify(copiedReceipt));await writeFile(join(copy,".thermal/mesh.json"),JSON.stringify(copiedReport));
const copied={...options,caseDir:copy,expectedNativeMeshSha256:copiedHash},verifiedCopy=await engineeringContactMeshContext(copied);
const ownershipFile=join(copy,".thermal/material-ownership.json"),ownershipBytes=await readFile(ownershipFile);
await rm(ownershipFile);await assert.rejects(engineeringContactMeshContext(copied),/material-ownership|ENOENT/);await writeFile(ownershipFile,ownershipBytes);
const incompleteOwnership=JSON.parse(ownershipBytes.toString());incompleteOwnership.complete=false;
await writeFile(ownershipFile,JSON.stringify(incompleteOwnership));await assert.rejects(engineeringContactMeshContext(copied),/complete, unambiguous/);await writeFile(ownershipFile,ownershipBytes);
await appendFile(join(copy,"constant",names[0],"polyMesh/points"),"\n");
await assert.rejects(verifiedCopy.snapshot(),/native mesh changed/);
await assert.rejects(engineeringContactMeshContext(copied),/strict acceptance/);
await writeFile(join(copy,"candidate-mesh.json"),JSON.stringify({sourceHash:options.sourceSha256,regions:names.map((name:string)=>({name}))}));
await assert.rejects(engineeringContactMeshContext(copied),/review grid/);
await rm(join(copy,"candidate-mesh.json"));
copiedReport.quality.regions[0].status="failed";
await writeFile(join(copy,".thermal/mesh.json"),JSON.stringify(copiedReport));
await assert.rejects(engineeringContactMeshContext(copied),/full native strict acceptance/);
assert.equal(await materialMeshSnapshot(caseDir,names),before);
console.log(JSON.stringify({passed:true,sourceKind:result.meshIdentity?.kind,nativeMeshSha256:before,cells:meta.plan.cells,pairedFaces:result.coverage.pairedFaces,proposedFaces:result.proposedFaceContactResistance.faces.length,caseUnchanged:true,work}));
