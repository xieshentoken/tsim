import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContourViews } from "../src/app/main/contour-views.ts";
import { verifyResultView } from "../src/app/main/result-view.ts";
import { defaultContours, parseContours } from "../src/app/shared/contours.ts";
import { DEFAULT_FLOW_LINE_WIDTH, FLOW_LINE_WIDTHS, flowLineWidth } from "../src/app/shared/flow-style.ts";
import { fineFlowSpacing, flowSpacingRange, validFlowSpacing } from "../src/app/renderer/viewer/flowSpacing.ts";
import type { SurfaceBundle } from "../src/engine/surfaces.ts";

const root = mkdtempSync(join(tmpdir(),"thermal-contour-test-"));
const project = join(root,"project"), caseDir = join(project,"cases","one");
mkdirSync(join(caseDir,".thermal"),{recursive:true});
writeFileSync(join(caseDir,".thermal","case.json"),JSON.stringify({name:"source"}));
writeFileSync(join(caseDir,".thermal","run.json"),JSON.stringify({runId:"one@1",iterations:10}));
writeFileSync(join(caseDir,"T"),"unchanged saved temperature field");
const before = [".thermal/case.json",".thermal/run.json","T"].map(p=>readFileSync(join(caseDir,p),"utf8"));
const bundle: SurfaceBundle = {time:"10",twoD:false,rangeC:[25,50],patches:[{region:"plate",regionKind:"solid",patch:"wall",role:"boundary",positionsMm:new Float32Array([0,0,0,1,0,0,0,1,0]),triangles:new Uint32Array([0,1,2]),temperatureC:new Float32Array([25,30,50])}]};
const settings = {...defaultContours(bundle),range:[28,44] as [number,number],bands:8,reverse:true,edges:true,display:"slice" as const,axis:"x" as const,fraction:63,
	camera:{position:[1,-2,3] as [number,number,number],focalPoint:[0,0,0] as [number,number,number],viewUp:[0,0,1] as [number,number,number],parallelProjection:true,parallelScale:10,viewAngle:30}};
const mixed = { ...bundle, patches: [...bundle.patches, { ...bundle.patches[0], region: "water", regionKind: "fluid" as const }] };
const flowRequest = { runId: "one@1", field: "U", display: "streamlines", region: "water" } as const;
verifyResultView(flowRequest, mixed, ["water"]);
assert.throws(() => verifyResultView(flowRequest, mixed, []), /saved fluid velocity/);
assert.throws(() => verifyResultView({ ...flowRequest, region:"plate" }, mixed, ["water"]), /fluid region/);
assert.throws(() => verifyResultView({ ...flowRequest, slice:{ normal:[0,1,1], originMm:[0,0,3] } }, mixed, ["water"]), /parallel to/);
assert.throws(() => verifyResultView({ ...flowRequest, field:"p" }, mixed, ["water"]), /Select U/);
const store = new ContourViews(), view = store.prepare(project,caseDir,"one@1",bundle);
assert.equal(view.settings,undefined);
store.save(project,{key:view.key,settings});
assert.deepEqual(new ContourViews().prepare(project,caseDir,"one@1",bundle).settings,settings);
assert.deepEqual([".thermal/case.json",".thermal/run.json","T"].map(p=>readFileSync(join(caseDir,p),"utf8")),before);
console.log("ok save/restart round trip keeps the original result files byte-identical");

for (const patch of [{range:[5,5]},{range:[10,2]},{range:[0,Infinity]},{field:"p"},{colormap:"__proto__"},{bands:1},{bands:33},{fraction:100},{opacity:2},{hiddenRegions:["outside"]},{hiddenRegions:["plate","plate"]},{legend:"yes"},{camera:{...settings.camera,position:[0,0,0]}},{camera:{...settings.camera,viewUp:[1,-2,3]}}])
	assert.throws(()=>parseContours({...settings,...patch},["T"],["plate"],true));
