/** Offline evidence fixtures only: no OpenFOAM process, edits, retries or model calls. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyOpenFoamFailure, diagnoseOpenFoamCase } from "../src/engine/foam/failure-diagnosis.ts";
import { diagnosticTools } from "../src/agent/diagnostic-tools.ts";
import { ProjectState } from "../src/agent/project-state.ts";
import type { SimulationEngine } from "../src/engine/types.ts";

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const root = mkdtempSync(join(tmpdir(), "thermal-diagnosis-"));
const project = join(root, "project");
const attemptId = "12345678-1234-4123-8123-123456789abc";
const caseName = `pin-fin-12345678-${attemptId}`;
const caseDir = join(project, "cases", caseName);
const runId = `${caseName}@123`;
mkdirSync(join(caseDir, ".thermal"), { recursive: true });
const metadata = JSON.stringify({ spec: { title: "Offline pin-fin diagnostic fixture" }, plan: { regions: [{ name: "fluid" }, { name: "solid" }] } });
writeFileSync(join(caseDir, ".thermal/case.json"), metadata);
writeFileSync(join(caseDir, ".thermal/run.json"), JSON.stringify({ runId, state: "failed" }));
const input = { projectDir: project, caseDir, runId, attemptId, expectedCaseHash: sha(metadata) };
const run = (text: string, file = "log.solver") => { writeFileSync(join(caseDir, file), text); return diagnoseOpenFoamCase(input); };
const fileHashes = () => readdirSync(caseDir, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => { const path = join(item.parentPath, item.name); return [path, sha(readFileSync(path))]; });

try {
	assert.equal(classifyOpenFoamFailure("sigFpe : Enabling floating point exception trapping (FOAM_SIGFPE).", "solver-startup", "banner"), undefined);
	assert.equal(classifyOpenFoamFailure("FOAM_SIGFPE=1", "solver-startup", "environment"), undefined);
	let result = run("sigFpe : Enabling floating point exception trapping (FOAM_SIGFPE).\nCreate time\n");
	assert.equal(result.source.bound, true);
	assert.equal(result.findings[0].code, "unknown");
	assert.equal(result.stage, "solver-startup");
	assert.ok(!result.findings.some(item => item.code === "floating-point-exception"));
	console.log("ok startup FPE trap banner is not classified as a crash or a completed solve");

	result = run('sigFpe : Enabling floating point exception trapping (FOAM_SIGFPE).\n--> FOAM FATAL ERROR:\ncannot find file "/tmp/pin-fin/0/fluid/T"\nFrom function regIOobject::readStream\n');
	assert.equal(result.findings[0].code, "missing-temperature");
	assert.equal(result.findings[0].region, "fluid");
	assert.equal(result.findings[0].file, "/tmp/pin-fin/0/fluid/T");
	assert.equal(result.findings[0].certainty, "confirmed");
	assert.ok(result.evidence.some(item => item.lines.includes('cannot find file "/tmp/pin-fin/0/fluid/T"')));
	assert.ok(result.findings[0].candidates.every(item => item.requiresApproval));
	console.log("ok missing temperature input preserves original evidence and names region and field");

	result = run('--> FOAM FATAL IO ERROR:\nCannot find patchField entry for fluid_to_solid\nfile: /tmp/pin-fin/0/fluid/T/boundaryField from line 20 to line 53.\n');
	assert.equal(result.findings[0].code, "boundary-mismatch");
	assert.equal(result.findings[0].patch, "fluid_to_solid");
	assert.equal(result.findings[0].region, "fluid");
	assert.equal(classifyOpenFoamFailure('Attempt to cast type wall to type mappedPatchBase\non patch fluid_to_solid in region fluid', "solver-startup", "cast")?.patch, "fluid_to_solid");
	console.log("ok boundaryField and named mapped interface mismatch remain input-specific");

	result = run('Time = 1\nSolving for T\n[0] Signal: Floating point exception (8)\n[0] Foam::sigFpe::sigHandler(int)\n');
	assert.equal(result.findings[0].code, "floating-point-exception");
	assert.equal(result.stage, "solver-iteration");
	assert.match(result.findings[0].summary, /cause remains unproven/);
	console.log("ok actual SIGFPE at an iteration is distinguished from startup and keeps unknown cause");

	rmSync(join(caseDir, "log.solver"));
	result = run('--> FOAM FATAL ERROR:\nnumber of processor directories = 2 is not equal to the number of processors = 4\n', "log.decomposePar");
	assert.equal(result.findings[0].code, "mpi-decomposition");
	assert.equal(result.stage, "decomposition");
	assert.equal(result.phases.find(item => item.stage === "decomposition")?.status, "failed");
	writeFileSync(join(caseDir, "log.checkMesh"), "Mesh OK.\nEnd\n");
	assert.equal(diagnoseOpenFoamCase(input).phases.find(item => item.stage === "mesh-check")?.status, "passed");
	writeFileSync(join(caseDir, "log.checkMesh"), "Region fluid\nMesh OK.\nRegion solid\nFailed 1 mesh checks.\n");
	assert.equal(diagnoseOpenFoamCase(input).phases.find(item => item.stage === "mesh-check")?.status, "failed");
	writeFileSync(join(caseDir, "log.checkMesh"), "Mesh OK.\nEnd\n");
	console.log("ok MPI allocation and processor mismatch is separate from strict mesh check status");

	result = run('--> FOAM FATAL ERROR:\nUnrecognized constructor failure, no known signature\n');
	assert.ok(result.findings.some(item => item.code === "unknown" && item.certainty === "unknown"));
	const before = fileHashes();
	for (let i = 0; i < 3; i++) diagnoseOpenFoamCase(input);
	assert.deepEqual(fileHashes(), before);
	console.log("ok unknown failures stay unknown and repeated diagnosis preserves every input/log hash");

	for (const invalid of [{ ...input, expectedCaseHash: "f".repeat(64) }, { ...input, attemptId: "different" }, { ...input, caseDir: root }, { ...input, runId: `${caseName}@999` }]) {
		result = diagnoseOpenFoamCase(invalid);
		assert.equal(result.source.bound, false); assert.equal(result.evidence.length, 0);
	}
	writeFileSync(join(caseDir, ".thermal/run-inputs.json"), JSON.stringify({ runId: `${caseName}@999` }));
	assert.equal(diagnoseOpenFoamCase(input).source.bound, false, "A newer launch seal prevents attribution of shared logs to an earlier saved run.");
	rmSync(join(caseDir, ".thermal/run-inputs.json"));
	const linkedCase = join(project, "cases", "linked"); symlinkSync(caseDir, linkedCase);
	assert.equal(diagnoseOpenFoamCase({ projectDir: project, caseDir: linkedCase }).source.bound, false);
	console.log("ok wrong source hash, attempt, run, newer launch, outside path and linked Case are refused");

	rmSync(join(caseDir, "log.solver"));
	const outside = join(root, "outside.log"); writeFileSync(outside, "FOAM FATAL ERROR: cannot find file /0/fluid/T\n");
	symlinkSync(outside, join(caseDir, "log.solver"));
	result = diagnoseOpenFoamCase(input);
	assert.ok(!result.evidence.some(item => item.file === "log.solver"));
	assert.ok(result.limitations.some(item => /linked Case evidence/.test(item)));
	rmSync(join(caseDir, "log.solver")); linkSync(outside, join(caseDir, "log.solver"));
	assert.ok(!diagnoseOpenFoamCase(input).evidence.some(item => item.file === "log.solver"));
	rmSync(join(caseDir, "log.solver"));
	console.log("ok linked and hard-linked logs are not read");

	rmSync(join(caseDir, "log.decomposePar"));
	const large = "ordinary output\n".repeat(30_000) + '--> FOAM FATAL ERROR:\ncannot find file "/case/0/fluid/T"\n';
	result = run(large);
	const tail = result.evidence.find(item => item.file === "log.solver")!;
	assert.equal(tail.bytesRead, 256 * 1024); assert.ok(tail.byteOffset > 0); assert.equal(tail.truncated, true);
	assert.equal(tail.sha256, sha(Buffer.from(large).subarray(tail.byteOffset)));
	assert.ok(result.evidence.length <= 32); assert.ok(result.findings.some(item => item.code === "missing-temperature"));
	assert.ok(result.limitations.some(item => /earlier errors may be absent/.test(item)));
	console.log("ok oversized logs are bounded, offset/hash attributed and explicitly incomplete");

	const state = new ProjectState(project, "v2512"); state.caseDir = caseDir;
	let dangerousCalls = 0, checkReads = 0;
	const engine = { async runStatus(id: string) { return { runId: id, state: "failed", logTail: [] }; }, async verify() { dangerousCalls++; throw new Error("Archival verify must not run"); }, async readVerificationChecks() { checkReads++; return [{ name: "Result", status: "fail", detail: "Run failed" }]; } } as unknown as SimulationEngine;
	const tool = diagnosticTools({ engine, state }).find(item => item.name === "diagnose_case")!;
	const gateBefore = state.gate("run_solver", { action: "start" });
	const reply = await tool.execute("diagnose-fixture", { runId } as never, undefined, undefined, undefined as never);
	assert.equal((reply.details as { selectedRun: { openfoam: { source: { bound: boolean } } } }).selectedRun.openfoam.source.bound, true);
	assert.equal(checkReads, 1); assert.equal(dangerousCalls, 0); assert.equal(state.gate("run_solver", { action: "start" }), gateBefore);
	delete engine.readVerificationChecks;
	await tool.execute("diagnose-unavailable", { runId } as never, undefined, undefined, undefined as never);
	assert.equal(dangerousCalls, 0);
	console.log("ok Pi diagnosis shares structured Case evidence, leaves approval gates intact and never invokes archival verify");
	state.caseDir = undefined;
	let currentReads = 0;
	const currentTool = diagnosticTools({ engine, state, diagnoseCurrentCase: () => { currentReads++; return diagnoseOpenFoamCase({ ...input, runId: undefined }); } }).find(item => item.name === "diagnose_case")!;
	const currentReply = await currentTool.execute("current-no-run", {} as never, undefined, undefined, undefined as never);
	assert.equal((currentReply.details as { openfoam: { source: { attemptId: string } } }).openfoam.source.attemptId, attemptId);
	await currentTool.execute("selected-run", { runId } as never, undefined, undefined, undefined as never);
	assert.equal(currentReads, 1, "Selecting a historical run must not read the current GUI attempt.");
	console.log("ok Pi no-run diagnosis can use its task-bound GUI attempt even when ProjectState has no Case");
} finally { rmSync(root, { recursive: true, force: true }); }
