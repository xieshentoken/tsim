/** Current source -> continuous two-solid proof -> real graft -> normal native acceptance. No solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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
sys.path[:0]=[sys.argv[2], os.environ['THERMAL_OCP_PYTHON_DIR']]
from OCP.BRepPrimAPI import BRepPrimAPI_MakeTorus, BRepPrimAPI_MakeBox
from OCP.gp import gp_Pnt
from owned_patch_native import third_body_clearance
from owned_patch_native import read, solids
from owned_box_volume import measure_fill, removal_matches
from cad_two_solid_graft import outside_material_witnesses
from local_junction_native import check
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
with TemporaryDirectory() as temp:
    folder=Path(temp);(folder/'mesh-si.msh').write_bytes(b'test mesh')
    import gzip,hashlib
    fixture=Path(sys.argv[2]).parents[2]/'qa/measured-29-body/source-shell-partition-20261203/j2-finite-housing-fill.brep.gz'
    raw=gzip.decompress(fixture.read_bytes())
    assert hashlib.sha256(raw).hexdigest()=='b6cfd91ee7d4b64f83f65ca46081dcaa653cc0f8ad3f8ece72d2290f8908ac43'
    surface_file=folder/'curved.brep';surface_file.write_bytes(raw)
    fragments=solids(read(surface_file));fill=measure_fill(fragments,.001,2)
    assert fill['passed'] and 9e-10 < fill['differenceMm3'] < 1e-9
    assert not measure_fill(fragments[0:1],.001,2)['passed']
    assert not measure_fill(fragments,.00101,2)['passed']
    tiny=BRepPrimAPI_MakeBox(5e-5,5e-5,5e-5).Solid()
    assert measure_fill([tiny],(5e-5)**3,1)['passed']
    assert not measure_fill([tiny],1.25*(5e-5)**3,1)['passed']
    assert not removal_matches(0,[1e-14,2e-14],1e-10)
    assert not removal_matches(3e-15,[1e-14,2e-14],1e-10,1e-16)
    assert not removal_matches(1.5e-14,[1e-14,2e-14],1e-10,2e-14)
    assert removal_matches(1.5e-14,[1e-14,2e-14],1e-10,1e-16)
    launcher=folder/'failed-launcher';launcher.write_text('#!/bin/sh\\necho "ERROR: Failed to mount the OpenFOAM volume" >&2\\nexit 1\\n');launcher.chmod(0o700)
    with patch.dict(os.environ,{'THERMAL_OPENFOAM_LAUNCHER':str(launcher),'THERMAL_OPENFOAM_BASHRC':'','THERMAL_OPENFOAM_ENV':''}):
        receipt=check(folder,['metal','polymer'])
    assert receipt['status']=='not-run' and receipt['regions']==[] and 'mount' in receipt['reason']
window=[-.5,-.5,-.5,.5,.5,.5]
ring=BRepPrimAPI_MakeTorus(5,1).Solid()
assert third_body_clearance(ring,window)['clear']
for origin, size in [((-2,-2,-2),4), ((0,0,0),1), ((-.1,-.1,-.1),.2), ((.5,0,0),1)]:
    body=BRepPrimAPI_MakeBox(gp_Pnt(*origin),size,size,size).Solid()
    assert not third_body_clearance(body,window)['clear'], (origin,size)
from owned_patch_proof import certify_source_box
left=BRepPrimAPI_MakeBox(gp_Pnt(-2,-2,-2),2.04,4,4).Solid()
right=BRepPrimAPI_MakeBox(gp_Pnt(0,-2,-2),2,4,4).Solid()
third=BRepPrimAPI_MakeBox(gp_Pnt(.1,.12,.13),.02,.02,.02).Solid()
try:
    certify_source_box([left,right],[right,third,left],'source','brep',[2,0],window,2)
except ValueError as error:
    assert 'third source body' in str(error)
else:
    raise AssertionError('A buried third material was accepted as a two-material union.')
original=lambda p: {'inside':['metal','polymer'],'boundary':[]}
candidate=lambda p: {'inside':['metal'],'boundary':[]}
sites=[{'label':'inner','point':[0,0,0],'sourceRegions':['polymer','metal']},
       {'label':'unmodified','point':[2,2,2],'sourceRegions':['polymer','metal']}]
remote=outside_material_witnesses(sites,[window],original,candidate)
assert (remote['checked'],remote['failed'],remote['rows'][0]['label'])==(1,1,'unmodified')
assert outside_material_witnesses(sites,[window],original,original)['failed']==0
import gmsh
gmsh.initialize(readConfigFiles=False);gmsh.option.setNumber('General.Terminal',0)
gmsh.model.occ.addBox(-2,-2,-2,2.04,4,4);gmsh.model.occ.addBox(0,-2,-2,2,4,4)
gmsh.model.occ.synchronize();gmsh.write(sys.argv[1]);gmsh.finalize()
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
const nativeEnclosure = process.argv.includes("--native-enclosure");
const owned = await repairTwoSolidOwnershipPatch({ home, project, sourceFile: source, sourceSha256, spec, folder, signal: new AbortController().signal,
	request: { ...(nativeEnclosure&&{method:"two-solid-source-ownership",sourceProof:{method:"native-four-half-prism-enclosure",maxDepth:0}}), window: { regions: ["metal", "polymer"], minMm: [-.5, -2, -2], maxMm: [.5, 2, 2] }, owner: "metal", meshSizeMm: .3, witnesses: [{ pointMm: [2.5, 0, 0], expectedRegion: "air" }] } });
assert.equal(owned.result.status, "verified", JSON.stringify(owned.result.blockers));
if(nativeEnclosure)assert.equal(JSON.parse(await readFile(owned.result.continuousProof!.path,"utf8")).method,"native-four-half-prism-source-enclosure-v2");
assert.equal(owned.result.meshChecks.materialOwnership?.passed, true);
assert.equal(owned.result.meshChecks.materialOwnership?.complete, true);
assert.ok(owned.result.candidate.preview?.triangles);
const receiptSha256 = createHash("sha256").update(await readFile(owned.file)).digest("hex");
spec.mesh.junctionRepairs = [{ receiptFile: relative(project, owned.file), receiptSha256 }];
// A valid hash can identify a superseded proof. Exercise selection using the actual proof bytes.
const activeProofFile = owned.result.continuousProof!.path;
const activeProof = await readFile(activeProofFile);
const activeReceipt = await readFile(owned.file);
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
try {
	const obsolete = { ...JSON.parse(activeProof.toString("utf8")), method: "native-four-half-prism-source-enclosure-v1" };
	const oldBytes = JSON.stringify(obsolete);
	const oldReceipt = JSON.parse(activeReceipt.toString("utf8"));
	oldReceipt.continuousProof.sha256 = digest(oldBytes);
	const receiptBytes = JSON.stringify(oldReceipt);
	await writeFile(activeProofFile, oldBytes);
	await writeFile(owned.file, receiptBytes);
	const retiredSpec = structuredClone(spec);
	retiredSpec.mesh.junctionRepairs![0].receiptSha256 = digest(receiptBytes);
	await assert.rejects(verifyJunctionSelections(project, retiredSpec, sourceSha256), /predates source edge and vertex/);
} finally {
	await writeFile(activeProofFile, activeProof);
	await writeFile(owned.file, activeReceipt);
}
await verifyJunctionSelections(project, spec, sourceSha256);
const runtime = findRuntime(home); assert.ok(runtime);
const engine = new LocalEngine({ projectDir: project, geometry: worker, runtime: { description: runtime.description, run(command, options) {
	assert.ok(/^(gmshToFoam|splitMeshRegions|checkMesh)\b/.test(command) || command === "wmake" || command.includes("/nativeMaterialPoints' -regions"));
	return runtime.run(command, options);
}, start() { throw new Error("No thermal solver is authorized."); } }, localModelBytes: async () => 0, calibrationFile: join(work, "no-calibration.json") });
const generated = await engine.generateCase(spec, { skipCalibration: true, strictMesh: true, caseKey: randomUUID() });
const evidence = JSON.parse(await readFile(join(generated.caseDir, ".thermal/cad-material-mesh.json"), "utf8"));
assert.equal(evidence.junctionGrafts[0].contract, "two-solid-source-ownership");
assert.equal(evidence.junctionGrafts[0].seamFailureCount, 0);
assert.equal(evidence.junctionGrafts[0].overlapInteriorSamples, 25);
assert.equal(evidence.junctionGrafts[0].verificationPoints.length, 325);
assert.equal(evidence.sourceShellPartition.nativeSolidRepair.exactCount, 2);
const graftedBodies = evidence.sourceShellPartition.nativeSolidRepair.bodies.filter((body: {graftBoundsMm?: number[][]}) => body.graftBoundsMm?.length);
assert.deepEqual(graftedBodies.map((body: {region: string}) => body.region), ["polymer"]);
const polymer = evidence.regions.find((body: {region: string}) => body.region === "polymer");
assert.ok(Math.abs(polymer.originalSourceVolumeMm3 - 32) < 1e-8);
assert.ok(Math.abs(polymer.approvedVolumeAdjustmentMm3 + 0.64) < 1e-8);
assert.ok(Math.abs(polymer.sourceVolumeMm3 - 31.36) < 1e-8);
assert.ok(Math.abs(polymer.relativeVolumeError - (polymer.meshVolumeMm3 / 31.36 - 1)) < 1e-8);
const report = await engine.mesh(generated.caseDir, undefined, undefined, { strictMesh: true });
assert.ok(report.checkMeshPassed, report.problems.join("\n")); assert.ok(report.materialMeshAcceptance?.passed); assert.ok(report.materialOwnership?.passed);
await assertMaterialMeshAcceptance(generated.caseDir, spec, report.regions.map(row => row.name));
const proofFile = join(generated.caseDir, ".thermal/junction-grafts", receiptSha256, "continuous-proof.json");
const originalProof = await readFile(proofFile);
try {
	await appendFile(proofFile, "\n");
	await assert.rejects(assertMaterialMeshAcceptance(generated.caseDir, spec, report.regions.map(row => row.name)), /needs current source/);
} finally { await writeFile(proofFile, originalProof); }
await assertMaterialMeshAcceptance(generated.caseDir, spec, report.regions.map(row => row.name));
if(nativeEnclosure){
	const frozenReceipt=join(generated.caseDir,".thermal/junction-grafts",receiptSha256,"receipt.json");
	const originalReceipt=await readFile(frozenReceipt);
	try{
		const legacy=JSON.parse(originalProof.toString("utf8"));legacy.method="native-four-half-prism-source-enclosure-v1";
		const bytes=Buffer.from(JSON.stringify(legacy));const frozen=JSON.parse(originalReceipt.toString("utf8"));
		frozen.continuousProof.sha256=createHash("sha256").update(bytes).digest("hex");
		await writeFile(proofFile,bytes);await writeFile(frozenReceipt,JSON.stringify(frozen));
		await assert.rejects(materialMeshSnapshot(generated.caseDir,report.regions.map(row=>row.name)),/predates source edge and vertex tolerance checks/);
	}finally{await writeFile(proofFile,originalProof);await writeFile(frozenReceipt,originalReceipt);}
	await assertMaterialMeshAcceptance(generated.caseDir,spec,report.regions.map(row=>row.name));
}
assert.equal(createHash("sha256").update(await readFile(source)).digest("hex"), sourceSha256);
console.log(JSON.stringify({ passed: true, work, caseDir: generated.caseDir, cells: report.cells, receiptFile: owned.file }));
