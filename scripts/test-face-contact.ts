/** Geometry-bound resistance on existing solid interfaces; native option solves only an isolated analytic coupon. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditCandidateContactMapping } from "../src/engine/cad/candidate-contact-mapping.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { assertFaceContactStartTime, readContactPatchFaces, resolveFaceContacts } from "../src/engine/foam/face-contact.ts";
import { FoamAsciiList } from "../src/engine/foam/poly-mesh-ascii.ts";
import { readBoundary } from "../src/engine/foam/mesh-interfaces.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { buildCloudExport } from "../src/engine/cloud-handoff/export.ts";
import { buildSolverExport } from "../src/engine/export/solver-case.ts";
import { sha, stable } from "../src/engine/export/snapshot.ts";
import { quickEstimate } from "../src/engine/quick.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import type { MeshPlan } from "../src/engine/templates/blockmesh.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import { contactFaceKey, type FaceContactResistance } from "../src/spec/face-contact.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "thermal-face-contact-")));
const sourceSha256 = createHash("sha256").update("isolated source fixture").digest("hex");
const material = (k: number) => ({ kind: "solid" as const, name: "coupon", densityKgPerM3: 2700, specificHeatJPerKgK: 900,
	conductivity: { kind: "isotropic" as const, wPerMK: k }, source: { kind: "measured" as const, method: "Analytic isolated fixture" } });
const base: SimulationSpec = {
	schemaVersion: "0.1", title: "Face contact coupon", scale: "device", runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "coupon.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: ["part1", "part2"].map(id => ({ id, cadName: `${id}*`, role: "solid", material: id })) },
	materials: { part1: material(2), part2: material(4) }, heatSources: [],
	boundaries: [
		{ id: "hot", where: { kind: "bodyFace", body: "part1", side: "zMin" }, condition: { kind: "fixedTemperature", temperatureC: 27.85 } },
		{ id: "cold", where: { kind: "bodyFace", body: "part2", side: "zMax" }, condition: { kind: "fixedTemperature", temperatureC: 26.85 } },
	], interfaces: [], physics: { time: { kind: "steady" }, initialTemperatureC: 27.35, gravity: { kind: "off" }, flowRegime: "laminar", radiation: "none" },
	mesh: { mesher: "gmsh", cellSizeMm: .25, resolution: "coarse", maxCells: 20000, boundaryLayers: false }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [],
};
const plan: MeshPlan = { mesher: "blockMesh", cells: 2, regions: ["part1", "part2"].map(name => ({ name, kind: "solid", material: name, cells: 1, patches: [] })), interfaces: [["part1", "part2"]], patchTypes: {} };
const a: Array<[number, number, number]> = [[0, 0, .001], [.001, 0, .001], [.001, .001, .001], [0, .001, .001]];
const b = a.map(p => [p[0] + .003, p[1], p[2]] as [number, number, number]);
const resistance: FaceContactResistance = { kind: "faceContactResistance", sourceSha256, faces: [{ verticesM: a, m2KPerW: 0 }, { verticesM: b, m2KPerW: 4.1849e-6 / .02551 }] };
const spec = structuredClone(base);
spec.interfaces = [{ between: ["part1", "part2"], resistance }];
const foam = (cls: string, object: string, data: string) => `FoamFile { version 2.0; format ascii; class ${cls}; object ${object}; }\n${data}\n`;
function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
function writeFields(input = spec) {
	for (const [path, text] of Object.entries(buildCase(input, plan).files)) put(join(root, path), text);
	for (const region of ["part1", "part2"]) put(join(root, "0", region, "T"), readFileSync(join(root, "0.orig", region, "T"), "utf8"));
}
function writeMeshes() {
	for (const [i, region] of ["part1", "part2"].entries()) {
		const neighbour = i ? "part1" : "part2", mesh = join(root, "constant", region, "polyMesh");
		put(join(mesh, "points"), foam("vectorField", "points", `8(${[...a, ...b].map(p => `(${p.join(" ")})`).join(" ")})`));
		put(join(mesh, "faces"), foam("faceList", "faces", i ? "2(4(7 6 5 4) 4(3 2 1 0))" : "2(4(0 1 2 3) 4(4 5 6 7))"));
		put(join(mesh, "faceRegionAddressing"), foam("labelList", "faceRegionAddressing", i ? "2(-2 -1)" : "2(1 2)"));
		put(join(mesh, "boundary"), foam("polyBoundaryMesh", "boundary", `1(${region}_to_${neighbour} { type mappedWall; sampleRegion ${neighbour}; samplePatch ${neighbour}_to_${region}; nFaces 2; startFace 0; })`));
	}
}
function orderedValues(caseDir: string, region: string) {
	const t = readFileSync(join(caseDir, "0", region, "T"), "utf8");
	const m = /thicknessLayer\s+nonuniform List<scalar>\s+(\d+)\s*\(([^)]+)\)/.exec(t)!;
	assert.ok(m, "Resolved singular nonuniform thicknessLayer must exist");
	const values = m[2].trim().split(/\s+/).map(Number);
	assert.equal(values.length, Number(m[1]));
	assert.match(t, /kappaLayer\s+uniform 1;/);
	assert.doesNotMatch(t, /\b(?:thicknessLayers|kappaLayers)\b|__unresolved/);
	return values;
}
try {
	assert.deepEqual(validateSpec(spec).filter(i => i.level === "error"), []);
	assert.equal(quickEstimate(spec).applicable, false);
	writeFields(); writeMeshes();
	await assertFaceContactStartTime(root, spec);
	assert.match(buildCase(base, plan).files["system/controlDict"], /\bstartFrom\s+latestTime;/);
	put(join(root,"coupon.step"),"isolated source fixture");
	put(join(root, ".thermal", "cad-source.json"), JSON.stringify({ schemaVersion: 1, projectFile: "coupon.step", sha256: sourceSha256, sizeBytes: Buffer.byteLength("isolated source fixture") }));
	await assert.rejects(resolveFaceContacts(root, spec, plan, undefined, true), /unresolved or changed/);
	await resolveFaceContacts(root, spec, plan);
	assert.deepEqual(orderedValues(root, "part2"), orderedValues(root, "part1").reverse());
	await resolveFaceContacts(root, spec, plan, undefined, true);
	console.log("ok  opposite native face order and reversed polygon orientation resolve independently, including explicit ideal contact");
	for (const [label, mutate, pattern] of [
		["missing coverage", (r: FaceContactResistance) => r.faces.pop(), /Uncovered|coverage/],
		["duplicate geometry", (r: FaceContactResistance) => r.faces.push(r.faces[0]), /Duplicate/],
		["stale geometry", (r: FaceContactResistance) => r.faces[0].verticesM[0][0] += 1e-9, /Uncovered/],
		["wrong source", (r: FaceContactResistance) => { r.sourceSha256 = "0".repeat(64); }, /different STEP/],
		["negative resistance", (r: FaceContactResistance) => { r.faces[0].m2KPerW = -1; }, /non-negative/],
		["non-finite resistance", (r: FaceContactResistance) => { r.faces[0].m2KPerW = Infinity; }, /finite/],
	] as const) {
		const input = structuredClone(spec); const r = input.interfaces[0].resistance as FaceContactResistance; mutate(r);
		const before = readFileSync(join(root, "0", "part1", "T"), "utf8");
		await assert.rejects(resolveFaceContacts(root, input, plan), pattern, label);
		assert.equal(readFileSync(join(root, "0", "part1", "T"), "utf8"), before, `${label} must not write partial results`);
	}
	const extra = structuredClone(spec); (extra.interfaces[0].resistance as FaceContactResistance).faces.push({ verticesM: b.map(p => [p[0]+.01,p[1],p[2]]), m2KPerW: 1 });
	await assert.rejects(resolveFaceContacts(root, extra, plan), /coverage differs/);
	const wrongPair = structuredClone(spec); wrongPair.interfaces[0].between = ["part1", "part1"];
	assert.ok(validateSpec(wrongPair).some(i => i.level === "error"));
	assert.throws(() => buildCase(spec, { ...plan, interfaces: [] }), /absent/);
	const right = join(root, "constant", "part2", "polyMesh", "faceRegionAddressing");
	const address = readFileSync(right,"utf8"); put(right,address.replace("-2 -1","2 1"));
	await assert.rejects(resolveFaceContacts(root,spec,plan),/opposite orientation/); put(right,address);
	const field = join(root,"0","part2","T"), original = readFileSync(field,"utf8");
	put(field,original.replace("kappaLayer uniform 1;","kappaLayer uniform 2;"));
	await assert.rejects(resolveFaceContacts(root,spec,plan,undefined,true),/unresolved or changed/); put(field,original);
	put(field,original.replace(/thicknessLayer\s+[^;]+;/,"/* $& */"));
	await assert.rejects(resolveFaceContacts(root,spec,plan,undefined,true),/Invalid generated/); put(field,original);
	const blockedEngine = new LocalEngine({projectDir:root,runtime:{description:"must stay stopped",run:async()=>{throw new Error("No subprocess allowed");},start(){throw new Error("Solver must stay stopped");}},localModelBytes:async()=>0,calibrate:false});
	put(join(root,".thermal","case.json"),JSON.stringify({spec,plan,monitors:{},maxIterations:250}));
	put(field,original.replace("kappaLayer uniform 1;","kappaLayer uniform 2;"));
	await assert.rejects(blockedEngine.startRun(root),/unresolved or changed/); put(field,original);
	const control=join(root,"system/controlDict"),controlText=readFileSync(control,"utf8");
	put(control,controlText.replace(/startFrom\s+startTime;/,"startFrom latestTime;"));
	await assert.rejects(blockedEngine.startRun(root),/latest-time restarts/);put(control,controlText);
	for (const value of [{kind:"perfectContact"},{kind:"contactResistance",m2KPerW:1e-4},{kind:"thinLayer",thicknessUm:10,conductivityWPerMK:2}] as const) {
		const scalar = structuredClone(base); scalar.interfaces=[{between:["part1","part2"],resistance:value}];
		const t=buildCase(scalar,plan).files["0.orig/part1/T"];
		assert.equal(/thicknessLayers/.test(t),value.kind!=="perfectContact"); assert.doesNotMatch(t,/__unresolved|\bthicknessLayer\b/);
	}
	console.log("ok  stale source, incomplete/duplicate/changed geometry, invalid resistance, wrong orientation and launch-time field tampering fail closed; scalar inputs retain their existing form");
	if (process.argv.includes("--native")) await nativeCoupon();
} finally { rmSync(root,{recursive:true,force:true}); }

