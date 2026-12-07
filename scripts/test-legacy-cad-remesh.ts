/** Remesh an explicitly supplied historical Case COPY; never starts a solver or assigns provenance. */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { frozenGeometryIdentity, sha256, writeJsonAtomic } from "../src/engine/acceleration/dataset.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";

const supplied = process.argv[2];
if (!supplied || !process.env.THERMAL_HOME) throw new Error("Usage: THERMAL_HOME=<isolated home> node scripts/test-legacy-cad-remesh.ts <source Case directory>");
const sourceCase = resolve(supplied), sourceProject = dirname(dirname(sourceCase));
mkdirSync(resolve(import.meta.dirname, "../.scratch"), { recursive: true });
const scratch = mkdtempSync(join(resolve(import.meta.dirname, "../.scratch"), "legacy-remesh-"));
// OpenFOAM requires a path without spaces. The alias contains no data; every output is in scratch.
const alias = join("/private/tmp", `thermal-legacy-${process.pid}`); symlinkSync(scratch, alias);
const projectDir = join(alias, "project"), caseDir = join(projectDir, "cases", "legacy-61");
const home = { ...homeLayout(join(alias, "home")), runtime: homeLayout(process.env.THERMAL_HOME).runtime }; ensureHome(home);
const runtime = findRuntime(home); assert.ok(runtime, "OpenFOAM is required for this native gate.");
let starts = 0, commands = 0;
const guarded: RuntimeAdapter = { description: runtime.description,
	run: (command, options) => { assert.doesNotMatch(command, /(?:^|\s)(?:chtMultiRegion|mpirun)/); commands++; return runtime.run(command, options); },
	start() { starts++; throw new Error("This gate must never start a solver."); } };
try {
	cpSync(sourceCase, caseDir, { recursive: true });
	const metaPath = join(caseDir, ".thermal/case.json"), original = readFileSync(metaPath, "utf8"), meta = JSON.parse(original) as CaseMeta;
	assert.equal(meta.spec.geometry.kind, "cad"); if (meta.spec.geometry.kind !== "cad") throw new Error("CAD fixture required");
	assert.equal(existsSync(join(caseDir, ".thermal/cad-source.json")), false);
	assert.equal(meta.cadSourceIdentityVersion, undefined);
	const step = join(projectDir, meta.spec.geometry.file); mkdirSync(dirname(step), { recursive: true }); cpSync(join(sourceProject, meta.spec.geometry.file), step);
	const originalRun = readFileSync(join(caseDir, ".thermal/run.json"), "utf8");
	const engine = new LocalEngine({ projectDir, runtime: guarded, localModelBytes: async () => 0, calibrate: false });
	const mesh = await engine.mesh(caseDir);
	assert.equal(mesh.checkMeshPassed, true, mesh.problems.join("; "));
	assert.equal(existsSync(join(caseDir, ".thermal/cad-source.json")), false, "Remesh must not backdate today's STEP identity into an old Case.");
	assert.equal(readFileSync(metaPath, "utf8"), original); assert.equal(readFileSync(join(caseDir, ".thermal/run.json"), "utf8"), originalRun);
	await assert.rejects(frozenGeometryIdentity(projectDir, caseDir, meta.spec), /no frozen source/);
	// Even a newly sealed legacy solve cannot provide the missing generation-time CAD identity.
	writeJsonAtomic(join(caseDir, ".thermal/run-inputs.json"), { schemaVersion: 1, runId: "legacy-61@1", inputsHash: "a".repeat(64) });
	await assert.rejects(frozenGeometryIdentity(projectDir, caseDir, meta.spec), /no frozen source/);
	writeJsonAtomic(metaPath, { ...meta, cadSourceIdentityVersion: 1 });
	const before = commands; await assert.rejects(engine.mesh(caseDir), /no frozen source/); assert.equal(commands, before);
	const source = await inspectedSource(step);
	writeJsonAtomic(join(caseDir, ".thermal/cad-source.json"), { schemaVersion: 1, projectFile: meta.spec.geometry.file, sha256: source.sha256, sizeBytes: source.size });
	writeFileSync(step, readFileSync(step, "utf8") + "\n");
	await assert.rejects(engine.mesh(caseDir), /no longer matches/); assert.equal(commands, before);
	await assert.rejects(engine.startRun(caseDir), /no longer matches/); assert.equal(starts, 0);
	writeFileSync(join(scratch, "evidence.json"), JSON.stringify({ mesh, commands, solverStarts: starts, sourceCaseSha256: sha256(original), legacyAttributionRejected: true, modernMissingAndChangedSourceRejected: true }, null, 2));
	console.log(`PASS real historical Case copy remesh: ${mesh.cells} cells, ${mesh.regions.length} regions; no new CAD attribution; modern missing/changed source refused; solver starts ${starts}. Evidence: ${scratch}/evidence.json`);
} finally { rmSync(alias); }
