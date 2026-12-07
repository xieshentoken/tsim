import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildContinuousCheckpointSurface } from "../src/engine/checkpoint-continuous-surface.ts";
import { sectionRuntime } from "../src/engine/foam/historical-section.ts";
import { checkpointFixture } from "./lib/checkpoint-fixture.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "thermal-continuous-test-")));
const originalRuntime = process.env.THERMAL_SECTION_PVPYTHON;
const exec = promisify(execFile);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const grid = join(root, "grid.zip"), checkpoint = join(root, "checkpoint.zip");
const options = {gridArchivePath:grid, checkpointArchivePath:checkpoint, outputDir:root};
async function clean() {
	assert.ok(!(await readdir(root)).some(name => name.startsWith("thermal-checkpoint-continuous-")), "Every path must release its private workspace.");
}

try {
	await writeFile(grid, "not an archive"); await writeFile(checkpoint, "not an archive");
	await assert.rejects(buildContinuousCheckpointSurface({...options, gridArchivePath:"relative.zip"}), /absolute archive paths/);
	await assert.rejects(buildContinuousCheckpointSurface({...options, gridArchivePath:join(root,"missing.zip")}), /original grid ZIP is missing or unreadable/);
	await assert.rejects(buildContinuousCheckpointSurface({...options, gridArchivePath:root}), /nonempty regular archive/);
	const linked = join(root,"linked.zip"); await symlink(grid, linked);
	await assert.rejects(buildContinuousCheckpointSurface({...options, gridArchivePath:linked}), /without links/);
	const cancelled = new AbortController(); cancelled.abort(new Error("cancel before runtime"));
	await assert.rejects(buildContinuousCheckpointSurface({...options, signal:cancelled.signal}), /cancel before runtime/);
	process.env.THERMAL_SECTION_PVPYTHON = "relative-pvpython";
	await assert.rejects(buildContinuousCheckpointSurface(options), /absolute path to an executable ParaView/);
	await clean();

	// This executable is a protocol fixture. It exercises the real child lifecycle and output reader without standing in for native acceptance.
	const fixture = join(root,"fixture-pvpython"), mode = join(root,"mode.txt"), pid = join(root,"worker.pid");
	await writeFile(fixture, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const workspace = process.argv.at(-1), mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid));
