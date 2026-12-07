/** Exercises the authenticated-transport contract through a network-disabled local v2512 fixture. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { createColabCloudBackend } from '../src/app/main/cloud-jobs/colab-backend.ts';
import type { CloudJobBinding } from '../src/app/main/simulation-workflow/cloud-job-backend.ts';
import { checkedResidentMeshReceipt, residentMeshPolicy } from '../src/engine/cloud-handoff/resident-contract.ts';
import { meshInputFingerprint } from '../src/app/main/simulation-workflow/cloud-mesh-recipe.ts';
import { dictionary } from '../src/engine/foam/dict.ts';
import { rectilinearPlan, type CadBody } from '../src/engine/cad/plan.ts';
import { cloudMeshRunner } from '../src/engine/cloud-handoff/mesh-runner.ts';
import { remoteRunner } from '../src/engine/cloud-handoff/remote-runner.ts';
import { sha, stable } from '../src/engine/export/snapshot.ts';
import type { SimulationSpec } from '../src/spec/schema.ts';

const docker = (args: string[], input?: string) => execFileSync('docker', args, { input, encoding: 'utf8' });
const configured = process.env.THERMAL_RESIDENT_TEST_CONTAINER;
if (!configured || docker(['inspect', '--format', '{{.HostConfig.NetworkMode}}', configured]).trim() !== 'none')
	throw new Error('Set THERMAL_RESIDENT_TEST_CONTAINER to an isolated Linux OpenCFD v2512 container with Python and /content.');

const name: string = configured;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'thermal-resident-test-')));
const ownedJobs: string[] = [];
const inside = (code: string) => docker(['exec','-i',name,'python3','-'], code);
try {
	await exercise();
} finally {
	inside(`import shutil
from pathlib import Path
for name in ${JSON.stringify(ownedJobs)}:
    shutil.rmtree(Path(name), ignore_errors=True)`);
	rmSync(scratch, { recursive: true, force: true });
}

async function exercise() {
	const shim = join(scratch,'colab-docker');
	writeFileSync(shim, '#!/usr/bin/env node\n' + `
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const [op, ...args] = process.argv.slice(2), host = ${JSON.stringify(name)};
if (op === 'status') console.log('[fixture] active | Hardware: CPU | Shape: Standard | Variant: DEFAULT');
else if (op === 'exec') process.stdout.write(execFileSync('docker',['exec','-i',host,'python3','-'],{input:fs.readFileSync(args.at(-1))}));
else if (op === 'upload') execFileSync('docker',['cp',args[2],host+':'+args[3]]);
else if (op === 'download') execFileSync('docker',['cp',host+':'+args[2],args[3]]);
else process.exit(1);
`,{mode:0o700});
	const backend = createColabCloudBackend({cliPath:shim,session:'fixture', limits:{maxCores:1,maxMemoryGiB:1.5}});
	const signal = AbortSignal.timeout(300000);
	const destinationIdentity = await backend.identify(signal);
	const spec = {
	  geometry:{kind:'cad'},
	  boundaries:[
	    {id:'Hot_Base',where:{kind:'bodyFace',body:'copper',side:'zMin'},condition:{kind:'surfacePower',powerW:10}},
	    {id:'Cold_Air',where:{kind:'bodyFace',body:'air',side:'zMax'},condition:{kind:'fixedTemperature',temperatureC:20}},
	  ],
	  mesh:{resolution:'coarse',maxCells:10000,cellSizeMm:1},
	} as SimulationSpec;
	const bodies = [{id:'copper',indices:[0],role:'solid',material:'copper'},{id:'air',indices:[1],role:'fluid',material:'air'}] as CadBody[];
	const plan = rectilinearPlan(spec,bodies,{x:[1e-7,0.01],y:[0,0.008],z:[0,0.002,0.005],owner:[0,1]},undefined,true);
	const policy = residentMeshPolicy(plan,spec);
	const meshJobId = randomUUID();
	const pkg = join(scratch,'mesh-package');
	mkdirSync(join(pkg,'case/system'),{recursive:true});
	const entries: Record<string,string> = {
	  'case/system/blockMeshDict': plan.blockMeshDict!,
	  'case/system/controlDict':dictionary('system','controlDict',{application:'blockMesh',startFrom:'startTime',startTime:0,stopAt:'endTime',endTime:1,deltaT:1,writeControl:'timeStep',writeInterval:1,writeFormat:'ascii',writePrecision:17,writeCompression:'off'}),
	  'run-remote.py':cloudMeshRunner,
	};
	const files = Object.entries(entries).map(([path, data]) => {
		writeFileSync(join(pkg, path), data);
		return { path, bytes: Buffer.byteLength(data), sha256: sha(data) };
	});
	const setupFingerprint = sha('setup'), recipeHash = sha('recipe');
	const meshManifest = {format:'thermal-cloud-mesh-input-v1',handoffId:meshJobId,identity:{setupFingerprint,recipeHash},files,meshPolicy:{kind:'blockMesh-v2512',regions:plan.regions.map(region=>region.name),cells:plan.cells,resident:policy}} as const;
	const inputFingerprint = meshInputFingerprint(meshManifest);
	writeFileSync(join(pkg,'input-manifest.json'),JSON.stringify({...meshManifest,inputFingerprint}));
	const meshBinding: CloudJobBinding = {jobId:meshJobId,exportId:meshJobId,inputFingerprint,destinationIdentity,mode:'resident-mesh',request:{kind:'mesh',revision:1,specHash:sha('spec'),retainOnTarget:true,targetId:backend.target.id,cores:1,memoryGiB:1,wallMinutes:3}};
	const remotePath = (id:string) => '/content/thermal-sim-cloud-v1-'+destinationIdentity+'/'+id;
	const getStatus = async(job:CloudJobBinding) => {
	  for (;;) {
	    await setTimeout(300,undefined,{signal});
	    const remote = (await backend.query(job,job.jobId,signal))!;
	    if (!['queued','running'].includes(remote.status)) return remote;
	  }
	};
	ownedJobs.push(remotePath(meshJobId));
	let up = 0;
	await backend.upload(meshBinding,pkg,signal,p=>{up=p.bytes});
	await backend.submit(meshBinding,signal);
	const meshStatus=await getStatus(meshBinding);
	if (meshStatus.status!=='succeeded') {
	  console.log(docker(['exec',name,'cat',remotePath(meshJobId)+'/supervisor.log']));
	  console.log(docker(['exec',name,'tail','-100',remotePath(meshJobId)+'/solver.log']));
	}
	assert.equal(meshStatus.status,'succeeded');
	const raw=await backend.downloadMeshReceipt!(meshBinding,meshJobId,signal);
	const {receipt,sha256:receiptSha256} = checkedResidentMeshReceipt(raw,{jobId:meshJobId,handoffId:meshJobId,inputFingerprint,destinationIdentity,setupFingerprint,recipeHash,policy});
	assert.equal(receipt.cells, plan.cells);
	assert.ok(Math.abs(receipt.patches.find(p=>p.name==='Hot_Base')!.areaM2-(0.01-1e-7)*0.008)<1e-15);
	assert.ok(Math.abs(receipt.patches.find(p=>p.name==='Cold_Air')!.areaM2-(0.01-1e-7)*0.008)<1e-15);
	assert.equal(receipt.interfaces[0].faces,80);
	assert.equal(receipt.quality.regions.length,2);
	assert.equal(inside(`import pathlib
p=pathlib.Path(${JSON.stringify(remotePath(meshJobId))})
print((p/'download').exists(), list(p.rglob('log.solver')))`).trim(),'False []');
	console.log('resident mesh receipt', JSON.stringify({cells:receipt.cells,areas:receipt.patches.filter(p=>p.name==='Hot_Base'||p.name==='Cold_Air'),interfaceFaces:receipt.interfaces[0].faces,recipeUpload:up,receiptDownload:Buffer.byteLength(raw as string),meshBytes:receipt.meshBytes,meshFiles:receipt.files.length}));
	assert.throws(() => checkedResidentMeshReceipt(raw, {jobId:randomUUID(),handoffId:meshJobId,inputFingerprint,destinationIdentity,setupFingerprint,recipeHash,policy}), /approved job/);
	inside(`import json, re, shutil, tempfile
from pathlib import Path
job = Path(${JSON.stringify(remotePath(meshJobId))})
source = job / 'input'
module = {'__name__': 'mesh_test'}
exec(compile((source / 'run-remote.py').read_text(), 'mesh-worker', 'exec'), module)
policy = json.loads((source / 'input-manifest.json').read_text())['meshPolicy']['resident']
def reject(fn, message):
    try:
        fn()
    except (ValueError, RuntimeError) as error:
        if message in str(error):
            return
        raise
    raise AssertionError('Expected a validation failure: ' + message)
with tempfile.TemporaryDirectory(dir=job) as temporary:
    case = Path(temporary)
    log = case / 'checkMesh.log'
    # Even valid complete per-region output with an ending failure and code zero is a failed run.
    original = (source / 'checkMesh.log').read_text()
    log.write_text(re.sub(r'^End$', 'Failed 1 mesh checks.\\nEnd', original, flags=re.M))
    reject(lambda: module['strict_mesh_checks'](log, policy['regions']), 'failed strict target mesh')
    shutil.copytree(source / 'return' / 'constant', case / 'constant')
    mesh = case / 'constant' / 'copper' / 'polyMesh'
    boundary = mesh / 'boundary'
    original_boundary = boundary.read_text()
    tampered = re.sub(r'(Hot_Base\\s*\\{\\s*type\\s+)wall', r'\\g<1>patch', original_boundary)
    assert original_boundary != tampered
    boundary.write_text(tampered)
    reject(lambda: module['verify_box_grid'](case, policy), 'Unexpected boundary patch range or role')
    boundary.write_text(original_boundary)
    points = mesh / 'points'
    mesh_points = points.read_text()
    existing = re.search(r'^\\(([^()\\s]+)[ \\t]+([^()\\s]+)[ \\t]+([^()\\s]+)\\)$', mesh_points, re.M)
    assert existing
    x, y, z = map(float, existing.groups())
    changed = f'({x + 0.000013:.17g} {y:.17g} {z:.17g})'
    points.write_text(mesh_points[:existing.start()] + changed + mesh_points[existing.end():])
    reject(lambda: module['verify_box_grid'](case, policy), 'outside the approved lattice')
`);
	console.log('zero-exit failed checkMesh evidence, wrong boundary roles and off-grid points rejected.');
	const source = { meshJobId,receiptSha256 };
	const targetPkg = join(scratch,'solve-package');
	mkdirSync(join(targetPkg,'case/.thermal'),{recursive:true});
	const input = { 'run-remote.py': remoteRunner(), 'case/.thermal/mesh.json': JSON.stringify({checkMeshPassed:true,cells:receipt.cells,regions:receipt.regions}) };
	const solveFiles = Object.entries(input).map(([path, data]) => {
		writeFileSync(join(targetPkg, path), data);
		return { path, bytes: Buffer.byteLength(data), sha256: sha(data), executable: false };
	});
	const solveId=randomUUID();
	const identity={project:'fixture',task:'fixture',attempt:meshJobId,fingerprint:setupFingerprint,specHash:sha('spec'),inputsHash:sha('inputs'),caseHash:sha('case'),meshHash:receiptSha256};
	const stopPolicy={kind:'thermal-steady-strict-v1',windowIterations:100,temperatureChangeK:1e-4,maxResidual:1e-3,maxIterations:1000};
	const solveInputs={identity,files:solveFiles,stopPolicy,residentSource:source};
	const solveFingerprint=sha(stable(solveInputs));
	writeFileSync(join(targetPkg,'input-manifest.json'),JSON.stringify({...solveInputs,format:'thermal-cloud-input-v1',handoffId:solveId,inputFingerprint:solveFingerprint,openfoam:'OpenCFD-v2512',solver:'chtMultiRegionSimpleFoam',regions:plan.regions.map(({name,kind})=>({name,kind}))}));
	const solveBinding: CloudJobBinding = {jobId:solveId,exportId:solveId,inputFingerprint:solveFingerprint,destinationIdentity,mode:'resident-solve',residentSource:source,request:{kind:'resident-solve',meshJobId,targetId:backend.target.id,cores:1,memoryGiB:1,wallMinutes:3}};
	ownedJobs.push(remotePath(solveId));
	await backend.upload(solveBinding,targetPkg,signal,()=>{});
	const points=receipt.files.find(f=>f.path==='constant/copper/polyMesh/points')!;
	inside(`import pathlib
p=pathlib.Path(${JSON.stringify(remotePath(meshJobId)+'/input/return/'+points.path)})
data=p.read_bytes()
p.write_bytes(data[:-1]+bytes([data[-1]^1]))`);
	await backend.submit(solveBinding,signal);
	const refused=await getStatus(solveBinding);
	assert.equal(refused.status,'failed');
	assert.equal(refused.diagnostic,'retained-mesh-changed');
	assert.equal(inside(`import pathlib
p=pathlib.Path(${JSON.stringify(remotePath(solveId))})
print((p/'solver.log').exists(), list(p.rglob('log.solver')))`).trim(),'False []');
	assert.equal((await backend.resumeSubmission!(solveBinding,signal))?.status,'failed');
	console.log('tampered retained mesh refused before solver worker, duplicate resume remains terminal.');
}
