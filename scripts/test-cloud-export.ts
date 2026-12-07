import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { buildCase } from "../src/engine/templates/case.ts";
import { buildCloudExport, exportCheckedMeshPackage } from "../src/engine/cloud-handoff/export.ts";
import { sha, stable } from "../src/engine/export/snapshot.ts";
import type { CloudIdentity, CloudResultManifest } from "../src/engine/cloud-handoff/contract.ts";

const scratch = mkdtempSync(join(tmpdir(), "thermal-cloud-export-"));
try {
	const projectDir = join(scratch, "project"), caseDir = join(projectDir, "cases", "accepted");
	const spec = JSON.parse(readFileSync("tutorials/02-heated-plate/spec.json", "utf8"));
	const build = buildCase(spec);
	const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
	for (const [path, content] of Object.entries(build.files)) put(join(caseDir, path), content);
	const meta = { spec, plan: build.plan, monitors: build.monitors, maxIterations: build.maxIterations, localSecret: "not-for-transfer", localSource: "/Users/private-person/cad/source.step" };
	put(join(caseDir, ".thermal/case.json"), JSON.stringify(meta));
	put(join(caseDir, ".thermal/mesh.json"), JSON.stringify({ checkMeshPassed: true, regions: build.plan.regions.map(r => ({ name: r.name, kind: r.kind, cells: r.cells })) }));
	const header = (name: string, cls: string, body: string) => `FoamFile { version 2.0; format ascii; class ${cls}; object ${name}; }\n${body}\n`;
	for (const region of build.plan.regions) {
		for (const [name, cls, body] of [["points", "vectorField", "1\n((0 0 0))"], ["faces", "faceList", "1\n(3(0 0 0))"], ["owner", "labelList", "1\n(0)"], ["neighbour", "labelList", "0\n()"], ["boundary", "polyBoundaryMesh", "1\n(outer { type wall; nFaces 1; startFace 0; })"]]) put(join(caseDir, "constant", region.name, "polyMesh", name), header(name, cls, body));
	}
	cpSync(join(caseDir, "0.orig"), join(caseDir, "0"), { recursive: true });
	put(join(caseDir, "mesh.msh"), "large-unnecessary-mesh-source");
	put(join(caseDir, "cad.step"), "never-transfer-cad");
	put(join(caseDir, "processor0/100/T"), "never-transfer-processors");
	put(join(caseDir, "log.old"), "never-transfer-old-logs");
	const identity: CloudIdentity = { project: "project", task: "task", attempt: "attempt", fingerprint: "frozen-setup", specHash: sha(stable(spec)), inputsHash: "frozen-inputs", caseHash: sha(readFileSync(join(caseDir, ".thermal/case.json"))), meshHash: sha(readFileSync(join(caseDir, ".thermal/mesh.json"))) };
	const original = () => {
		const walk = (dir: string): Array<[string, string]> => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [[join(dir, entry.name), sha(readFileSync(join(dir, entry.name)))]]);
		return stable(walk(caseDir));
	};
	const before = original();
	const make = (destination: string) => exportCheckedMeshPackage({ projectDir, caseDir, identity, destination: join(scratch, destination) });
	const first = await make("package");
	assert.equal(first.stopPolicy.kind, "thermal-steady-strict-v1");
	assert.ok(first.files.some(file => file.path.includes("/polyMesh/points")));
	assert.ok(!first.files.some(file => /mesh\.msh|cad\.step|processor|log\.old|0\.orig|Allrun/.test(file.path)));
	const exportedMeta = readFileSync(join(scratch, "package/case/.thermal/case.json"), "utf8");
	assert.ok(!/localSecret|private-person|not-for-transfer/.test(exportedMeta));
	assert.equal(original(), before);
	await assert.rejects(make("package"), /EEXIST/);
	await assert.rejects(exportCheckedMeshPackage({ projectDir, caseDir, identity, destination: join(projectDir, "wrong") }), /outside the project/);
	await assert.rejects(buildCloudExport({ projectDir, caseDir, identity: { ...identity, caseHash: "changed" } }), /record changed/);
	const sourceMeta = readFileSync(join(caseDir, ".thermal/case.json"), "utf8");
	meta.spec.physics.time = { kind: "transient", endTimeS: 1, timeStepS: 0.1, writeEveryS: 0.1 };
	put(join(caseDir, ".thermal/case.json"), JSON.stringify(meta));
	await assert.rejects(buildCloudExport({ projectDir, caseDir, identity: { ...identity, caseHash: sha(readFileSync(join(caseDir, ".thermal/case.json"))) } }), /steady|unsupported/);
	put(join(caseDir, ".thermal/case.json"), sourceMeta);
	console.log("ok cloud export binds original case and mesh records, omits CAD/prior outputs/private metadata and preserves source bytes");

	const tools = join(scratch, "tools"); mkdirSync(tools);
	const stub = `#!/usr/bin/env python3
import json, os, shutil, sys
from pathlib import Path
name=Path(sys.argv[0]).name
mode=os.environ.get('FAKE_MODE','success')
if name=='chtMultiRegionSimpleFoam' and '-help' in sys.argv:
 print('Using: OpenFOAM-'+('2506' if mode=='wrong-build' else '2512')+' - visit www.openfoam.com\\nBuild: fixture')
 sys.exit(0)
root=Path.cwd()
meta=json.loads((root/'.thermal/case.json').read_text())
if name=='checkMesh':
 print('Enabling all (cell, face, edge, point) topology checks.\\nEnabling all geometry checks.')
 print('Using all regions: ('+' '.join(r['name'] for r in meta['plan']['regions'])+')')
 for r in meta['plan']['regions']:
  print('Mesh stats '+r['name']+'\\ncells: '+str(r['cells'])+'\\nChecking topology...\\nTopological cell zip-up check OK.\\nChecking geometry...\\nCell determinant (wellposedness) : 1\\nMesh OK.')
 print('End');sys.exit(2 if mode=='mesh-fail' else 0)
if name=='reconstructPar':
 print('reconstructed');sys.exit(3 if mode=='reconstruct-fail' else 0)
if name in ('foamDictionary','decomposePar'): sys.exit(0)
if name=='mpirun':
 os.execvp(sys.argv[3],sys.argv[3:])
if name=='chtMultiRegionSimpleFoam':
 def table(region,name,header,rows):
  path=root/'postProcessing'/region/name/'0'/'values.dat';path.parent.mkdir(parents=True,exist_ok=True);path.write_text(header+'\\n'+rows)
 for monitor in meta['monitors']['residuals']:
  value='0.1' if mode=='unsettled' else '0.00001'
  table(monitor['region'],monitor['name'],'# Time\\tp_rgh_initial\\th_initial','0\\t'+value+'\\t0.02\\n100\\t'+value+'\\t0.02\\n')
 for monitor in meta['monitors']['patchAverage']:
  table(monitor['region'],monitor['name'],'# Time\\taverage(T)','0\\t300\\n100\\t300\\n')
 shutil.copytree(root/'0',root/'100')
 if mode=='missing-field': (root/'100'/meta['plan']['regions'][0]['name']/'T').unlink()
 print('trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).')
 if mode=='fpe-crash': print('Foam::sigFpe::sigHandler(int)\\nFloating point exception (core dumped)')
 print('Time = 100\\nEnd')
 if '-parallel' in sys.argv: print('Finalising parallel run')
 sys.exit(4 if mode=='solver-fail' else 0)
`;
	for (const name of ["foamDictionary", "checkMesh", "chtMultiRegionSimpleFoam", "decomposePar", "reconstructPar", "mpirun"]) { put(join(tools, name), stub); chmodSync(join(tools, name), 0o755); }
	const env = { ...process.env, PATH: tools + ":" + process.env.PATH, WM_PROJECT_VERSION: "v2512" };
	const run = (name: string, cores = 1, mode = "success") => execFileSync("python3", [join(scratch, name, "run-remote.py"), "--cores", String(cores)], { env: { ...env, FAKE_MODE: mode }, stdio: "pipe" });
	execFileSync("python3", ["-c", "import ast,sys;ast.parse(open(sys.argv[1]).read())", join(scratch, "package/run-remote.py")]);
	// Exact official startup notice and MPI tail, plus real failures after End. Forbid
	// read_text so the regression protects streaming behavior, not only small fixtures.
	execFileSync("python3", ["-c", `import importlib.util,sys,tempfile
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('runner',sys.argv[1]);runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)
banner='trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).\\n'
with tempfile.TemporaryDirectory() as folder:
 path=Path(folder)/'solver.log'
 for suffix,ended,failed in [('End\\n',True,False),('End\\nFinalising parallel run\\n',True,False),('End\\nFloating point exception (core dumped)\\n',True,True),('End\\nFoam::sigFpe::sigHandler(int)\\n',True,True),('End\\n[2] --> FOAM FATAL IO ERROR: invalid field\\n',True,True),('End\\nresidual = nan\\n',True,True),('Time = 10\\n',False,False)]:
  path.write_text(banner+suffix)
  with patch.object(Path,'read_text',side_effect=AssertionError('must stream log')):
   result=runner.solver_log_status(path)
  assert result['ended']==ended and bool(result['problem'])==failed,result
 with path.open('w') as output:
  output.write(banner)
  for _ in range(100000): output.write('ExecutionTime = 1 s ClockTime = 1 s\\n')
  output.write('End\\nFinalising parallel run\\n')
 with patch.object(Path,'read_text',side_effect=AssertionError('must stream large log')):
  assert runner.solver_log_status(path)=={'ended':True,'problem':None}
`, join(scratch, "package/run-remote.py")]);
	run("package");
	const result = JSON.parse(readFileSync(join(scratch, "package/return/result-manifest.json"), "utf8")) as CloudResultManifest;
	assert.equal(result.inputFingerprint, first.inputFingerprint);
	assert.equal(result.finalTime, "100");
	assert.ok(result.resourceUsage && result.resourceUsage.solverWallMs >= 0 && result.resourceUsage.diskSamples > 0);
	assert.equal(result.state, "converged");
	for (const file of result.files) { const path = join(scratch, "package/return", file.path); assert.equal(readFileSync(path).length, file.bytes); assert.equal(sha(readFileSync(path)), file.sha256); }
	for (const input of first.files) assert.equal(result.files.find(file => file.path === input.path)?.sha256, input.sha256);
	assert.ok(!result.files.some(file => /processor|work-case/.test(file.path)));
	assert.equal(JSON.parse(readFileSync(join(scratch, "package/return/case/.thermal/run.json"), "utf8")).caseDir, ".");
	assert.throws(() => run("package"));
	console.log("ok standalone serial runner emits exact return digests, native run identity and original input files with no remote absolute paths");
	for (const mode of ["wrong-build", "mesh-fail", "unsettled", "solver-fail", "fpe-crash", "missing-field", "reconstruct-fail"]) {
		await make(mode);
		assert.throws(() => run(mode, mode === "reconstruct-fail" ? 2 : 1, mode));
		assert.ok(!existsSync(join(scratch, mode, "return/result-manifest.json")));
		assert.ok(existsSync(join(scratch, mode, "failure.json")));
	}
	await make("parallel"); run("parallel", 2);
	assert.ok(existsSync(join(scratch, "parallel/return/case/log.reconstructPar")));
	assert.match(readFileSync(join(scratch, "parallel/return/execution/system/decomposeParDict"), "utf8"), /numberOfSubdomains 2/);
	assert.match(readFileSync(join(scratch, "parallel/return/case/system/decomposeParDict"), "utf8"), /numberOfSubdomains 1/);
	await make("tampered"); put(join(scratch, "tampered/case/system/fvSchemes"), "tampered");
	assert.throws(() => run("tampered")); assert.ok(!existsSync(join(scratch, "tampered/work-case")));
	await make("linked"); const point = join(scratch, "linked/case/constant", build.plan.regions[0].name, "polyMesh/points");
	rmSync(point); symlinkSync(join(caseDir, "constant", build.plan.regions[0].name, "polyMesh/points"), point);
	assert.throws(() => run("linked")); assert.ok(!existsSync(join(scratch, "linked/work-case")));
	assert.equal(original(), before);
	console.log("ok failed mesh, unsettled run, nonzero solver exit, missing field, failed reconstruction, modified bytes and linked inputs never publish success; parallel output retains reconstruction logs");
	console.log("Cloud runner tests use command fixtures; no real solver, mesh generation, network transfer or Colab run was performed.");
} finally { rmSync(scratch, { recursive: true, force: true }); }
