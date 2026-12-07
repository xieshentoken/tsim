import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCheckpointSurface } from "../src/engine/cloud-checkpoint-surface.ts";
import { checkpointFixture } from "./lib/checkpoint-fixture.ts";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const root = await mkdtemp(join(tmpdir(), "thermal-checkpoint-test-"));
try {
	const { grid, checkpoint, fields, fingerprint, cm } = checkpointFixture();
	const gridPath = join(root, "grid.zip"), checkpointPath = join(root, "checkpoint.zip");
	await writeFile(gridPath, await grid.generateAsync({ type: "nodebuffer" }));
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	const options = { gridArchivePath: gridPath, checkpointArchivePath: checkpointPath, outputDir: root };
	const result = await buildCheckpointSurface(options);
	assert.equal(result.bundle.preview, undefined);
	assert.equal(result.regions.length, 2);
	assert.equal(result.sampledFaces, 3);
	assert.equal(result.totalFaces, 3);
	assert.equal(result.bundle.time, "1");
	assert.equal(result.provenance.formalResultAdoption, false);
	assert.equal(result.provenance.inputFingerprint, fingerprint);
	assert.equal(result.provenance.meshSha256, "a".repeat(64));
	assert.equal(result.provenance.sourceSha256, "d".repeat(64));
	assert.equal(result.provenance.converged, false);
	assert.equal(result.provenance.validationStatus, "independent-checkpoint");
	assert.equal(result.provenance.createdAt, undefined);
	assert.equal(result.provenance.archiveSha256.grid, sha(await grid.generateAsync({ type: "nodebuffer" })));
	assert.equal(result.provenance.consumedFiles.checkpoint.filter(row => row.path.endsWith("/T")).length, 2);
	const wall = result.bundle.patches.find(patch => patch.region === "solid_a" && patch.patch === "wall")!;
	assert.ok(Math.abs(wall.temperatureC[0] - 76.85) < 1e-4, "Wall colours must use boundary T rather than internal cell T");
	assert.deepEqual([...wall.positionsMm], [0, 0, 0, 2, 0, 0, 1, .5, 0, 2, 2, 0, 0, 2, 0]);
	let area = 0;
	for (let i = 0; i < wall.triangles.length; i += 3) {
		const [a, b, c] = [...wall.triangles.slice(i, i + 3)].map(index => wall.positionsMm.slice(3 * index, 3 * index + 3));
		area += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
	}
	assert.equal(area, 3, "Native concave boundary indentation must survive triangulation");
	const fallback = result.bundle.patches.find(patch => patch.region === "solid_a" && patch.patch === "outer")!;
	assert.ok(Math.abs(fallback.temperatureC[0] - 36.85) < 1e-4, "zeroGradient must use its own face owner T");
	assert.ok(!result.bundle.patches.some(patch => patch.region === "air" && patch.patch === "outer"), "Exterior air box must not occlude component temperatures");
	assert.ok(Math.abs(result.bundle.rangeC[1] - 126.85) < 1e-6);
	assert.ok(result.bundle.patches.every(patch => patch.positionsMm.length === patch.temperatureC.length * 3 && [...patch.temperatureC].every(Number.isFinite)));
	assert.ok(!(await readdir(root)).some(name => name.startsWith("thermal-checkpoint-surface-")), "Successful temporary output must be cleaned");

	const cancellation = new AbortController();
	await assert.rejects(buildCheckpointSurface({ ...options, signal: cancellation.signal, onProgress: () => cancellation.abort(new Error("fixture cancellation")) }), /fixture cancellation/);
	assert.ok(!(await readdir(root)).some(name => name.startsWith("thermal-checkpoint-surface-")), "Cancellation must clean temporary outputs");
	checkpoint.file("checkpoint-manifest.json", JSON.stringify({ ...cm, converged: true, createdAt: "2026-12-02T01:02:03Z" }));
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	const declared = await buildCheckpointSurface(options);
	assert.equal(declared.provenance.converged, false, "A v1 declared flag does not establish validated convergence");
	assert.equal(declared.provenance.checkpointOrigin.declaredConverged, true);
	assert.equal(declared.provenance.createdAt, "2026-12-02T01:02:03Z");
	checkpoint.file("checkpoint-manifest.json", JSON.stringify(cm));
	const noWallValue = fields.get("1/solid_a/T")!.replace("value nonuniform", "refValue nonuniform");
	checkpoint.file("1/solid_a/T", noWallValue, { createFolders: false });
	checkpoint.file("checkpoint-manifest.json", JSON.stringify({ ...cm, files: cm.files.map(row => row.path === "1/solid_a/T" ? { ...row, bytes: Buffer.byteLength(noWallValue), sha256: sha(noWallValue) } : row) }));
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(buildCheckpointSurface(options), /No explicit wall temperature/);
	checkpoint.file("checkpoint-manifest.json", JSON.stringify(cm));

	const nonfinite = fields.get("1/solid_a/T")!.replace("350", "1e309");
	checkpoint.file("1/solid_a/T", nonfinite, { createFolders: false });
	checkpoint.file("checkpoint-manifest.json", JSON.stringify({ ...cm, files: cm.files.map(row => row.path === "1/solid_a/T" ? { ...row, bytes: Buffer.byteLength(nonfinite), sha256: sha(nonfinite) } : row) }));
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(buildCheckpointSurface(options), /Nonfinite native temperature/);
	checkpoint.file("checkpoint-manifest.json", JSON.stringify(cm));

	checkpoint.file("1/solid_a/T", fields.get("1/solid_a/T")!.replace("350", "360"), { createFolders: false });
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(buildCheckpointSurface(options), /SHA256 mismatch/);
	checkpoint.file("1/solid_a/T", fields.get("1/solid_a/T")!, { createFolders: false });
	checkpoint.file("checkpoint-manifest.json", JSON.stringify({ ...cm, inputManifestSha256: "c".repeat(64) }));
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(buildCheckpointSurface(options), /different input manifest/);
	checkpoint.file("checkpoint-manifest.json", JSON.stringify(cm));
	checkpoint.file("../unsafe", "bad", { createFolders: false });
	await writeFile(checkpointPath, await checkpoint.generateAsync({ type: "nodebuffer" }));
	await assert.rejects(buildCheckpointSurface(options), /Invalid archive member path/);
	assert.ok(!(await readdir(root)).some(name => name.startsWith("thermal-checkpoint-surface-")), "Rejected inputs must clean temporary outputs");
	console.log("PASS checkpoint native wall/owner temperatures, geometry, provenance, air visibility, cancellation, tamper and traversal checks");
} finally { await rm(root, { recursive: true, force: true }); }
