import { ProjectState } from "../src/agent/project-state.ts";
import { reviewGeometrySpec } from "../src/app/main/simulation-workflow/model-review-spec.ts";
import { configureInterfaceRefinement } from "../src/app/main/simulation-workflow/interface-refinement.ts";
import { collectMeshCheckEvidence } from "../src/engine/foam/mesh-check-evidence.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { meshReuseKey } from "../src/engine/acceleration/mesh-cache.ts";
import { geometryIdentity } from "../src/engine/acceleration/dataset.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { validateSpec } from "../src/spec/validate.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { home as installedHome, syntheticStepCommand } from "./lib/dev-home.ts";
import { homeLayout, ensureHome } from "../src/platform/home.ts";
const projectDir = mkdtempSync("/private/tmp/thermal-domain-native-");
const home = { ...homeLayout(join(projectDir, "home")), runtime: installedHome.runtime };
ensureHome(home);
const geometry = findGeometryWorker(home), openfoam = findRuntime(home);
if (!geometry || !openfoam) throw new Error("Native thermal-domain acceptance requires Gmsh and OpenFOAM.");
const runtime = { description: openfoam.description, run(command: string, opts: Parameters<typeof openfoam.run>[1]) { assert.match(command, /^(gmshToFoam|splitMeshRegions|checkMesh|blockMesh)\b/, "Only mesh utilities may run"); return openfoam.run(command, opts); }, start() { throw new Error("No solver may start in thermal-domain acceptance."); } };
mkdirSync(join(projectDir, "cad"));
execFileSync("bash", ["-c", syntheticStepCommand(geometry.envScript, join(projectDir, "cad"))]);
const engine = new LocalEngine({ projectDir, runtime, geometry, calibrate: false, localModelBytes: async () => 0 });
function spec(file: string): SimulationSpec {
	return { schemaVersion: "0.1", title: "Native thermal-domain acceptance", scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: `cad/${file}`, format: "step", units: "mm", unitsConfirmedByUser: true, bodies: [{ id: "solid", cadName: "*", role: "solid", material: "al" }] },
		materials: { al: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 209 }, source: { kind: "library", libraryId: "al6063" } }, coolant: { kind: "fluid", name: "Water", preset: "water" }, air: { kind: "fluid", name: "Air", preset: "air" } },
		heatSources: [], boundaries: [], interfaces: [], physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 }, mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 2_000_000, boundaryLayers: false, cellSizeMm: 3 }, outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
}
const paddingMm = { xMin: 8, xMax: 8, yMin: 8, yMax: 8, zMin: 8, zMax: 8 };
const pin = spec("pinfin-coldplate.step");
pin.fluidDomain = { kind: "coverPlate", material: "coolant", outline: { kind: "auto", marginMm: 3 }, ports: [{ id: "in", xMm: 6.5, yMm: 12, diameterMm: 2 }, { id: "out", xMm: 33.5, yMm: 12, diameterMm: 2 }] };
const p = await engine.previewThermalDomains(pin);
assert.equal(p.volumeMeshGenerated, false); assert.equal(p.regions.length, 2); assert.equal(p.regions.find(r => r.kind === "solid")!.sourceBodyIndices.length, 62);
assert.equal(p.faces.filter(f => f.portId).length, 2); assert.ok(p.interfaces.some(i => i.areaMm2 > 0));
assert.ok(p.surfaces.patches.every(patch => patch.triangles.length));
console.log("PASS native 61-pin solid + actual coolant cavity + ports, no volume mesh");
const air = spec("heatsink-air.step"); air.fluidDomain = { kind: "enclosure", material: "air", paddingMm };
const a = await engine.previewThermalDomains(air); assert.equal(a.regions.length, 2); assert.equal(a.regions.find(r => r.kind === "solid")!.sourceBodyIndices.length, 2); assert.ok(a.faces.some(f => f.selector?.kind === "domainFace"));
console.log("PASS native heatsink enclosure + solids + coupled interfaces");
const combined = spec("channel-plate.step");
combined.fluidDomain = { kind: "internalChannels", material: "coolant", description: "Closed U-channel", hostBody: "solid", ports: [{ id: "in", centerMm: [0, 12, 5], normal: [-1, 0, 0], diameterMm: 6 }, { id: "out", centerMm: [0, 28, 5], normal: [-1, 0, 0], diameterMm: 6 }] };
combined.exteriorAir = { material: "air", paddingMm };
combined.boundaries = [{ id: "coolant_in", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: .1 } } }, { id: "coolant_out", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } }, { id: "air_in", where: { kind: "domainFace", face: "yMin" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "velocity", mPerS: 1 } } }, { id: "air_out", where: { kind: "domainFace", face: "yMax" }, condition: { kind: "outlet", gaugePressurePa: 0 } }];
combined.heatSources = [{ id: "heater", body: "solid", powerW: 10 }];
assert.deepEqual(validateSpec(combined).filter(i => i.level === "error"), []);
const resized = structuredClone(combined); resized.exteriorAir!.paddingMm.zMax += 1;
assert.notEqual(await meshReuseKey(projectDir, combined), await meshReuseKey(projectDir, resized), "Exterior air changes must invalidate cached meshes");
assert.notEqual((await geometryIdentity(projectDir, combined)).geometrySignature, (await geometryIdentity(projectDir, resized)).geometrySignature, "Exterior air changes must invalidate accelerated geometry identities");
const invalid = structuredClone(combined); invalid.exteriorAir!.material = "coolant";
assert.ok(validateSpec(invalid).some(issue => issue.level === "error" && issue.path === "/exteriorAir/material"));
const assumedCoverAir = structuredClone(pin); assumedCoverAir.exteriorAir = { material: "air", paddingMm };
assert.ok(validateSpec(assumedCoverAir).some(issue => issue.level === "error" && issue.path === "/exteriorAir"));
// Exercise the same parameter confirmation and source-specific spec as the desktop.
const reviewState = new ProjectState(projectDir,"v2512");
reviewState.restoreDraft(air);
const previewBasis = ()=>({spec:reviewState.spec()!,sourceSha256:a.identity.geometrySha256,sourceFile:join(projectDir,a.identity.geometryFile),identity:a.identity.specSha256,workflowSettingsSha256:reviewState.hash()});
const request = {window:{regions:["solid","air"] as [string,string],minMm:[0,0,0] as [number,number,number],maxMm:[4,4,4] as [number,number,number]},
	meshSizeMm:1, transitionMm:2, volumeTolerance:0.001,areaTolerance:0.001};
