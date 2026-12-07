/** Current source -> continuous two-solid proof -> real graft -> normal native acceptance. No solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { freezePairedReplacement, verifyPairedReplacement, junctionsAfterPairedReplacement, parsePairedReplacement } from "../src/engine/cad/paired-replacement.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { repairTwoSolidOwnershipPatch } from "../src/engine/cad/two-solid-ownership.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { assertMaterialMeshAcceptance, materialMeshSnapshot } from "../src/engine/cad/material-mesh-acceptance.ts";
import { verifyJunctionSelections } from "../src/engine/cad/junction-graft.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root = resolve(import.meta.dirname, ".."), work = await realpath(await mkdtemp(join(tmpdir(), "thermal-two-solid-ownership-")));
const home = homeLayout(join(work, "home")); ensureHome(home);
await symlink(join(process.env.THERMAL_HOME ?? join(root, ".thermal-home"), "runtime"), home.runtime);
const env = appNumericEnvironment(home, appCadEnvironment(home, childEnv(home))), gmshEnv = join(home.runtime, "gmsh/gmsh-env.sh");
const project = join(work, "project"); await mkdir(project);
const source = join(project, "fixture.step");
execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv, `
import os,sys
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])
import gmsh
gmsh.initialize(readConfigFiles=False);gmsh.option.setNumber('General.Terminal',0)
gmsh.model.occ.addBox(-2,-2,-2,2.04,4,4);gmsh.model.occ.addBox(0,-2,-2,2,4,4)
gmsh.model.occ.synchronize();gmsh.write(sys.argv[1]);gmsh.finalize()
sys.path[:0]=[os.environ['THERMAL_OCP_PYTHON_DIR'],sys.argv[2]]
from pathlib import Path
from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
from OCP.gp import gp_Pnt
from paired_replacement_preview import preview,PairedPreviewError
shapes=[BRepPrimAPI_MakeSphere(gp_Pnt(i*10,0,0),3).Shape() for i in range(2)]
folder=Path(sys.argv[1]).parent
display=preview(shapes,['metal','polymer'],shapes,folder/'bounded-preview.json',max_bytes=128000,levels=((.005,.1),(1.,1.)))
assert len(display['attempts'])==2 and display['faceCoverageComplete'] and display['bytes']<=128000
assert all(not row['missingFaceIndices'] for rows in display['attempts'][-1]['faceCoverage'].values() for row in rows)
try:
    preview(shapes,['metal','polymer'],shapes,folder/'oversized-preview.json',max_bytes=16)
except PairedPreviewError:
    assert not (folder/'oversized-preview.json').exists()
else:
    raise AssertionError('An oversized display was accepted.')
`, source, join(root,"src/engine/cad")], { env, stdio: "pipe" });
const worker = new GeometryWorker(gmshEnv, { env, script: join(root, "src/engine/cad/worker.py") });
const inventory = await worker.inspect(source, join(project, ".thermal/geometry"));
const sourceSha256 = createHash("sha256").update(await readFile(source)).digest("hex");
const spec: SimulationSpec = { schemaVersion: "0.1", title: "Finite two-solid ownership", scale: "device", runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "fixture.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: inventory.bodies.map((body, i) => ({ id: i ? "polymer" : "metal", cadName: body.cadName, role: "solid", material: "al" })) },
	materials: { al: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 200 }, source: { kind: "library", libraryId: "al6063" } }, air: { kind: "fluid", name: "Air", preset: "air" } },
	fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 1, xMax: 1, yMin: 1, yMax: 1, zMin: 1, zMax: 1 } },
	heatSources: [], boundaries: (["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const).map(face => ({ id: `wall_${face}`, where: { kind: "domainFace", face }, condition: { kind: "fixedTemperature", temperatureC: 25 } })),
	interfaces: [{ between: ["metal", "polymer"], resistance: { kind: "perfectContact" } }],
	physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
	mesh: { mesher: "gmsh", resolution: "coarse", cellSizeMm: .8, maxCells: 300000, boundaryLayers: false,
		cadBoundaryRefinement: { sourceSha256, partitionMethod: "source-shells", repairNativeSolids: true, scopes: [{ regions: ["metal", "polymer"], min: [-.0005, -.002, -.002], max: [.0005, .002, .002], size: .0003, thickness: .0005 }], acceptance: { volumeRelativeTolerance: .001, interfaceAreaRelativeTolerance: .001 } } },
	outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
const folder = join(project, ".thermal/ownership build"); await mkdir(folder);

const owned = await repairTwoSolidOwnershipPatch({ home, project, sourceFile: source, sourceSha256, spec, folder, signal: new AbortController().signal,
	request: { method:"two-solid-source-ownership", window: { regions: ["metal", "polymer"], minMm: [-.5, -2, -2], maxMm: [.5, 2, 2] }, owner: "metal", meshSizeMm: .3, witnesses: [{ pointMm: [2.5, 0, 0], expectedRegion: "air" }] } });
assert.equal(owned.result.status, "verified", JSON.stringify(owned.result.blockers));
assert.equal(owned.result.meshChecks.materialOwnership?.passed, true);
assert.equal(owned.result.meshChecks.materialOwnership?.complete, true);
assert.ok(owned.result.candidate.preview?.triangles);
const receiptSha256 = createHash("sha256").update(await readFile(owned.file)).digest("hex");
spec.mesh.junctionRepairs = [{ receiptFile: relative(project, owned.file), receiptSha256 }];

const pairedFolder = join(project, ".thermal/paired build"); await mkdir(pairedFolder);
const paired = await freezePairedReplacement({home, project, sourceFile:source, sourceSha256, folder:pairedFolder,
 bodyIndices:[0,1],regionNames:["metal","polymer"],overlapOwnerBodyIndex:0,selections:spec.mesh.junctionRepairs!});
assert.equal(paired.result.canPreview,true);
assert.equal(paired.result.canAdopt,true,JSON.stringify(paired.result.blockers));
const pairedSha=createHash("sha256").update(await readFile(paired.file)).digest("hex");
spec.mesh.pairedReplacement={receiptFile:relative(project,paired.file),receiptSha256:pairedSha};
await verifyPairedReplacement(project,spec.mesh.pairedReplacement,sourceSha256);
assert.equal((await junctionsAfterPairedReplacement(project,spec,sourceSha256)).mesh.junctionRepairs,undefined);
await assert.rejects(verifyPairedReplacement(project,spec.mesh.pairedReplacement,"0".repeat(64)),/stale/);
assert.throws(()=>parsePairedReplacement({...paired.result,checks:{...paired.result.checks,wholePairCoverage:{complete:false}}}),/Unclosed/);
const previewFile=paired.result.candidate.brep!.path, previewBytes=await readFile(previewFile);
try { await appendFile(previewFile,"\n"); await assert.rejects(verifyPairedReplacement(project,spec.mesh.pairedReplacement,sourceSha256),/asset changed/); }
finally { await writeFile(previewFile,previewBytes); }
const duplicateFolder=join(project,".thermal/duplicate-pair");await mkdir(duplicateFolder);
await assert.rejects(freezePairedReplacement({home,project,sourceFile:source,sourceSha256,folder:duplicateFolder,
 bodyIndices:[0,1],regionNames:["metal","polymer"],overlapOwnerBodyIndex:0,selections:[...spec.mesh.junctionRepairs!,...spec.mesh.junctionRepairs!]}),/distinct/);
const protectedHash=execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"protection",gmshEnv,`
import os,sys,hashlib,json
sys.path[:0]=[os.environ['THERMAL_OCP_PYTHON_DIR'],sys.argv[1]]
from assembly_step import inventory,read_step
from local_junction_identity import native_signature
from OCP.BRepTools import BRepTools
from pathlib import Path
row=json.loads(Path(sys.argv[3]).read_text())['bodies'][1]
_,occurrences,_=inventory(read_step(sys.argv[2]))
shape,=[o.shape for o in occurrences if native_signature(o.shape)==row['sourceSignature']]
path=Path(sys.argv[4]);BRepTools.Write_s(shape,str(path));print(hashlib.sha256(path.read_bytes()).hexdigest())
`,join(root,"src/engine/cad"),source,paired.result.candidate.regionMap!.path,join(work,"protected-polymer.brep")],{env,encoding:"utf8"}).trim().split("\n").at(-1)!;
const protectedFolder=join(project,".thermal/protected-pair");await mkdir(protectedFolder);
const protectedPair=await freezePairedReplacement({home,project,sourceFile:source,sourceSha256,folder:protectedFolder,
 bodyIndices:[0,1],regionNames:["metal","polymer"],overlapOwnerBodyIndex:0,selections:spec.mesh.junctionRepairs!,
 sourceFaceProtections:[{region:"polymer",originalBrepSha256:protectedHash,faces:[1,2,3,4,5,6]}]});
assert.equal(protectedPair.result.canPreview,true);assert.equal(protectedPair.result.canAdopt,false);
assert.equal(protectedPair.result.checks.protection?.passed,false);
const openFolder=join(project,".thermal/open-patch");await mkdir(openFolder);
const open=await repairTwoSolidOwnershipPatch({home,project,sourceFile:source,sourceSha256,spec,folder:openFolder,signal:new AbortController().signal,
 request:{method:"two-solid-source-ownership",window:{regions:["metal","polymer"],minMm:[-.5,-.5,-.5],maxMm:[.5,.5,.5]},owner:"metal",meshSizeMm:.3,witnesses:[{pointMm:[2.5,0,0],expectedRegion:"air"}]}});
assert.equal(open.result.status,"verified",JSON.stringify(open.result.blockers));
const openPairFolder=join(project,".thermal/open-pair");await mkdir(openPairFolder);
const openPair=await freezePairedReplacement({home,project,sourceFile:source,sourceSha256,folder:openPairFolder,bodyIndices:[0,1],regionNames:["metal","polymer"],overlapOwnerBodyIndex:0,
 selections:[{receiptFile:relative(project,open.file),receiptSha256:createHash("sha256").update(await readFile(open.file)).digest("hex")}]});
assert.equal(openPair.result.canPreview,true);assert.equal(openPair.result.canAdopt,false);
assert.equal(openPair.result.checks.wholePairCoverage?.complete,false);
const halfPatches = [];
for (const [i, [minY, maxY]] of [[-2, 0], [0, 2]].entries()) {
	const halfFolder = join(project, `.thermal/side-${i}`);
	await mkdir(halfFolder);
	const half = await repairTwoSolidOwnershipPatch({ home, project, sourceFile: source, sourceSha256, spec, folder: halfFolder,
		signal: new AbortController().signal, request: { method: "two-solid-source-ownership",
			window: { regions: ["metal", "polymer"], minMm: [-.5, minY, -2], maxMm: [.5, maxY, 2] }, owner: "metal", meshSizeMm: .3,
			witnesses: [{ pointMm: [2.5, 0, 0], expectedRegion: "air" }] } });
	assert.equal(half.result.status, "verified", JSON.stringify(half.result.blockers));
	assert.equal(half.result.continuousProof?.componentEnclosed, false);
	halfPatches.push({ receiptFile: relative(project, half.file), receiptSha256: createHash("sha256").update(await readFile(half.file)).digest("hex") });
}
const twoWindows = join(project, ".thermal/two-window-pair");
await mkdir(twoWindows);
const combined = await freezePairedReplacement({ home, project, sourceFile: source, sourceSha256, folder: twoWindows,
	bodyIndices: [0, 1], regionNames: ["metal", "polymer"], overlapOwnerBodyIndex: 0, selections: halfPatches });
assert.equal(combined.result.patches.length, 2);
assert.equal(combined.result.canAdopt, true, JSON.stringify(combined.result.blockers));
assert.equal(combined.result.checks.wholePairCoverage?.complete, true);
const runtime=findRuntime(home);assert.ok(runtime);
const engine=new LocalEngine({projectDir:project,geometry:worker,runtime,localModelBytes:async()=>0,calibrationFile:join(work,"no-calibration.json")});
const domain=await engine.previewThermalDomains(spec);assert.ok(domain.regions.length===3);
const generated=await engine.generateCase(spec,{skipCalibration:true,strictMesh:true,caseKey:randomUUID()});
const report=await engine.mesh(generated.caseDir,undefined,undefined,{strictMesh:true});
assert.ok(report.checkMeshPassed,report.problems.join("\n"));assert.ok(report.materialOwnership?.passed);
await assertMaterialMeshAcceptance(generated.caseDir,spec,report.regions.map(r=>r.name));
console.log("PAIRED_NATIVE_PASS",JSON.stringify({work,paired:paired.file,caseDir:generated.caseDir,cells:report.cells}));
