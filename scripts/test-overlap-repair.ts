/** Run the local repair and reinspection with real OCC in an isolated project. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import type { OverlapRepairJob } from "../src/engine/cad/overlap-repair.ts";

const root = resolve(import.meta.dirname, "..");
const envScript = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
const project = mkdtempSync(join(tmpdir(), "thermal-overlap-repair-"));
const workDir = join(project, ".thermal", "geometry");
const repairs = join(workDir, "geometry-repairs");
const original = join(project, "source.step");
const worker = new GeometryWorker(envScript);
const diagnostics = new ProjectGeometryDiagnostics({ projectDir: project, workDir, worker });
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-5, `Expected ${a} ≈ ${b}`);

function fixture(file: string, overlap = false) {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "${GMSH_PYTHON:-python3}" -I -B "$@"', "fixture",
		envScript, join(root, "scripts/dev/geometry-evidence-fixtures.py"), file, ...(overlap ? ["overlap"] : [])], { stdio: "pipe" });
}

try {
	fixture(original, true);
	// Preserve a realistic, named source-to-output remapping case. Gmsh's
	// native STEP writer can normalize product names on the candidate.
	const named = readFileSync(original, "utf8")
		.replace(/'Open CASCADE STEP translator [0-9.]+ 1\.1'/g, "'Retain Al'")
		.replace(/'Open CASCADE STEP translator [0-9.]+ 1\.2'/g, "'Trim PC'");
	writeFileSync(original, named);
	const source = await diagnostics.probe({ file: "source.step" });
	const job: OverlapRepairJob = {
		file: "source.step", sourceSha256: source.source.sha256, retainBodyIndex: 0, trimBodyIndex: 1,
		boundsMm: { min: [7, 4, -1], max: [11, 11, 11] },
	};
	const phases: string[] = [];
	const result = await diagnostics.repairOverlap(job, { onProgress: progress => phases.push(progress.phase) });
	assert.equal(sha(original), job.sourceSha256);
	assert.equal(sha(join(project, result.outputFile)), result.outputSha256);
	near(result.removedVolumeMm3, 100);
	near(result.contactAreaMm2, 70);
	assert.equal(result.residualOverlapMm3, 0);
	const [keep, trim] = result.bodyMapping;
	assert.equal(keep.sourceName, "Retain Al");
	assert.equal(trim.sourceName, "Trim PC");
	near(keep.afterVolumeMm3, 1000);
	near(trim.afterVolumeMm3, 900);
	const report = await worker.inspect(join(project, result.outputFile), workDir);
	assert.equal(report.overlapCheck?.complete, true);
	assert.deepEqual(report.overlaps, []);
	assert.deepEqual(report.geometryIssues, []);
	assert.equal(report.bodies[keep.candidateIndex].cadName, keep.candidateName);
	assert.equal(report.bodies[trim.candidateIndex].cadName, trim.candidateName);
	const metadata = JSON.parse(readFileSync(join(project, result.metadataFile), "utf8"));
	assert.equal(metadata.specApplied, false);
	assert.equal(metadata.sourceFile, "source.step");
	assert.deepEqual(metadata.operation, result.operation);
	assert.deepEqual(phases, ["starting-command", "repair-check-source", "repair-cut", "repair-write-step", "repair-reimport", "repair-verified"]);
	const published = readdirSync(repairs);
	assert.equal(published.length, 1);
	await assert.rejects(diagnostics.repairOverlap({ ...job, boundsMm: { ...job.boundsMm, min: [9, 4, -1] } }), /outside the supplied repair bounds/);
	await assert.rejects(diagnostics.repairOverlap({ ...job, sourceSha256: "0".repeat(64) }), /changed since/);
	const unsupported = join(project, "unsupported.step");
	fixture(unsupported);
	await assert.rejects(diagnostics.repairOverlap({ ...job, file: "unsupported.step", sourceSha256: sha(unsupported) }), /advanced CAD workflow|two STEP solids/);
	const controller = new AbortController();
	await assert.rejects(diagnostics.repairOverlap(job, { signal: controller.signal, onProgress: event => {
		if (event.phase === "repair-cut") controller.abort();
	} }), /stopped|abort/i);
	assert.deepEqual(readdirSync(repairs), published);
	const reversed = await diagnostics.repairOverlap({ ...job, retainBodyIndex: 1, trimBodyIndex: 0 });
	assert.equal(reversed.bodyMapping[0].sourceName, "Trim PC");
	assert.equal(reversed.bodyMapping[1].sourceName, "Retain Al");
	near(reversed.bodyMapping[0].afterVolumeMm3, 1000);
	near(reversed.bodyMapping[1].afterVolumeMm3, 900);
	assert.notEqual(reversed.outputFile, result.outputFile);
	assert.equal(sha(original), job.sourceSha256);
	console.log("ok  real scoped overlap repair, named body lineage, contact and signed volumes, safe re-import and rejection");
} finally {
	rmSync(project, { recursive: true, force: true });
}
