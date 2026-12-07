import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partialReconstructionFailure } from "../src/app/main/simulation-workflow/cad-reconstruction-review.ts";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import { parseProtectionManifest } from "../src/engine/cad/reconstruction.ts";
import { GeometryWorker, GeometryWorkerError } from "../src/engine/cad/worker.ts";

const [originalTwoOccurrenceSource, fullProtection, output] = process.argv.slice(2);
const runtime = process.env.THERMAL_GMSH_ENV;
assert.ok(originalTwoOccurrenceSource && fullProtection && runtime && process.env.THERMAL_OCP_PYTHON_DIR);
const root = mkdtempSync(join(tmpdir(), "cad-exterior-worker-"));
const input = "original.step";
const bytesHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const diagnostics = new ProjectGeometryDiagnostics({ projectDir: root, workDir: join(root, "cad-evidence"), worker: new GeometryWorker(runtime) });
try {
	const source = join(root, input);
	copyFileSync(originalTwoOccurrenceSource, source);
	const sourceSha256 = bytesHash(source);
	const fixture = JSON.parse(readFileSync(fullProtection, "utf8"));
	const originalScopes = fixture.protection.exteriorGuideTrims.rows;
	const probe = await diagnostics.probe({ file: input });
	assert.equal(probe.totals.bodies, 2);
	const bodyIndices = probe.bodies.map(row => row.index);
	const diagnosis = await diagnostics.diagnoseCadValidity({ file: input, sourceSha256, bodyIndices });
	const bound = originalScopes.map((row: { sourceName: string }) => {
		const body = diagnosis.bodies.find(body => body.name === row.sourceName);
		assert.ok(body);
		return { ...row, bodyIndex: body.bodyIndex, instancePath: body.instancePath };
	});
	const protection = parseProtectionManifest({ schemaVersion: 1, sourceSha256, bodyIndices,
		protection: { exteriorGuideTrims: { schemaVersion: 1, sourceSha256, rows: bound } },
	}, sourceSha256, bodyIndices);
	const job = {
		file: input, sourceSha256, bodyIndices, geometryProbeEvidenceId: probe.evidenceId,
		cadValidityEvidenceId: diagnosis.evidenceId, protection,
		evidenceHashes: { probe: bytesHash(join(root, probe.evidenceFile)), validity: bytesHash(join(root, diagnosis.evidenceFile)) },
	};
	let failure: GeometryWorkerError | undefined;
	try { await diagnostics.repairReconstruction(job); }
	catch (error) { if (!(error instanceof GeometryWorkerError)) throw error; failure = error; }
	assert.ok(failure, "The local four trims cannot publish when the other measured whole-body findings remain.");
	const assembly = failure.details.reconstruction as {
		candidatePublished: boolean; stage: string;
		exteriorGuideTrims: { rawRevision: { rows: unknown[] }; rawReadback: { productCount: number };
			nativeAttempts: unknown[]; readbackAttempts: Array<{ proof?: { rows: Array<{ readbackTrimPassed: boolean }> } }> };
	};
	assert.equal(assembly.candidatePublished, false);
	assert.equal(assembly.stage, "exterior-trim-default-step", failure.message);
	assert.equal(assembly.exteriorGuideTrims.nativeAttempts.length, 2);
	assert.equal(assembly.exteriorGuideTrims.rawRevision.rows.length, 4);
	assert.equal(assembly.exteriorGuideTrims.rawReadback.productCount, 2);
	const fresh = assembly.exteriorGuideTrims.readbackAttempts.flatMap(row => row.proof?.rows ?? []);
	assert.equal(fresh.length, 4);
	assert.ok(fresh.every(row => row.readbackTrimPassed));
	const summary = partialReconstructionFailure(failure.details, protection.exteriorGuideTrims);
	assert.equal(summary?.candidatePublished, false);
	assert.equal(summary?.bodyChecks?.flatMap(row => row.approvedExteriorTrims ?? []).length, 4);
	assert.equal(bytesHash(source), sourceSha256);
	assert.deepEqual(readdirSync(root, { recursive: true }).map(String).filter(path => /\.step$/i.test(path)), [input]);
	if (output) writeFileSync(output, JSON.stringify({ twoOccurrenceFixture: originalTwoOccurrenceSource, sourceSha256,
		failure: assembly, summary }, null, 2) + "\n", { flag: "wx" });
	console.log("PASS the registered repair worker changed four source UV records and verified all four affected trims on default STEP.");
	console.log("PASS whole-solid findings block publication and the approved local readback appears in task diagnostics.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
