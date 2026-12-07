/** Real ordinary geometry-worker coverage; mesh utilities only, no solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GeometryWorker, GeometryWorkerError, type TetMeshJob } from "../src/engine/cad/worker.ts";
import { readSourceShellEvidence } from "../src/engine/cad/source-shell-evidence.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { childEnv, homeLayout } from "../src/platform/home.ts";

const root = resolve(import.meta.dirname, ".."), home = homeLayout(process.env.THERMAL_HOME ?? join(root, ".thermal-home"));
const work = mkdtempSync(join(tmpdir(), "thermal-source-shell-partition-"));
const source = join(work, "touch-and-positive-gap.step"), envScript = join(home.runtime, "gmsh/gmsh-env.sh");
const env = appCadEnvironment(home, childEnv(home));
execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", envScript, `
import os,sys
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber('General.Terminal',0)
for x in [0,4,8.05]:gmsh.model.occ.addBox(x,0,0,4,4,4)
gmsh.model.occ.synchronize()
gmsh.write(sys.argv[1])
gmsh.finalize()
`, source], { env, stdio: "pipe" });
const sha = () => createHash("sha256").update(readFileSync(source)).digest("hex");
const sourceSha256 = sha(), worker = new GeometryWorker(envScript, { env, script: join(root, "src/engine/cad/worker.py") });
const job: TetMeshJob = { file: source, bodies: [0, 1, 2].map(index => ({ index, region: `part${index}` })),
	enclosure: { min: [-.001, -.001, -.001], max: [.01305, .005, .005] }, fluidRegion: "air", patches: [],
	sizes: { part0: .0015, part1: .0015, part2: .0015, air: .0015 }, curvatureElements: 0, msh: join(work, "mesh.msh"),
	cadBoundaryRefinement: { sourceSha256, partitionMethod: "source-shells", scopes: [
		{ regions: ["part0", "part1"], min: [.0035, 0, 0], max: [.0045, .004, .004], size: .0005, thickness: .001 }],
		partitionWitnesses: [{ label: "positive gap", point: [.008025, .002, .002], sourceRegions: [], expectedRegion: "air" }],
		acceptance: { volumeRelativeTolerance: .001, interfaceAreaRelativeTolerance: .001 } } };
mkdirSync(join(work, "geometry"));
const phases: string[] = [];
const result = await worker.mesh(job, join(work, "geometry"), { onProgress: event => phases.push(event.phase) });
assert.ok(phases.includes("source-shell-partition"));
assert.ok(result.cadMaterialMesh);
assert.deepEqual(Object.keys(result.cells).sort(), ["air", "part0", "part1", "part2"]);
for (const row of result.cadMaterialMesh.regions.filter(row => row.region !== "air")) {
	assert.ok(Math.abs(row.sourceVolumeMm3! - 64) < 1e-7);
	assert.ok(Math.abs(row.cadVolumeMm3 - 64) < 1e-7);
	assert.ok(Math.abs(row.meshVolumeMm3 - 64) < 1e-7);
}
assert.ok(result.interfaces.some(pair => pair.includes("part0") && pair.includes("part1")));
assert.ok(!result.interfaces.some(pair => pair.includes("part1") && pair.includes("part2")), "positive air gap must survive");
const recoveredJob = { ...job, cadBoundaryRefinement: { ...job.cadBoundaryRefinement!, repairNativeSolids: true } };
const repaired = await worker.mesh(recoveredJob, join(work, "geometry"));
assert.deepEqual(repaired.cells,result.cells);
const repairedVolumes = repaired.cadMaterialMesh?.regions.filter(row=>row.region!=="air") ?? [];
assert.equal(repairedVolumes.length,3);
for (const region of repairedVolumes) assert.ok(Math.abs(region.sourceVolumeMm3!-64)<1e-7);
await assert.rejects(worker.mesh({ ...job, cadBoundaryRefinement: { ...job.cadBoundaryRefinement!, sourceSha256: "0".repeat(64) } }, join(work, "geometry")), /STEP changed/);
await assert.rejects(worker.mesh({ ...job, ports: [{ name: "unsupported", center: [0, 0], diameter: .001 }] }, join(work, "geometry")), /plain enclosure/);
await assert.rejects(worker.mesh({ ...job, cadBoundaryRefinement: { ...job.cadBoundaryRefinement!, partitionWitnesses: [
	{ label: "wrong material", point: [.008025, .002, .002], sourceRegions: [], expectedRegion: "part1" }] } }, join(work, "geometry")), error => {
	assert.ok(error instanceof GeometryWorkerError);
	assert.match(error.message, /fails an explicit original-CAD material witness/);
	const proof = error.details.sourceShellPartition as { status: string; sourceSha256: string; brepSha256: string; evidenceFile: string; engineeringAccepted: boolean; materialWitnesses: { passed: boolean; rows: Array<{ pointMm: number[] }> } };
	const display = readSourceShellEvidence(proof, sourceSha256);
	assert.ok(display);
	assert.equal(display.solidCount,3);
	assert.ok(display.enclosureVolumeBalance?.passed);
	assert.ok(Math.abs(display.enclosureVolumeBalance.enclosureVolumeMm3-14.05*6*6)<1e-9);
	assert.ok(Math.abs(display.enclosureVolumeBalance.differenceMm3)<1e-7);
	assert.equal(display.nativeValidity?.status,"passed");
	assert.deepEqual(display.nativeValidity.failedFragmentIndices0,[]);
	assert.equal(display.witnesses[0].passed,false);
	assert.equal(display.witnesses[0].candidate.insideFragmentCount,1);
	assert.deepEqual(display.witnesses[0].candidate.inside,["air"]);
	assert.equal(readSourceShellEvidence(proof,"0".repeat(64)),undefined);
	assert.equal(proof.status, "blocked"); assert.equal(proof.engineeringAccepted, false);
	assert.equal(proof.sourceSha256, sourceSha256); assert.equal(proof.materialWitnesses.passed, false);
	assert.ok(proof.materialWitnesses.rows[0].pointMm.every((value, axis) => Math.abs(value - [8.025, 2, 2][axis]) < 1e-12));
	const saved = JSON.parse(readFileSync(proof.evidenceFile, "utf8")); assert.deepEqual(saved, proof);
	assert.equal(createHash("sha256").update(readFileSync(join(proof.evidenceFile, "../partition-mm.brep"))).digest("hex"), proof.brepSha256);
	return true;
});
assert.equal(sha(), sourceSha256);
execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "native checks", envScript, `
import os,sys
from pathlib import Path
sys.path[:0]=[os.environ['GMSH_PYTHON_DIR'],os.environ['THERMAL_OCP_PYTHON_DIR'],sys.argv[1]]
import gmsh
from OCP.BRep import BRep_Builder
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
from OCP.BRepTools import BRepTools
from OCP.TopAbs import TopAbs_INTERNAL,TopAbs_UNKNOWN
from OCP.gp import gp_Pnt
from local_junction_identity import native_signature,gmsh_signature
from source_shell_identity import serialized_signatures
from source_shell_witnesses import verify
from source_shell_partition import enclosure_volume_balance
from source_shell_cover import reconcile,children
from owned_patch_native import read,solids
from OCP.TopoDS import TopoDS_Solid
import json
evidence=next((Path(sys.argv[2])/'geometry').rglob('source-shell-partition/partition.json'))
receipt=json.loads(evidence.read_text())
shapes=solids(read(evidence.parent/'partition-mm.brep'))
mapped=[b['fragmentIndices'] for b in receipt['bodies']]
duplicate=TopoDS_Solid();builder=BRep_Builder();builder.MakeSolid(duplicate)
for shell in children(shapes[mapped[0][0]]):builder.Add(duplicate,shell)
ref=([-1,-1,-1],[13.05,5,5],1e-5)
cover,reason=reconcile([*shapes,duplicate],mapped,*ref)
assert reason is None and len(cover[1])==len(shapes) and cover[2]['removedFluidFragmentIndices0']==[len(shapes)]
assert all(before.IsSame(after) for before,after in zip(shapes,cover[1],strict=True))
assert reconcile(shapes,mapped,*ref)[0] is None,'a necessary air cavity must survive'
assert reconcile([*shapes,duplicate],[*mapped,[len(shapes)]],*ref)[0] is None,'solid lineage must never be removed'
assert reconcile([*shapes,duplicate],mapped,[-1,-1,-2],[13.05,5,5],1e-5)[0] is None,'mismatched enclosure'
assert enclosure_volume_balance([0,0,0],[4,4,4],[48,16],1e-5)['passed']
for volumes in ([48,16,16],[48]):
 balance=enclosure_volume_balance([0,0,0],[4,4,4],volumes,1e-5)
 assert not balance['passed'] and abs(balance['differenceMm3'])==16
# Re-read a real, unchanged native part before accepting original one-based face IDs.
from source_solid_repair import prepare as prepare_solids
from types import SimpleNamespace
import hashlib
base=Path(sys.argv[2])
original=BRepPrimAPI_MakeBox(2,3,4).Solid()
raw=base/'protected-box.brep'
assert BRepTools.Write_s(original,str(raw))
with raw.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
protection={'region':'stock','originalBrepSha256':digest,'faces':[1,2]}
def protect(config,tag):
 return prepare_solids(raw,digest,[BRepPrimAPI_MakeBox(2,3,4).Solid()],[SimpleNamespace(index=0,region='stock')],
                       base/tag,1e-3,lambda *args,**kwargs:None,use_xde=False,protections=[config])
prepared,proof=protect(protection,'protected-ok')
assert len(prepared)==1 and proof['bodies'][0]['protectedSourceFaces']==[1,2] and proof['exactCount']==1
for tag,config,message in [('changed',{**protection,'originalBrepSha256':'0'*64},'changed'),
                           ('range',{**protection,'faces':[7]},'face numbers'),
                           ('duplicate',{**protection,'faces':[1,1]},'face numbers')]:
 try:protect(config,tag)
 except ValueError as exc:assert message in str(exc),exc
 else:raise AssertionError('invalid source mating face protection was accepted')
box=BRepPrimAPI_MakeBox(4,4,4).Solid()
BRep_Builder().Add(box,BRepBuilderAPI_MakeVertex(gp_Pnt(2,2,2)).Vertex().Oriented(TopAbs_INTERNAL))
folder=Path(sys.argv[2]);path=folder/'internal-vertex.brep';BRepTools.Write_s(box,str(path))
gmsh.initialize(readConfigFiles=False);gmsh.option.setNumber('General.Terminal',0)
try:
 gmsh.model.occ.importShapes(str(path));gmsh.model.occ.synchronize();tag,=[t for d,t in gmsh.model.getEntities(3)]
 assert gmsh_signature(gmsh,(3,tag))!=native_signature(box),'test must exercise a genuinely omitted internal vertex'
 proof,_=serialized_signatures(gmsh,[tag],folder)
 assert proof[tag]==native_signature(box),'complete serialized fingerprint must match exactly'
finally:gmsh.finalize()
left=BRepPrimAPI_MakeBox(4,4,4).Solid();right=BRepPrimAPI_MakeBox(gp_Pnt(3,0,0),4,4,4).Solid()
fixed=BRepPrimAPI_MakeBox(gp_Pnt(4,0,0),3,4,4).Solid()
w=[dict(label='known overlap',point=[3.5,2,2],sourceRegions=['left','right'],expectedRegion='left')]
bad=verify([left,right],['left','right'],[left,right],[['left'],['right']],w)
assert not bad['passed'] and bad['rows'][0]['candidate']['inside']==['left','right']
good=verify([left,right],['left','right'],[left,fixed],[['left'],['right']],w)
assert good['passed']
duplicate=verify([left],['left'],[left,left],[['left'],['left']],[dict(label='duplicate fragment',point=[2,2,2],sourceRegions=['left'],expectedRegion='left')])
assert not duplicate['passed'] and duplicate['rows'][0]['candidate']['insideFragmentCount']==2
mapping=verify([left],['left'],[left],[['left','right']],[dict(label='ambiguous fragment',point=[2,2,2],sourceRegions=['left'],expectedRegion='left')])
assert not mapping['passed'] and mapping['mappingConflicts']
import OCP.BRepClass3d as native_classifiers
original_classifier=native_classifiers.BRepClass3d_SolidClassifier
class ReportedUnknownClassifier:
 def __init__(self,shape):pass
 def Perform(self,point,tolerance):pass
 def State(self):return TopAbs_UNKNOWN
native_classifiers.BRepClass3d_SolidClassifier=ReportedUnknownClassifier
try:
 unknown=verify([left],['left'],[left],[['left']],[dict(label='unknown native state',point=[2,2,2],sourceRegions=[],expectedRegion='left')])
 assert not unknown['passed'] and unknown['rows'][0]['candidate']['unknownFragmentCount']==1
 assert 'UNKNOWN' in unknown['rows'][0]['candidate']['unknownFragments'][0]['state']
finally:native_classifiers.BRepClass3d_SolidClassifier=original_classifier
`, join(root, "src/engine/cad"), work], { env, stdio: "pipe" });
console.log(JSON.stringify({ passed: true, work, cells: result.cells, sourceSha256 }));