if (mode === 'missing') {}
else if (mode === 'cancel') { process.on('SIGTERM', () => {}); setInterval(() => {}, 100); console.log(JSON.stringify({progress:'fixture ready'})); }
else if (mode === 'protocol') { console.log('unstructured worker output'); setInterval(() => {}, 100); }
else {
 let data = Buffer.alloc(60);
 [0,0,0,1,0,0,0,1,0,20,25,30].forEach((v,i) => data.writeFloatLE(v,i*4));
 [0,1,2].forEach((v,i) => data.writeUInt32LE(v,48+i*4));
 const meta = {schemaVersion:1,time:'42',rangeC:[20,30],patches:[{region:'solid_a',regionKind:'solid',patch:'wall',role:'boundary',positionsMm:{offset:0,length:9},temperatureC:{offset:36,length:3},triangles:{offset:48,length:3}}],nativeFaces:1,triangles:1,inputFingerprint:'a'.repeat(64),archiveSha256:{grid:'b'.repeat(64),checkpoint:'c'.repeat(64)},warnings:['Protocol fixture.']};
 const patch = meta.patches[0];
 if (mode === 'index') data.writeUInt32LE(0x7fc00000,48);
 if (mode === 'repeat') data.writeUInt32LE(0,52);
 if (mode === 'coordinate') data.writeFloatLE(NaN,0);
 if (mode === 'temperature') data.writeFloatLE(Infinity,36);
 if (mode === 'absolute') data.writeFloatLE(-300,36);
 if (mode === 'coverage') patch.temperatureC.length=2;
 if (mode === 'bounds') patch.temperatureC.offset=Number.MAX_SAFE_INTEGER;
 if (mode === 'fraction') patch.temperatureC.offset=36.5;
 if (mode === 'overlap') patch.temperatureC.offset=0;
 if (mode === 'range') meta.rangeC=[0,30];
 if (mode === 'inventory') meta.triangles=2;
 if (mode === 'triangle-envelope') meta.triangles=8000000;
 if (mode === 'triangle-limit') meta.triangles=8000001;
 if (mode === 'identity') meta.inputFingerprint=['a'.repeat(64)];
 if (mode === 'patch') patch.region=['solid_a'];
 if (mode === 'duplicate') meta.patches.push({...patch});
 if (mode === 'trailing') data=Buffer.concat([data,Buffer.alloc(4)]);
 fs.writeFileSync(path.join(workspace,'surface.json'),mode === 'metadata' ? 'not metadata' : JSON.stringify(meta));
 fs.writeFileSync(path.join(workspace,'surface.bin'),data);
 if (mode === 'budget') fs.truncateSync(path.join(workspace,'surface.bin'),161*1024*1024);
}
`);
	await chmod(fixture,0o700);
	process.env.THERMAL_SECTION_PVPYTHON = fixture;
	await writeFile(mode,"valid");
	const result = await buildContinuousCheckpointSurface(options);
	assert.equal(result.bundle.time,"42"); assert.equal(result.bundle.preview,undefined);
	assert.equal(result.nativeFaces,1); assert.equal(result.triangles,1);
	assert.deepEqual([...result.bundle.patches[0].temperatureC],[20,25,30]);
	assert.deepEqual([...result.bundle.patches[0].triangles],[0,1,2]);
	assert.deepEqual([...result.bundle.patches[0].positionsMm],[0,0,0,1,0,0,0,1,0]);
	const failures: Array<[string,RegExp]> = [
		["index",/missing temperature point/], ["repeat",/repeats a point index/], ["coordinate",/Nonfinite.*coordinate/],
		["temperature",/surface temperature/], ["absolute",/surface temperature/], ["coverage",/coverage disagree/],
		["bounds",/binary array bounds/], ["fraction",/binary array bounds/], ["overlap",/arrays overlap/],
		["range",/colour range disagrees/], ["inventory",/triangle inventory disagrees/], ["identity",/archive identity/],
		["triangle-envelope",/triangle inventory disagrees/], ["triangle-limit",/face or triangle budget/],
		["patch",/patch identity/], ["duplicate",/Duplicate or conflicting/], ["trailing",/trailing bytes/],
		["budget",/metadata\/binary budget/], ["protocol",/Unexpected token|JSON|worker response/],
		["missing",/did not publish complete surface/], ["metadata",/invalid surface metadata/],
	];
	for (const [value, message] of failures) { await writeFile(mode,value); await assert.rejects(buildContinuousCheckpointSurface(options), message); await clean(); }
	await writeFile(mode,"cancel");
	const controller = new AbortController();
	await assert.rejects(buildContinuousCheckpointSurface({...options, signal:controller.signal, onProgress:() => controller.abort(new Error("stop continuous fixture"))}), /stop continuous fixture/);
	const workerPid = Number(await readFile(pid,"utf8"));
	assert.throws(() => process.kill(workerPid,0), {code:"ESRCH"}, "Cancellation must wait for the child to terminate, including SIGKILL escalation.");
	await clean();
	console.log("PASS continuous child protocol, little-endian arrays, strict identities/budgets/bounds/T/indices, cancellation escalation and temporary cleanup");

	if (originalRuntime === undefined) delete process.env.THERMAL_SECTION_PVPYTHON; else process.env.THERMAL_SECTION_PVPYTHON = originalRuntime;
	await assert.rejects(buildContinuousCheckpointSurface(options), /not a zip|not a ZIP|BadZip/i);
	await clean();
	const native = checkpointFixture();
	native.checkpoint.file("checkpoint-manifest.json",JSON.stringify({...native.cm,inputFingerprint:"f".repeat(64)}));
	const gridBytes = await native.grid.generateAsync({type:"nodebuffer"});
	const checkpointBytes = await native.checkpoint.generateAsync({type:"nodebuffer"});
	await writeFile(grid,gridBytes); await writeFile(checkpoint,checkpointBytes);
	await assert.rejects(buildContinuousCheckpointSurface(options), /different input manifest/);
	assert.equal(sha(await readFile(grid)),sha(gridBytes)); assert.equal(sha(await readFile(checkpoint)),sha(checkpointBytes));
	assert.ok((await lstat(grid)).isFile());
	await clean();
	console.log("PASS real ParaView worker rejects malformed ZIP and mismatched original/checkpoint identity before geometry; original inputs unchanged");
	const runtime = await sectionRuntime();
	const {stdout} = await exec(runtime, ["--disable-registry", "-B", fileURLToPath(new URL("./test-checkpoint-continuous.py",import.meta.url))], {
		cwd:root, timeout:120_000, maxBuffer:2 * 1024 ** 2,
		env:{PATH:process.env.PATH, PYTHONNOUSERSITE:"1", VTK_SMP_MAX_THREADS:"4", OPENBLAS_NUM_THREADS:"1", OMP_NUM_THREADS:"1"},
	});
	const acceptance = stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
	assert.ok(acceptance.some(row => row.passContinuous === true), "Native holes, disconnected islands, gaps, contacts and temperature gradients must pass direct worker acceptance.");
	assert.ok(acceptance.some(row => row.passConstantReduction === true), "Constant-temperature reduction must pass its native coverage and scalar-error safeguards.");
	await clean();
	console.log("PASS real ParaView native holes, disconnected islands, contact separation, temperature gradients and guarded reduction fixtures");
} finally {
	if (originalRuntime === undefined) delete process.env.THERMAL_SECTION_PVPYTHON; else process.env.THERMAL_SECTION_PVPYTHON = originalRuntime;
	await rm(root,{recursive:true,force:true});
}
