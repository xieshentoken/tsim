/** Real OCP/Gmsh/STEP tests in an isolated temporary project; no solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { parseProtectedHealing, type ProtectedHealingJob } from "../src/engine/cad/protected-healing.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { parseStandaloneShellSewResult, type StandaloneShellSewJob } from "../src/engine/cad/standalone-shell-sewing.ts";

const root = resolve(import.meta.dirname,"..");
const gmshEnv = process.env.THERMAL_GMSH_ENV ?? join(root,".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(process.env.THERMAL_OCP_PYTHON_DIR,"Supply the pinned OCP 8 runtime.");
const work = realpathSync(mkdtempSync(join(tmpdir(),"thermal-protected-healing-")));
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
try {
	const source = join(work,"fixture.step");
	execFileSync("bash",["-c",'. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"',"fixture",gmshEnv,
		'import os,runpy,sys; sys.path[:0]=[os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]; runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(root,"src/engine/cad"),join(root,"scripts/dev/protected-healing-fixture.py"),source,"--with-contact"],{stdio:"pipe"});
	const digest = sha(source);
	const worker = new GeometryWorker(gmshEnv);
	const diagnostics = new LocalEngine({projectDir:work,geometry:worker,runtime:{description:"No solver in CAD acceptance",
		async run(){throw new Error("Solver runtime must not be called");},start(){throw new Error("Solver runtime must not be called");}}});
	const job: ProtectedHealingJob = { file:"fixture.step",sourceSha256:digest,method:"unify-same-domain",bodyIndex:0,
		selectedFaceIndices:[1,2,3,4,5,6,7,8,9,10],protectedFaceIndices:[],protectedEdgeIndices:[],
		boundsMm:{min:[-1,-1,-1],max:[3,2,2]},toleranceMm:1e-7 };
	const candidate = await diagnostics.createProtectedHealingCandidate(job);
	const parsed = parseProtectedHealing(candidate);
	assert.equal(candidate.bodyMapping.length,4);
	assert.equal(parsed.faceCorrespondence.length,10);
	assert.equal(parsed.verification.neighbourDistances.length,3);
	assert.ok(parsed.verification.neighbourDistances.some(row=>row.beforeMm>1e-7 && row.beforeMm<3e-7));
	assert.ok(parsed.verification.neighbourDistances.some(row=>row.beforeMm===0 && row.nativeMm===0 && row.readbackMm===0));
	assert.equal(new Set(parsed.faceCorrespondence.flatMap(r=>r.candidateFaceIndices)).size,6);
	assert.equal(sha(source),digest);
	assert.equal(sha(join(work,candidate.outputFile)),candidate.outputSha256);
	assert.ok(existsSync(join(work,candidate.metadataFile)));
	assert.equal("outputFile" in parsed,false,"sidecar metadata must not enter canonical result");
	for (const row of candidate.bodyMapping) assert.ok(Math.abs(row.beforeVolumeMm3-row.afterVolumeMm3)<1e-10);
	const changed = structuredClone(candidate);
	changed.faceCorrespondence[0]!.overlapAreasMm2[0]! *= .5;
	assert.throws(()=>parseProtectedHealing(changed),/Malformed/);
	const reversed = structuredClone(candidate);
	reversed.faceCorrespondence[0]!.orientationPreserved = false as true;
	assert.throws(()=>parseProtectedHealing(reversed),/Malformed/);
	const protectedJob = {...job,protectedEdgeIndices:Array.from({length:20},(_,i)=>i+1)};
	await assert.rejects(()=>diagnostics.createProtectedHealingCandidate(protectedJob),/No approved adjacent/);
	assert.equal(sha(source),digest);
	// Reusing an approved revision cannot silently change selected source faces.
	await assert.rejects(()=>diagnostics.createProtectedHealingCandidate({...job,file:candidate.outputFile,sourceSha256:candidate.outputSha256}),/one-based indices/);
	const shellFile = "fixture.step.shell.step", shellSha = sha(join(work,shellFile));
	const inspection = await diagnostics.inspectStandaloneShell({file:shellFile,sourceSha256:shellSha});
	assert.equal(inspection.sourceProduct.faceCount,6);
	assert.equal(inspection.sourceProduct.edgeCount,24);
	assert.equal(inspection.coincidentFreeEdgePairs.length,12);
	assert.equal("volumeMm3" in inspection.sourceProduct,false,"A source shell is not a source solid");
	const shellJob: StandaloneShellSewJob = {file:shellFile,sourceSha256:shellSha,method:"sew",bodyIndex:0,
		carrierId:inspection.sourceProduct.carrierId,selectedFaceIndices:inspection.faces.map(f=>f.faceIndex),protectedFaceIndices:[],protectedEdgeIndices:[],
		boundsMm:{min:[-1,-1,-1],max:[2,2,2]},toleranceMm:1e-7,approvedFreeEdgePairs:inspection.coincidentFreeEdgePairs};
	const sewn = await diagnostics.sewStandaloneShell(shellJob);
	assert.equal(sewn.candidate.edgeCount,12);
	assert.equal(sewn.candidate.faceCount,6);
	assert.ok(Math.abs(sewn.candidate.volumeMm3-1)<1e-12);
	assert.equal(sewn.automaticAdoption,false);
	assert.equal(sewn.requiresNewSolidAssignments,true);
	assert.ok(sewn.outputFile.includes("/sewn-shells/"));
	assert.equal("bodyMapping" in sewn,false);
	assert.equal(sha(join(work,shellFile)),shellSha);
	assert.equal(sha(join(work,sewn.outputFile)),sewn.outputSha256);
	assert.equal("outputFile" in parseStandaloneShellSewResult(sewn),false);
	await assert.rejects(()=>diagnostics.sewStandaloneShell({...shellJob,carrierId:"0".repeat(64)}),/carrier identity changed/);
	await assert.rejects(()=>diagnostics.sewStandaloneShell({...shellJob,approvedFreeEdgePairs:shellJob.approvedFreeEdgePairs!.slice(1)}),/unapproved free-edge/);
	await assert.rejects(()=>diagnostics.inspectStandaloneShell({file:"fixture.step",sourceSha256:digest}),/exactly one named/);
	console.log("PASS protected native sewing 24→12 edges, scoped unification 10→9 and full unification 10→6 faces; standalone shell intake and STEP sewing, independent exact readbacks, immutable publication, source preservation and rejection gates.");
} finally {
	rmSync(work,{recursive:true,force:true});
}
