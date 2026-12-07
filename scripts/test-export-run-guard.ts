/** A Stop label is not proof that the process and reconstruction have finished. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { CalculixEngine } from "../src/engine/calculix/engine.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import { caseInputsHash } from "../src/app/main/simulation-workflow/execution-store.ts";
import type { RuntimeAdapter, CommandResult } from "../src/engine/runtime.ts";
import { writeSolverPrecheckFixture } from "./lib/solver-precheck-fixture.ts";

const project=realpathSync(mkdtempSync(join(tmpdir(),"thermal-run-guard-")));
const child=Object.assign(new EventEmitter(),{exitCode:null as number|null,kill:()=>true});
let solverStarts = 0;
let finishReconstruction!:(value:CommandResult)=>void,reconstructing=false;
const runtime:RuntimeAdapter={description:"Controlled child lifetime; no solver",start:()=>{ solverStarts++; return child as unknown as ChildProcess; },async run(command){
	if(command.startsWith("reconstructPar")){reconstructing=true;return new Promise(resolve=>{finishReconstruction=resolve;});}
	return {code:0,output:""};
}};
const spec=JSON.parse(readFileSync("tutorials/02-heated-plate/spec.json","utf8")),built=buildCase(spec);
const dir=join(project,"cases/heat" );mkdirSync(join(dir,".thermal"),{recursive:true});
writeFileSync(join(dir,".thermal/case.json"),JSON.stringify({spec,plan:built.plan,monitors:built.monitors,maxIterations:built.maxIterations,cores:2}));
// The process-lifetime regression uses a complete synthetic generated Case; sealing must
// keep requiring all native inputs even though this test never executes a physical solver.
for (const [name, content] of Object.entries(built.files)) {
	const file = join(dir, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content);
}
cpSync(join(dir, "0.orig"), join(dir, "0"), { recursive: true });
writeFileSync(join(dir, ".thermal/mesh.json"), JSON.stringify({ checkMeshPassed: true, cells: built.plan.cells,
	regions: built.plan.regions.map(region => ({ name: region.name, kind: region.kind, cells: region.cells })), problems: [] }));
const engine=new LocalEngine({projectDir:project,runtime,calibrate:false});
writeSolverPrecheckFixture(dir);
const incomplete = join(project, "cases/incomplete"); mkdirSync(join(incomplete, ".thermal"), { recursive: true });
writeFileSync(join(incomplete, ".thermal/case.json"), readFileSync(join(dir, ".thermal/case.json")));
await assert.rejects(engine.startRun(incomplete), /precheck blocked/);
assert.equal(solverStarts, 0, "Missing inputs must fail the launch seal before a solver is started.");
const id=await engine.startRun(dir);assert.equal(engine.hasActiveRuns(),true);
const seal = JSON.parse(readFileSync(join(dir, ".thermal/run-inputs.json"), "utf8"));
assert.equal(seal.runId, id); assert.equal(seal.inputsHash, await caseInputsHash(dir));
assert.equal(solverStarts, 1, "A complete canonical Case retains the normal one-start launch path.");
await engine.stopRun(id);assert.equal(engine.hasActiveRuns(),true,"Stopped solver can still be writing.");
child.exitCode=0;child.emit("close",0);
assert.ok(reconstructing);assert.equal(engine.hasActiveRuns(),true,"Reconstruction after process exit must block export.");
finishReconstruction({code:0,output:""});await engine.waitForRun(id);assert.equal(engine.hasActiveRuns(),false);
console.log("ok OpenFOAM export remains blocked until a stopped child and its result reconstruction finish");

const ccxDir=join(project,"cases/stress");mkdirSync(join(ccxDir,".thermal"),{recursive:true});
writeFileSync(join(ccxDir,".thermal/case.json"),JSON.stringify({solver:"calculix",spec,deck:{twoRun:false},cores:1}));
const ccxChild=Object.assign(new EventEmitter(),{exitCode:null as number|null,kill:()=>true});
const ccx=new CalculixEngine({projectDir:project,runtime:{...runtime,start:()=>ccxChild as unknown as ChildProcess},timing:async()=>{throw Error("No benchmark allowed");},machine:()=>{throw Error("No machine query needed");}});
const ccxId=await ccx.startRun(ccxDir);await ccx.stopRun(ccxId);assert.equal(ccx.hasActiveRuns(),true);
writeFileSync(join(ccxDir,"job.frd"),"Synthetic job output");ccxChild.exitCode=0;ccxChild.emit("close",0);
await ccx.waitForRun(ccxId);assert.equal(ccx.hasActiveRuns(),false);
console.log("ok stopped CalculiX work remains active until its child exits; no physical solver or benchmark used");