assert.throws(()=>parseContours(settings,["T","vonMisesMPa"],["plate"],false));
assert.throws(()=>store.save(project,{key:"../../escape",settings}));
mkdirSync(join(root,"other"));assert.throws(()=>store.save(join(root,"other"),{key:view.key,settings}));
console.log("ok invalid ranges, vectors, foreign projects, fields and paths are rejected");

const other = store.prepare(project,caseDir,"one@1",{...bundle,time:"11"});
assert.notEqual(view.key,other.key);assert.equal(other.settings,undefined);
assert.throws(()=>store.save(project,{key:view.key,settings}));
writeFileSync(join(caseDir,".thermal","run.json"),JSON.stringify({runId:"one@1",iterations:11}));
assert.throws(()=>store.save(project,{key:other.key,settings}));
console.log("ok another time step or changed run cannot inherit or overwrite an old view");

const current = store.prepare(project,caseDir,"one@1",bundle);
store.save(project,{key:current.key,settings});
const storage = join(project,".thermal","contour-views");
writeFileSync(join(storage,`${current.key}.json`),"{ corrupt");
const broken = store.prepare(project,caseDir,"one@1",bundle);
assert.equal(broken.settings,undefined);assert.match(broken.warning!,/could not be loaded/);
assert.equal(readFileSync(join(storage,`${current.key}.json`),"utf8"),"{ corrupt");
store.save(project,{key:current.key,settings});
assert.equal(readdirSync(storage).filter(n=>n.endsWith(".tmp")).length,0);
console.log("ok damaged views report a warning, remain untouched until Save, and atomic saves leave no temporary file");

const linked = join(root,"linked");mkdirSync(linked);symlinkSync(join(project,".thermal"),join(linked,".thermal"));
const linkedView = store.prepare(linked,caseDir,"one@1",bundle);
assert.match(linkedView.warning!,/symbolic link/);assert.throws(()=>store.save(linked,{key:linkedView.key,settings}),/symbolic link/);
console.log("ok symbolic-link storage is refused");
console.log(`Contour storage evidence: ${root}`);

const flowBundle:SurfaceBundle = {...bundle,patches:[...bundle.patches,{...bundle.patches[0],region:"coolant",regionKind:"fluid"}]};
const flowSettings = {...defaultContours(flowBundle),display:"flow" as const,axis:"z" as const,positionMm:3,flowScale:{colormap:"viridis" as const,reverse:true,bands:8,range:[0,.5] as [number,number]}};
const flowStore = new ContourViews(), flowView=flowStore.prepare(project,caseDir,"one@1",flowBundle,["coolant"]);
flowStore.save(project,{key:flowView.key,settings:flowSettings});
assert.deepEqual(new ContourViews().prepare(project,caseDir,"one@1",flowBundle,["coolant"]).settings,flowSettings);
for(const patch of [{positionMm:Infinity},{positionMm:"3"},{flowScale:{...flowSettings.flowScale,range:[-1,1]}},{flowScale:{...flowSettings.flowScale,range:[1,1]}},{flowScale:{...flowSettings.flowScale,bands:33}},{flowScale:{...flowSettings.flowScale,colormap:"__proto__"}}])
 assert.throws(()=>parseContours({...flowSettings,...patch},["T"],["plate","coolant"],true,true));
assert.throws(()=>parseContours(flowSettings,["T"],["plate","coolant"],true,false));
assert.match(new ContourViews().prepare(project,caseDir,"one@1",flowBundle,[]).warning!,/could not be loaded/);
assert.match(new ContourViews().prepare(project,caseDir,"one@1",{...flowBundle,twoD:true},["coolant"]).warning!,/could not be loaded/);
console.log("ok exact-plane flow views persist independent speed settings; missing flow data, 2D results and invalid settings are rejected");