configureInterfaceRefinement(reviewState,()=>{},previewBasis(),{...request,partitionMethod:"source-shells"});
const sourceShellSpec = reviewGeometrySpec(reviewState.draft,a.identity.geometryFile)!;
assert.equal(sourceShellSpec.mesh.cadBoundaryRefinement?.partitionMethod,"source-shells");
const seen:string[]=[];
const sourceShellPreview = await engine.previewThermalDomains(sourceShellSpec,{onProgress:e=>seen.push(e.phase)});
assert.ok(seen.includes("source-shell-partition"));assert.equal(sourceShellPreview.volumeMeshGenerated,false);
assert.deepEqual(sourceShellPreview.regions.map(r=>r.id).sort(),a.regions.map(r=>r.id).sort());
configureInterfaceRefinement(reviewState,()=>{},previewBasis(),request);
assert.equal(reviewState.spec()!.mesh.cadBoundaryRefinement?.partitionMethod,"source-shells");
configureInterfaceRefinement(reviewState,()=>{},previewBasis(),{...request,repairNativeSolids:true});
assert.equal(reviewState.spec()!.mesh.cadBoundaryRefinement?.repairNativeSolids,true);
configureInterfaceRefinement(reviewState,()=>{},previewBasis(),request);
assert.equal(reviewState.spec()!.mesh.cadBoundaryRefinement?.repairNativeSolids,true);
configureInterfaceRefinement(reviewState,()=>{},previewBasis(),{...request,repairNativeSolids:false});
assert.equal(reviewState.spec()!.mesh.cadBoundaryRefinement?.repairNativeSolids,undefined);
assert.throws(()=>configureInterfaceRefinement(reviewState,()=>{},previewBasis(),{...request,partitionMethod:"fragment",repairNativeSolids:true}),/requires source-shell/);
configureInterfaceRefinement(reviewState,()=>{},previewBasis(),{...request,partitionMethod:"fragment"});
assert.equal(reviewState.spec()!.mesh.cadBoundaryRefinement?.partitionMethod,undefined);
console.log("PASS desktop source-shell selection, native domain preview, retained setting and switch back");
const c = await engine.previewThermalDomains(combined); assert.equal(c.regions.length, 3); assert.ok(c.regions.every(r => r.volumeMm3 > 0)); assert.equal(c.interfaces.length, 2); assert.ok(c.interfaces.every(i => i.regions.includes("solid")));
for (const face of c.faces.filter(f => f.role === "inlet" || f.role === "outlet")) assert.equal(face.regionId, face.portId ? "coolant" : "air");
assert.equal(c.faces.filter(f => f.portId).length, 2);
for (const face of c.faces.filter(f => f.portId)) {
	assert.ok(Math.abs(face.normal[0] + 1) < 1e-9 && Math.abs(face.normal[1]) < 1e-9 && Math.abs(face.normal[2]) < 1e-9);
	assert.ok(Math.abs(face.centerMm[0] - 1.5) < 1e-6, "Coolant cap is 0.25 diameter inside its native opening");
}
for (const face of c.faces.filter(f => f.role === "interface")) {
	const opposite = c.faces.find(other => other.regionId === face.neighborRegionId && other.faceTags[0] === face.faceTags[0]);
	assert.ok(opposite);
	assert.ok(face.normal.reduce((sum, value, axis) => sum + value * opposite.normal[axis], 0) < -.9999);
}
writeFileSync(join(projectDir, "thermal-domain-native-preview.json"), JSON.stringify(c, (_, value) => ArrayBuffer.isView(value) ? Array.from(value as Float32Array) : value));
writeFileSync(join(projectDir, "thermal-domain-native-spec.json"), JSON.stringify(combined));
console.log("PASS native combined solids + internal coolant + exterior air; independent port/air BC ownership");
if (process.argv.includes("--mesh")) {
	pin.title = "61-pin liquid-domain mesh acceptance";
	pin.mesh.cellSizeMm = .8;
	pin.mesh.layers = 6;
	pin.mesh.mesher = "gmsh";
	pin.boundaries = [{ id: "coolant_in", where: { kind: "port", id: "in" }, condition: { kind: "inlet", temperatureC: 25, flow: { kind: "volumetric", litersPerMin: .1 } } }, { id: "coolant_out", where: { kind: "port", id: "out" }, condition: { kind: "outlet", gaugePressurePa: 0 } }];
	pin.heatSources = [{ id: "heat", body: "solid", powerW: 10 }];
	const pinCase = await engine.generateCase(pin, { skipCalibration: true, strictMesh: true });
	const pinMesh = await engine.mesh(pinCase.caseDir, undefined, undefined, { strictMesh: true, diagnoseMesh: true });
	writeFileSync(join(projectDir, "thermal-domain-pin-mesh.json"), JSON.stringify({ caseDir: pinCase.caseDir, report: pinMesh }, null, 2));
	assert.ok(pinMesh.checkMeshPassed, JSON.stringify(pinMesh.problems)); assert.ok(pinMesh.quality?.passed); assert.equal(pinMesh.regions.length, 2);
	console.log("PASS 61-pin coverPlate native mesh, conversion, conformal interfaces and extended mesh quality");
	air.title = "Enclosure air mesh acceptance";
	air.heatSources = [{ id: "heat", body: "solid", powerW: 10 }];
	const airCase = await engine.generateCase(air, { skipCalibration: true, strictMesh: true });
	const airMesh = await engine.mesh(airCase.caseDir, undefined, undefined, { strictMesh: true, diagnoseMesh: true });
	writeFileSync(join(projectDir, "thermal-domain-air-mesh.json"), JSON.stringify({ caseDir: airCase.caseDir, report: airMesh }, null, 2));
	assert.ok(airMesh.checkMeshPassed, JSON.stringify(airMesh.problems)); assert.ok(airMesh.quality?.passed); assert.equal(airMesh.regions.length, 2);
	console.log("PASS air enclosure native mesh and extended mesh quality");
	const generated = await engine.generateCase(combined, { skipCalibration: true, strictMesh: true });
	const report = await engine.mesh(generated.caseDir, undefined, undefined, { strictMesh: true, diagnoseMesh: true });
	writeFileSync(join(projectDir, "thermal-domain-native-mesh.json"), JSON.stringify({ projectDir, caseDir: generated.caseDir, report }, null, 2));
	assert.equal(report.regions.length, 3); assert.equal(report.checkMeshPassed, true, JSON.stringify(report.problems)); assert.ok(report.quality?.passed);
	assert.ok(report.conformalInterfaces?.length === 2);
	const airU = readFileSync(join(generated.caseDir, "0/air/U"), "utf8");
	const coolantU = readFileSync(join(generated.caseDir, "0/coolant/U"), "utf8");
	assert.match(airU, /air_in\s*\{\s*type\s+surfaceNormalFixedValue/);
	assert.match(coolantU, /coolant_in\s*\{\s*type\s+flowRateInletVelocity/);
	assert.doesNotMatch(airU, /coolant_in|coolant_out/);
	assert.doesNotMatch(coolantU, /air_in|air_out/);
	assert.match(readFileSync(join(generated.caseDir, "constant/air/thermophysicalProperties"), "utf8"), /equationOfState\s+perfectGas/);
	assert.match(readFileSync(join(generated.caseDir, "constant/coolant/thermophysicalProperties"), "utf8"), /Cp\s+4181/);
	assert.match(readFileSync(join(generated.caseDir, "0/solid/T"), "utf8"), /solid_to_air/);
	assert.match(readFileSync(join(generated.caseDir, "0/solid/T"), "utf8"), /solid_to_coolant/);
	const owners = collectMeshCheckEvidence(generated.caseDir, ["solid", "air", "coolant"], combined).regions;
	assert.equal(owners.find(row => row.name === "solid")?.sourceCadPattern, "*");
	assert.equal(owners.find(row => row.name === "air")?.generatedDomain, "exteriorAir");
	assert.equal(owners.find(row => row.name === "coolant")?.generatedDomain, "internalChannels");
	console.log("PASS three-region OpenFOAM conversion, conformal interfaces and extended mesh quality", generated.caseDir);
}
assert.equal(existsSync(join(projectDir, "runs")), false);
if (!process.argv.includes("--mesh")) assert.equal(existsSync(join(projectDir, "cases")), false, "Domain preview must not generate a Case or volume mesh");
console.log("Artifacts", projectDir);
