/** Standalone export-package behavior; no CAD, solver, provider or real project. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { buildRemoteExport, bundleRemoteRunner } from "../src/engine/export/remote-bundle.ts";
import type { ExportFile } from "../src/engine/export/files.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "thermal-remote-package-")));
// macOS tmpdir has no spaces, but a source project may have them.
const project = join(scratch, "source project"), staging = join(scratch, "staging"), moved = join(scratch, "moved");
mkdirSync(join(project, "cad"), { recursive: true });
mkdirSync(staging);
const runtimePath = join(scratch, "runner.mjs");
writeFileSync(runtimePath, await bundleRemoteRunner(resolve("src/engine/export/remote-cli.ts")));
const geometryWorkerPath = resolve("src/engine/cad/worker.py");
const base = JSON.parse(readFileSync("tutorials/02-heated-plate/spec.json", "utf8")) as SimulationSpec;
const options = { projectDir: project, spec: base, geometryWorkerPath, remoteRunnerPath: runtimePath };
const initial = await buildRemoteExport(options);
const unsupported = JSON.parse(readFileSync("examples/rve-bn-epoxy.spec.json","utf8")) as SimulationSpec;
await assert.rejects(buildRemoteExport({...options,spec:unsupported}),/Microstructure/);
assert.deepEqual(initial.map(f => f.path).sort(), ["Allmesh", "Allrun", "README.md", "remote-runner.mjs", "requirements.txt", "spec.json"].sort());
await assert.rejects(buildRemoteExport({ ...options, remoteRunnerPath: join(scratch,"missing.mjs") }), /runner is missing/);
const wrongVersion = structuredClone(base); wrongVersion.runtime.version = "v2606";
await assert.rejects(buildRemoteExport({ ...options, spec: wrongVersion }), /v2512/);
const calculix = JSON.parse(readFileSync("tutorials/03-lid-warpage/spec.json", "utf8")) as SimulationSpec;
await assert.rejects(buildRemoteExport({ ...options, spec: calculix }), /CalculiX-only/);
console.log("ok prebuilt self-contained runner, version and solver routing; missing packaged assets fail closed");

const cad = JSON.parse(readFileSync("examples/cold-plate.spec.json", "utf8")) as SimulationSpec;
assert.equal(cad.geometry.kind,"cad");
if (cad.geometry.kind !== "cad") throw new Error("CAD fixture required");
cad.geometry.file = "cad/fixture.step";
const source = join(project, "cad/fixture.step");
const original = "ISO-10303-21;\n/* display-free packaging fixture; no CAD execution */\nEND-ISO-10303-21;\n";
writeFileSync(source, original);
const files = await buildRemoteExport({ ...options, spec: cad });
assert.equal(existsSync(join(project,"cases")),false);
assert.equal(readFileSync(source,"utf8"),original);
assert.deepEqual(files.filter(f=>f.path.startsWith("worker/")).map(f=>f.path).sort(),["worker.py","geometry_diagnostics.py","geometry_revisions.py", "overlap_repair.py","preview_tessellation.py","worker_progress.py","model_cache.py","overlap_workspace.py", "overlap_inspection.py", "mesh_interfaces.py", "mesh_partition_diagnostics.py", "tet_boundary_refinement.py", "msh_ascii.py", "gmsh_failure.py", "geometry_memory.py", "cover_planform.py", "surface_patches.py", "thermal_domains.py"].map(name=>"worker/"+name).sort());
assert.ok(files.some(f=>f.path === "cad/model.step" && f.source === source));
const exportedSpec=JSON.parse(String(files.find(f=>f.path === "spec.json")!.content));
assert.equal(exportedSpec.geometry.file,"cad/model.step");
assert.ok(!JSON.stringify(exportedSpec).includes(project));
const linked=join(project,"cad/linked.step");symlinkSync(source,linked);
cad.geometry.file="cad/linked.step";
await assert.rejects(buildRemoteExport({ ...options,spec:cad }),/linked/);
cad.geometry.file="../outside.step";
await assert.rejects(buildRemoteExport({ ...options,spec:cad }),/project-relative/);
console.log("ok CAD and all worker modules are planned without mesh generation; source stays intact and links/path escapes are refused");

function materialize(entries: ExportFile[], directory: string) {
	for (const file of entries) {
		const target=join(directory,file.path);mkdirSync(dirname(target),{recursive:true});
		if(file.source)copyFileSync(file.source,target);else writeFileSync(target,file.content!);
	}
}
materialize(files,staging);renameSync(staging,moved);
const cli=(...args:string[])=>execFileSync(process.execPath,[join(moved,"remote-runner.mjs"),...args],{cwd:"/",encoding:"utf8",stdio:"pipe"});
const check=JSON.parse(cli("check-inputs"));assert.equal(check.valid,true);assert.match(check.signature,/^[a-f0-9]{64}$/);
for(const script of ["Allmesh","Allrun"])execFileSync("bash",["-n",join(moved,script)]);
try {
	execFileSync(process.execPath,[join(moved,"remote-runner.mjs"),"mesh"],{cwd:"/",encoding:"utf8",stdio:"pipe",env:{...process.env,WM_PROJECT_VERSION:"",THERMAL_OPENFOAM_ENV:"/dev/null"}});
	assert.fail("Unloaded target runtime must be refused");
} catch(error) { assert.match(String((error as {stderr?:unknown}).stderr),/Load the ESI\/OpenCFD/); }
assert.equal(existsSync(join(moved,"cases")),false);
assert.equal(existsSync(join(moved,".remote-operation.lock")),false);
console.log("ok unpacked package runs from a foreign cwd, validates its inputs, and rejects an unloaded OpenFOAM environment without meshing");

const fakeEnv=join(scratch,"fake-target-env.sh"), invoked=join(scratch,"unexpected-command");
const commands=["chtMultiRegionSimpleFoam","blockMesh","gmshToFoam","splitMeshRegions","checkMesh"];
writeFileSync(fakeEnv,'export WM_PROJECT_VERSION=2512\n'+commands.map(name=>`${name}(){ echo unexpected > ${JSON.stringify(invoked)}; return 99; }`).join("\n")+"\n");
writeFileSync(join(moved,".remote-state.json"),JSON.stringify({version:1,signature:check.signature,cores:1,caseDir:"cases/fixture-1234"}));
writeFileSync(join(moved,"cad/model.step"),original+"/* edited after meshing */\n");
try {
	execFileSync(process.execPath,[join(moved,"remote-runner.mjs"),"run"],{cwd:"/",encoding:"utf8",stdio:"pipe",env:{...process.env,THERMAL_OPENFOAM_ENV:fakeEnv}});
	assert.fail("Changed CAD must invalidate a prepared mesh");
} catch(error) { assert.match(String((error as {stderr?:unknown}).stderr),/changed after mesh generation/); }
assert.equal(existsSync(invoked),false);
assert.equal(existsSync(join(project,"cases")),false);
console.log("ok changed STEP invalidates prepared mesh before any target solver/mesh command; no application state or network calls");
console.log("remote export evidence:", scratch);