const styledFlow = {...flowSettings,flowSpacingMm:.25,flowContinuity:"long" as const,flowLineWidth:.5};
const styledStore = new ContourViews(), styledView=styledStore.prepare(project,caseDir,"one@1",flowBundle,["coolant"]);
styledStore.save(project,{key:styledView.key,settings:styledFlow});
assert.deepEqual(new ContourViews().prepare(project,caseDir,"one@1",flowBundle,["coolant"]).settings,styledFlow);
for(const patch of [{flowSpacingMm:0},{flowSpacingMm:-1},{flowSpacingMm:Infinity},{flowSpacingMm:"1"},{flowContinuity:"other"},{flowLineWidth:0},{flowLineWidth:12.5},{flowLineWidth:1.1},{flowLineWidth:NaN}])
 assert.throws(()=>parseContours({...flowSettings,...patch},["T"],["plate","coolant"],true,true));
const {flowLineWidth: omittedWidth, ...oldFlowSettings} = flowSettings;
const legacyFlow=parseContours(oldFlowSettings,["T"],["plate","coolant"],true,true);
assert.equal(legacyFlow.flowLineWidth,undefined);
assert.equal(flowLineWidth(legacyFlow.flowLineWidth),2);
assert.equal(defaultContours(flowBundle).flowLineWidth,DEFAULT_FLOW_LINE_WIDTH);
assert.equal(DEFAULT_FLOW_LINE_WIDTH,.5);
for (const width of FLOW_LINE_WIDTHS) {
 const parsed=parseContours({...flowSettings,flowLineWidth:width},["T"],["plate","coolant"],true,true);
 assert.equal(flowLineWidth(parsed.flowLineWidth),width);
 styledStore.save(project,{key:styledView.key,settings:parsed});
 assert.equal(new ContourViews().prepare(project,caseDir,"one@1",flowBundle,["coolant"]).settings?.flowLineWidth,width);
}
styledStore.save(project,{key:styledView.key,settings:legacyFlow});
assert.deepEqual(new ContourViews().prepare(project,caseDir,"one@1",flowBundle,["coolant"]).settings,legacyFlow);
assert.equal(legacyFlow.flowContinuity ?? "standard","standard");
assert.equal(legacyFlow.flowSpacingMm,undefined);
assert.deepEqual(JSON.parse(JSON.stringify(legacyFlow)),legacyFlow);
console.log("ok flow spacing, continuity and CSS pixel width persist with validation; legacy styles keep automatic spacing, standard paths and width 2 without undefined keys");

const sample=(region:string,min:number,max:number,auto:number,actual=auto)=>({region,settings:{spacingMm:actual,minSpacingMm:min,maxSpacingMm:max,autoSpacingMm:auto,legacyMaxSpacingMm:max*12,continuity:"standard" as const}});
const single=[sample("coolant",30/384,30/12,30/48)];
assert.equal(fineFlowSpacing(single),30/192);
assert.equal(fineFlowSpacing([sample("coolant",30/384,30/12,30/48,30/192)]),30/192,"Fine must not compound a previous custom spacing");
const uneven=[sample("coolant",168/384,168/12,168/48)];
const range=flowSpacingRange(uneven);
for(const bound of [range.minimum,range.maximum])assert.equal(validFlowSpacing(Number(String(bound)),String(bound),uneven),true,"Displayed exact boundaries must be accepted");
assert.equal(validFlowSpacing(24,"24",single,24),true,"Legacy coarse values remain savable unchanged");
assert.equal(validFlowSpacing(25,"25",single,24),false,"Coarse legacy values do not widen the range for new edits");
assert.equal(validFlowSpacing(0,"",single,0),false);
assert.equal(validFlowSpacing(Infinity,"Infinity",single),false);
const mixedSpacing=[...single,sample("secondary",.5,1,2)];
assert.deepEqual(flowSpacingRange(mixedSpacing),{minimum:.5,maximum:1,available:true});
assert.equal(fineFlowSpacing(mixedSpacing),.5);
assert.equal(validFlowSpacing(.5,".5",mixedSpacing),true);
assert.equal(fineFlowSpacing([...single,sample("incompatible",3,4,3)]),undefined);
console.log("ok exact dynamic spacing boundaries, stable Fine preset, multi-region intersection and legacy coarse spacing transitions");