async function nativeCoupon() {
	const project=join(root,"native"); mkdirSync(project);
	const home={...homeLayout(project),runtime:homeLayout(join(import.meta.dirname,"..",".thermal-home")).runtime}; ensureHome(home);
	const geometry=findGeometryWorker(home),runtime=findRuntime(home);
	assert.ok(geometry && runtime,"Native regression requires installed Gmsh and OpenFOAM v2512");
	const fixture=`import os,sys\nsys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])\nimport gmsh\ngmsh.initialize(readConfigFiles=False)\ngmsh.option.setNumber('General.Terminal',0)\nfor z in (0,1):\n for x in (0,3): gmsh.model.occ.addBox(x,0,z,1,1,1)\ngmsh.model.occ.synchronize()\ngmsh.write(sys.argv[1])\ngmsh.finalize()\n`;
	const step=join(project,"coupon.step");
	execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"fixture",geometry.envScript,fixture,step]);
	let stepText=readFileSync(step,"utf8");
	const productNames=[...stepText.matchAll(/PRODUCT\('([^']+)'/g)].map(m=>m[1]);
	assert.equal(productNames.length,5,"Fixture STEP must contain one assembly and four named solids");
	for(let i=1;i<=4;i++)stepText=stepText.replaceAll(productNames[i],`${i<=2?"part1":"part2"}_${i}`);
	writeFileSync(step,stepText);
	const input=structuredClone(base);
	const engine=new LocalEngine({projectDir:project,runtime,geometry,localModelBytes:async()=>0,calibrate:false,secondsPerCellIteration:{fluid:1e-6,solid:1e-6}});
	const seed=await engine.generateCase(input,{caseKey:randomUUID(),skipCalibration:true,strictMesh:true});
	const seedMesh=await engine.mesh(seed.caseDir,undefined,undefined,{strictMesh:true});
	assert.equal(seedMesh.checkMeshPassed,true,seedMesh.problems.join("\n"));
	const faces=await readContactPatchFaces(seed.caseDir,"part1","part1_to_part2");
	const sourceHash=createHash("sha256").update(readFileSync(step)).digest("hex");
	input.interfaces=[{between:["part1","part2"],resistance:{kind:"faceContactResistance",sourceSha256:sourceHash,faces:[...faces].reverse().map(verticesM=>({verticesM,m2KPerW:verticesM.reduce((s,p)=>s+p[0],0)/verticesM.length>.002?4.1849e-6/.02551:0}))}}];
	const generated=await engine.generateCase(input,{caseKey:randomUUID(),skipCalibration:true,strictMesh:true});
	const stages:string[]=[];
	const report=await engine.mesh(generated.caseDir,undefined,e=>stages.push(e.phase),{strictMesh:true});
	assert.equal(report.checkMeshPassed,true,report.problems.join("\n")); assert.ok(stages.includes("mesh-contacts"));
	// Reverse the right patch's face/owner/addressing order while keeping every physical polygon and signed shared-face identity.
	// The production resolver must rebuild from actual geometry, rather than copying the left values.
	const rightMesh=join(generated.caseDir,"constant","part2","polyMesh");
	for(const object of ["faces","owner","faceRegionAddressing"]){
		const path=join(rightMesh,object),text=readFileSync(path,"utf8");
		const boundary=readFileSync(join(rightMesh,"boundary"),"utf8"),block=/part2_to_part1\s*\{([^}]+)\}/.exec(boundary)![1];
		const first=Number(/startFace\s+(\d+)/.exec(block)![1]),n=Number(/nFaces\s+(\d+)/.exec(block)![1]);
		const list=new FoamAsciiList(text,object,object==="faces"?/^faceList$/:/^label(?:IO)?List$/,1_000_000);
		const rows:string[]=[];
		for(let i=0;i<list.count;i++){
			if(object==="faces"){
				const count=list.label();list.require("(");const labels=Array.from({length:count},()=>list.label());list.require(")");rows.push(`${count}(${labels.join(" ")})`);
			}else{
				// Signed parent labels are valid only in faceRegionAddressing.
				const token=list.token()!;assert.match(token,/^-?\d+$/);rows.push(token);
			}
		}
		list.finish();
		rows.splice(first,n,...rows.slice(first,first+n).reverse()); put(path,foam(object==="faces"?"faceList":"labelList",object,`${list.count}\n(\n${rows.join("\n")}\n)`));
	}
	const meta=JSON.parse(readFileSync(join(generated.caseDir,".thermal/case.json"),"utf8"));
	await resolveFaceContacts(generated.caseDir,input,meta.plan);
	for(const region of ["part1","part2"]){
		const vertices=await readContactPatchFaces(generated.caseDir,region,`${region}_to_${region==="part1"?"part2":"part1"}`),values=orderedValues(generated.caseDir,region);
		const desired=new Map(faces.map(v=>[contactFaceKey(v),v.reduce((s,p)=>s+p[0],0)/v.length>.002?4.1849e-6/.02551:0]));
		vertices.forEach((v,i)=>assert.ok(Math.abs(values[i]-desired.get(contactFaceKey(v))!)<1e-13));
	}
	await resolveFaceContacts(generated.caseDir,input,meta.plan,undefined,true);
	const identity={project:"isolated",task:"coupon",attempt:"native",fingerprint:"verified",specHash:sha(stable(input)),inputsHash:"verified-inputs",
		caseHash:sha(readFileSync(join(generated.caseDir,".thermal/case.json"))),meshHash:sha(readFileSync(join(generated.caseDir,".thermal/mesh.json")))};
	const exported=await buildCloudExport({projectDir:project,caseDir:generated.caseDir,identity});
	for(const region of ["part1","part2"]){
		const file=exported.files.find(f=>f.path===`case/0/${region}/T`)!;
		assert.ok(file.source);assert.match(readFileSync(file.source!,"utf8"),/thicknessLayer\s+nonuniform List<scalar>/);
	}
	const exportedSpec=JSON.parse(String(exported.files.find(f=>f.path==="case/.thermal/case.json")!.content)).spec;
	assert.deepEqual(exportedSpec.interfaces,input.interfaces);
	const resume=await buildSolverExport({projectDir:project,caseDir:generated.caseDir,start:"resume"});
	assert.ok(resume.findings.some(f=>f.level==="error"&&/resume.*resident/.test(f.message)));
	const residentCase=join(project,".thermal/simulation-workflow/coupon/cloud/jobs/job/mesh-approval/case");
	cpSync(generated.caseDir,residentCase,{recursive:true});
	const resident=await buildSolverExport({projectDir:project,caseDir:residentCase,start:"fresh",residentMesh:report});
	assert.ok(resident.findings.some(f=>f.level==="error"&&/resident-mesh/.test(f.message)));
	for(const time of ["0.orig","0"]){
		const field=join(generated.caseDir,time,"part2","T"),original=readFileSync(field,"utf8");
		put(field,original.replace("kappaLayer uniform 1;","kappaLayer uniform 2;"));
		await assert.rejects(buildCloudExport({projectDir:project,caseDir:generated.caseDir,identity}),/Face contact.*unresolved or changed/);
		put(field,original);
	}
	console.log("ok  fresh Colab package preserves verified face maps and fields; modified initial T, resume and resident-mesh export are refused");
	const control=join(generated.caseDir,"system/controlDict");
	await assertFaceContactStartTime(generated.caseDir, input);
	writeFileSync(control,readFileSync(control,"utf8").replace(/endTime\s+\d+;/,"endTime 250;").replace(/writeInterval\s+\d+;/,"writeInterval 250;").replace(/writePrecision\s+\d+;/,"writePrecision 17;"));
	const solved=await runtime.run("chtMultiRegionSimpleFoam",{cwd:generated.caseDir,logFile:join(generated.caseDir,"log.coupon")});
	assert.equal(solved.code,0,solved.output.slice(-3000));
	// Check independently integrated hot/cold patch heat flow using native wallHeatFlux monitors.
	for(const region of ["part1","part2"]){
		const cap=region==="part1"?"hot":"cold";
		const k=region==="part1"?2:4;
		const fn=`FoamFile {version 2.0; format ascii; class dictionary; object couponFlux;} functions { gradCoupon {type grad; libs (fieldFunctionObjects); region ${region}; field T; result gradT;} fluxCoupon {type surfaceFieldValue; libs (fieldFunctionObjects); region ${region}; regionType patch; name ${cap}; operation areaNormalIntegrate; fields (gradT); writeFields false;} }`;
		put(join(generated.caseDir,"system/couponFlux"),fn);
		const post=await runtime.run(`postProcess -region ${region} -dict system/couponFlux -fields '(T)' -latestTime`,{cwd:generated.caseDir});
		assert.equal(post.code,0,post.output.slice(-1500));
		const m=/areaNormalIntegrate\([^)]*\) of gradT = ([+\-\d.eE]+)/.exec(post.output);
		assert.ok(m,post.output.slice(-2000));
		const measured=Math.abs(Number(m[1])*k),expected=1e-6/(.001/2+.001/4)+1e-6/(.001/2+.001/4+4.1849e-6/.02551);
		assert.ok(Math.abs(measured/expected-1)<2e-5,`${region}: flux ${measured}, reference ${expected}`);
		const paths=integratedPaths(generated.caseDir,region,cap,k);
		for(const [name,resistance] of [["A",0],["B",4.1849e-6/.02551]] as const){
			const reference=1e-6/(.001/2+.001/4+resistance);
			assert.ok(Math.abs(paths[name]/reference-1)<2e-5,`${region}/${name}: flux ${paths[name]}, reference ${reference}`);
		}
		console.log(`ok  native ${region}: ${report.cells} total cells, ${faces.length} contact faces, |Q|=${measured} W, analytic ${expected} W`);
		console.log(`ok  native ${region}: ideal path A |Q|=${paths.A} W; finite-resistance path B |Q|=${paths.B} W`);
	}
	// Independent whole-polygon source proof on the real native patch, then use
	// its complete map in the existing solver path (no quadrature-based law).
	put(join(seed.caseDir,"candidate-mesh.json"),JSON.stringify({sourceHash:sourceHash,cells:seedMesh.cells,regions:seedMesh.regions.map(r=>({...r,bodyId:r.name}))}));
	const mapped=await auditCandidateContactMapping({home,projectDir:project,sourceFile:step,sourceSha256:sourceHash,spec:input,caseDir:seed.caseDir,outputParent:join(project,"source-map"),selection:{regions:["part1","part2"]},conductivityWPerMK:.02551});
	assert.ok(mapped.proposedFaceContactResistance,JSON.stringify(mapped.faces.map(f=>f.planarProof)));
	assert.equal(mapped.proposedFaceContactResistance.faces.length,faces.length);
	assert(mapped.proposedFaceContactResistance.faces.every(f=>f.m2KPerW===0));
	const provedInput=structuredClone(input);provedInput.interfaces=[{between:["part1","part2"],resistance:mapped.proposedFaceContactResistance as FaceContactResistance}];
	await resolveFaceContacts(generated.caseDir,provedInput,meta.plan);
	await resolveFaceContacts(generated.caseDir,provedInput,meta.plan,undefined,true);
	const provedSolve=await runtime.run("chtMultiRegionSimpleFoam",{cwd:generated.caseDir,logFile:join(generated.caseDir,"log.proved-map")});assert.equal(provedSolve.code,0,provedSolve.output.slice(-2000));
	for(const region of ["part1","part2"]){
		put(join(generated.caseDir,"system/couponFlux"),`FoamFile {version 2.0; format ascii; class dictionary; object couponFlux;} functions { gradCoupon {type grad; libs (fieldFunctionObjects); region ${region}; field T; result gradT;} }`);
		const provedPost=await runtime.run(`postProcess -region ${region} -dict system/couponFlux -fields '(T)' -latestTime`,{cwd:generated.caseDir});assert.equal(provedPost.code,0,provedPost.output.slice(-1000));
		const paths=integratedPaths(generated.caseDir,region,region==="part1"?"hot":"cold",region==="part1"?2:4);
		for(const path of ["A","B"] as const)assert(Math.abs(paths[path]/(1e-6/(.001/2+.001/4))-1)<2e-5,`${region}/${path} proved ideal flux=${paths[path]}`);
	}
	console.log(`ok  independently proved full trimmed-plane coverage → ${faces.length} source-bound face resistances → strict reciprocal resolution → native analytic heat flow`);
	// An independent source has a real 4.1849 μm right-hand air gap while
	// the exact native interface is retained as a collapsed subgrid coupon.
	const gapStep=join(project,"gap-source.step");
	const gapFixture=fixture.replace("gmsh.model.occ.addBox(x,0,z,1,1,1)","gmsh.model.occ.addBox(x,0,z+(0.0041849 if x==3 and z==1 else 0),1,1,1)");
	execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"gap-fixture",geometry.envScript,gapFixture,gapStep]);
	let gapText=readFileSync(gapStep,"utf8");const gapNames=[...gapText.matchAll(/PRODUCT\('([^']+)'/g)].map(m=>m[1]);assert.equal(gapNames.length,5);
	for(let i=1;i<=4;i++)gapText=gapText.replaceAll(gapNames[i],`${i<=2?"part1":"part2"}_${i}`);writeFileSync(gapStep,gapText);
	const gapHash=createHash("sha256").update(readFileSync(gapStep)).digest("hex"),gapInput=structuredClone(input);if(gapInput.geometry.kind!=="cad")throw new Error("CAD fixture required");gapInput.geometry.file="gap-source.step";gapInput.interfaces=[];
	put(join(seed.caseDir,"candidate-mesh.json"),JSON.stringify({sourceHash:gapHash,cells:seedMesh.cells,regions:seedMesh.regions.map(r=>({...r,bodyId:r.name}))}));
	const gapMapped=await auditCandidateContactMapping({home,projectDir:project,sourceFile:gapStep,sourceSha256:gapHash,spec:gapInput,caseDir:seed.caseDir,outputParent:join(project,"positive-source-map"),selection:{regions:["part1","part2"]},conductivityWPerMK:.02551});
	assert.ok(gapMapped.proposedFaceContactResistance,JSON.stringify(gapMapped.faces.map(f=>f.planarProof)));
	gapInput.interfaces=[{between:["part1","part2"],resistance:gapMapped.proposedFaceContactResistance as FaceContactResistance}];
	assert(gapMapped.proposedFaceContactResistance.faces.some(f=>f.m2KPerW>0));
	put(join(generated.caseDir,".thermal/cad-source.json"),JSON.stringify({schemaVersion:1,projectFile:"gap-source.step",sha256:gapHash}));
	await resolveFaceContacts(generated.caseDir,gapInput,meta.plan);await resolveFaceContacts(generated.caseDir,gapInput,meta.plan,undefined,true);
	const gapSolve=await runtime.run("chtMultiRegionSimpleFoam",{cwd:generated.caseDir,logFile:join(generated.caseDir,"log.proved-positive-map")});assert.equal(gapSolve.code,0,gapSolve.output.slice(-2000));
	for(const region of ["part1","part2"]){
		put(join(generated.caseDir,"system/couponFlux"),`FoamFile {version 2.0; format ascii; class dictionary; object couponFlux;} functions { gradCoupon {type grad; libs (fieldFunctionObjects); region ${region}; field T; result gradT;} }`);
		const post=await runtime.run(`postProcess -region ${region} -dict system/couponFlux -fields '(T)' -latestTime`,{cwd:generated.caseDir});assert.equal(post.code,0,post.output.slice(-1000));
		const paths=integratedPaths(generated.caseDir,region,region==="part1"?"hot":"cold",region==="part1"?2:4);
		for(const [name,r] of [["A",0],["B",4.1849e-6/.02551]] as const)assert(Math.abs(paths[name]/(1e-6/(.001/2+.001/4+r))-1)<2e-5);
	}
	console.log("ok  true STEP positive gap → full trimmed-plane/prism proof → exact native face resistance map → v2512 heat flow within 2e-5 of analytic reference");
	const stale=structuredClone(input); (stale.interfaces[0].resistance as FaceContactResistance).sourceSha256="0".repeat(64);
	await assert.rejects(engine.generateCase(stale,{caseKey:randomUUID(),skipCalibration:true,strictMesh:true}),/different STEP/);
	console.log("ok  normal generateCase → strict mesh acceptance → isolated v2512 solve, reversed reciprocal face order and wrong-source generation gate");
}

