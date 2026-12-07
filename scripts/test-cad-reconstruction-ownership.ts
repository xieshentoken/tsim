/** Reconstruct two actual STEP occurrences, cut authorized material, then verify the final stock exchange. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ProjectGeometryDiagnostics } from "../src/engine/cad/project-diagnostics.ts";
import { parseProtectionManifest } from "../src/engine/cad/reconstruction.ts";
import { GeometryWorker } from "../src/engine/cad/worker.ts";

const root = resolve(import.meta.dirname, "..");
const env = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(process.env.THERMAL_OCP_PYTHON_DIR, "Use the application OCP 8 installation.");
const work = mkdtempSync(join(tmpdir(), "thermal-ownership-reconstruction-"));
const file = "ownership.step";
const natural = process.argv.includes("--natural");
const hash = (relative: string) => createHash("sha256").update(readFileSync(join(work, relative))).digest("hex");

try {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", env,
		'import os,runpy,sys; sys.path.extend([os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]); runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(root, "src/engine/cad"), join(root, "scripts/dev/reconstruction-step-fixture.py"), join(work, file), "--ownership-window"]);
	const sourceSha256 = hash(file);
	const diagnostics = new ProjectGeometryDiagnostics({
		projectDir: work, workDir: join(work, ".thermal", "geometry"), worker: new GeometryWorker(env),
	});
	const probe = await diagnostics.probe({ file });
	assert.equal(probe.bodies.length, 3);
	const retain = probe.bodies.find(body => body.cadName === "Off-support edge")!.index;
	const trim = probe.bodies.find(body => body.cadName === "Off-support trim owner")!.index;
	const bodyIndices = [retain, trim];
	const diagnosis = await diagnostics.diagnoseCadValidity({ file, sourceSha256, bodyIndices });
	assert.ok(diagnosis.bodies.every(body => body.standard && !body.exact && body.policy.status === "requires_reconstruction"));
	const sample = { pointMm: [.99995, .5, .5] as [number, number, number], halfLengthMm: .01 };
	const contour = natural ? JSON.parse(execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "proof", env,
		'import os,runpy,sys; sys.path.extend([os.environ["THERMAL_OCP_PYTHON_DIR"],sys.argv.pop(1)]); runpy.run_path(sys.argv.pop(1),run_name="__main__")',
		join(root, "src/engine/cad"), join(root, "scripts/dev/reconstruction-natural-fixture-profile.py"),
		join(work, file), ...bodyIndices.map(String)], { encoding: "utf8" })) : undefined;
	const protection = parseProtectionManifest({ schemaVersion: 1, sourceSha256, bodyIndices, protection: {
		...(natural ? { naturalInterfaces: [contour] } : {
			overlapWindows: [{ bodyIndices, axis: "x", rays: [sample],
				boundsMm: { min: [.95, -.01, -.01], max: [1.05, 1.01, 1.01] },
				minPenetrationMm: .0001, maxPenetrationMm: .0001 }],
		}),
		occupancy: [{ bodyIndices, pointMm: sample.pointMm, states: ["inside", "inside"],
			candidateStates: ["inside", "outside"] }],
	} }, sourceSha256, bodyIndices);
	const phases: string[] = [];
	const candidate = await diagnostics.repairReconstruction({ file, sourceSha256, bodyIndices,
		cadValidityEvidenceId: diagnosis.evidenceId, geometryProbeEvidenceId: probe.evidenceId,
		evidenceHashes: { validity: hash(diagnosis.evidenceFile), probe: hash(probe.evidenceFile) },
		protection,
	}, { onProgress: event => phases.push(event.phase) });
	const cut = phases.indexOf(natural ? "reconstruction-natural-interface" : "reconstruction-local-overlap");
	const stock = phases.indexOf("reconstruction-postcut-stock");
	const written = phases.indexOf("reconstruction-step-write");
	assert.ok(cut >= 0 && stock > cut && written > stock && phases.indexOf("reconstruction-step-readback") > written);
	assert.ok(candidate.verification.selected.every(row => row.nativeExact && row.stepReadbackExact));
	assert.equal(candidate.verification.protectedOccurrenceCount, 1);
	assert.equal(candidate.verification.occupancy.pointChecks, 1);
	const receipt = natural ? candidate.verification.naturalInterfaces?.[0] : candidate.verification.overlapWindows[0];
	assert.equal(receipt?.afterFaceCount, 1);
	assert.ok(Math.abs(receipt!.removedVolumeMm3 - .0001) < 1e-10);
	if (natural) assert.equal(candidate.verification.naturalInterfaces?.[0]?.charts[0]?.source.overlap?.count, 1);
	assert.equal(hash(file), sourceSha256);
	assert.equal(hash(candidate.outputFile), candidate.outputSha256);
	console.log(`PASS ${natural ? "source-bound natural contour" : "local overlap"} after two exact native reconstructions and before independent STEP readback. Third occurrence preserved.`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
