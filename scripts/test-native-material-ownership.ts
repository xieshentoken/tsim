/** Native geometry corruption, partial coverage and exact CAD ON classification. No thermal solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { auditNativeMaterialOwnership } from "../src/engine/cad/native-material-ownership.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { assertMaterialMeshAcceptance } from "../src/engine/cad/material-mesh-acceptance.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { findRuntime } from "../src/engine/runtime.ts";

const root=resolve(import.meta.dirname,".."), output=execFileSync(process.execPath,[join(root,"scripts/test-junction-graft.ts")],{encoding:"utf8",env:process.env});
const positive=JSON.parse(output.trim().split("\n").at(-1)!);const caseDir=positive.caseDir,project=dirname(dirname(caseDir));
const meta=JSON.parse(await readFile(join(caseDir,".thermal/case.json"),"utf8")),report=JSON.parse(await readFile(join(caseDir,".thermal/mesh.json"),"utf8"));
const evidence=JSON.parse(await readFile(join(caseDir,".thermal/cad-material-mesh.json"),"utf8"));
assert.equal(report.materialOwnership.passed,true);assert.equal(report.materialOwnership.uncertain,0);assert.equal(report.materialOwnership.mismatched,0);
await assertMaterialMeshAcceptance(caseDir,meta.spec,report.regions.map((row:{name:string})=>row.name));
const work=await realpath(await mkdtemp(join(tmpdir(),"thermal-native-material-audit-"))),home=homeLayout(join(work,"home"));ensureHome(home);
await symlink(join(process.env.THERMAL_HOME??join(root,".thermal-home"),"runtime"),home.runtime);
const worker=new GeometryWorker(join(home.runtime,"gmsh/gmsh-env.sh"),{env:appCadEnvironment(home,childEnv(home)),script:join(root,"src/engine/cad/worker.py")});
const runtime=findRuntime(home);assert.ok(runtime);
const basis={sourceFile:join(project,meta.spec.geometry.file),sourceSha256:positive.sourceSha256,regions:report.regions,evidence,worker,runtime,workDir:join(work,"geometry")};
await mkdir(basis.workDir);
const partial=join(work,"partial");await cp(caseDir,partial,{recursive:true});
const limited=await auditNativeMaterialOwnership({...basis,caseDir:partial,diagnosticPointBudget:10});
assert.equal(limited.complete,false);assert.equal(limited.passed,false);assert.ok(limited.coverage.omittedCellCentres>0);assert.ok(limited.coverage.omittedNearBoundaryPoints>0);
const batched=join(work,"small-batches");await cp(caseDir,batched,{recursive:true});
const full=await auditNativeMaterialOwnership({...basis,caseDir:batched,nativePointBatchSize:256});
assert.equal(full.passed,true);assert.equal(full.complete,true);assert.equal(full.mode,"complete");assert.ok(full.batchSummaries.length>10);
assert.equal(full.coverage.checkedCellCentres,report.cells);assert.equal(full.coverage.omittedCellCentres,0);assert.equal(full.coverage.omittedNearBoundaryPoints,0);
assert.equal(full.batchSummaries.reduce((sum,row)=>sum+row.matched,0),full.matched);
const cancelled=join(work,"cancelled");await cp(caseDir,cancelled,{recursive:true});
const controller=new AbortController();
await assert.rejects(auditNativeMaterialOwnership({...basis,runtime:undefined,caseDir:cancelled,nativePointBatchSize:256,signal:controller.signal,onProgress:event=>{if(event.phase==="native-material-read-batch")controller.abort();}}),error=>error instanceof Error&&error.name==="AbortError");
const partialManifest=JSON.parse(await readFile(join(cancelled,".thermal/native-material-samples.json"),"utf8"));
assert.ok(partialManifest.coverage.checkedCellCentres>0&&partialManifest.coverage.omittedCellCentres>0);
const sourceCancelled=join(work,"source-cancelled");await cp(caseDir,sourceCancelled,{recursive:true});
const sourceController=new AbortController();
await assert.rejects(auditNativeMaterialOwnership({...basis,caseDir:sourceCancelled,nativePointBatchSize:256,signal:sourceController.signal,onProgress:event=>{if(event.phase==="native-material-classification")sourceController.abort();}}),error=>error instanceof Error&&(error.name==="AbortError"||(error as {code?:string}).code==="aborted"));
const shifted=join(work,"shifted");await cp(caseDir,shifted,{recursive:true});
const points=join(shifted,"constant/metal/polyMesh/points"),original=await readFile(points,"utf8");
await writeFile(points,original.replace(/^\s*\(([-+0-9.eE]+) ([-+0-9.eE]+) ([-+0-9.eE]+)\)\s*$/gm,(_row,x,y,z)=>`(${Number(x)+.01} ${y} ${z})`));
const wrong=await auditNativeMaterialOwnership({...basis,caseDir:shifted});
assert.equal(wrong.passed,false);assert.ok(wrong.mismatched>0);assert.ok(wrong.examples.some(row=>row.category==="mismatched"&&row.region==="metal"));
assert.equal(wrong.coverage.omittedCellCentres,0);assert.ok(wrong.batchSummaries.some(row=>row.mismatched>0));assert.ok(wrong.batchSummaries.some(row=>row.matched>0));
// An independent classifier probe at a known zero-volume shared CAD boundary,
// not a claim that this point is a native cell centroid.
const probe=join(work,"boundary-probe.json");await writeFile(probe,JSON.stringify({rows:[{kind:"classifier-boundary-probe",region:"metal",cell:-1,pointMm:[.05,0,0]}],coverage:{totalCells:1,checkedCellCentres:1,omittedCellCentres:0,totalBoundaryFaces:0,checkedNearBoundaryPoints:0,omittedNearBoundaryPoints:0,stride:1}}));
const boundary=await worker.auditMaterialOwnership({file:basis.sourceFile,sourceSha256:basis.sourceSha256,samplesFile:probe,
	assignments:evidence.regions.flatMap((row:{region:string;sourceBodyIndices:number[]})=>row.sourceBodyIndices.map(index=>({index,region:row.region}))),implicitRegions:["air"],grafts:[],snapshotFile:join(work,"boundary-source.brep")},basis.workDir);
assert.equal(boundary.uncertain,1);assert.equal(boundary.mismatched,0);assert.equal(boundary.passed,false);
assert.equal(boundary.examples[0].reason,"original-cad-ON-numerical-boundary");
console.log(JSON.stringify({passed:true,caseDir,checkedCentres:report.materialOwnership.coverage.checkedCellCentres,checkedNearBoundary:report.materialOwnership.coverage.checkedNearBoundaryPoints,completeSmallBatches:full.batchSummaries.length,shiftedDefiniteMismatches:wrong.mismatched,partialOmitted:limited.coverage.omittedCellCentres,boundaryUncertain:boundary.uncertain}));