/** Independently integrate the native face gradients over each physical conduction path. */
function integratedPaths(caseDir:string,region:string,cap:string,k:number){
	const mesh=join(caseDir,"constant",region,"polyMesh");
	const patch=readBoundary(readFileSync(join(mesh,"boundary"),"utf8")).get(cap)!;
	const pointsList=new FoamAsciiList(readFileSync(join(mesh,"points"),"utf8"),"points",/^vectorField$/,100000);
	const points:number[][]=[];
	for(let i=0;i<pointsList.count;i++){pointsList.require("(");points.push([pointsList.scalar(),pointsList.scalar(),pointsList.scalar()]);pointsList.require(")");}pointsList.finish();
	const faceList=new FoamAsciiList(readFileSync(join(mesh,"faces"),"utf8"),"faces",/^faceList$/,100000);
	const faces:number[][]=[];
	for(let i=0;i<faceList.count;i++){const n=faceList.label();faceList.require("(");faces.push(Array.from({length:n},()=>faceList.label()));faceList.require(")");}faceList.finish();
	const field=readFileSync(join(caseDir,"250",region,"gradT"),"utf8");
	const block=new RegExp(`\\b${cap}\\s*\\{([^}]+)\\}`).exec(field)![1];
	const list=/value\s+nonuniform\s+List<vector>\s+(\d+)\s*\(([\s\S]*)\)\s*;/.exec(block)!;
	assert.ok(list,"Native gradient must resolve every hot/cold face");
	const vectors=[...list[2].matchAll(/\(([^()]+)\)/g)].map(m=>m[1].trim().split(/\s+/).map(Number));
	assert.equal(vectors.length,patch.count);assert.equal(Number(list[1]),patch.count);
	const result={A:0,B:0};
	for(let i=0;i<patch.count;i++){
		const vertices=faces[patch.first+i].map(n=>points[n]),normal=[0,0,0];
		for(let j=1;j<vertices.length-1;j++){
			const a=vertices[j].map((x,d)=>x-vertices[0][d]),b=vertices[j+1].map((x,d)=>x-vertices[0][d]);
			normal[0]+=(a[1]*b[2]-a[2]*b[1])/2;normal[1]+=(a[2]*b[0]-a[0]*b[2])/2;normal[2]+=(a[0]*b[1]-a[1]*b[0])/2;
		}
		const path=vertices.reduce((s,p)=>s+p[0],0)/vertices.length>.002?"B":"A";
		result[path]+=k*normal.reduce((s,x,d)=>s+x*vectors[i][d],0);
	}
	return {A:Math.abs(result.A),B:Math.abs(result.B)};
}
