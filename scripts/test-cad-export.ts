import assert from "node:assert/strict";
import { basename, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homeLayout } from "../src/platform/home.ts";
import { cadExportRequest, saveCadExport } from "../src/app/main/cad-export.ts";
import type { CadExportSource } from "../src/app/main/simulation-workflow/cad-export-source.ts";
import { materialMeshFileHash } from "../src/engine/cad/material-mesh-acceptance.ts";

const folder = await realpath(await mkdtemp(join(tmpdir(), "thermal-cad-export-test-")));
const home = homeLayout(process.env.THERMAL_CAD_EXPORT_HOME ?? folder);
const worker = resolve("src/engine/cad/worker.py");
const signal = new AbortController().signal;
const editing = () => Promise.resolve(true);
const choose = (path?: string) => async () => path && join(folder, path);
const save = (source: CadExportSource, name?: string) =>
	saveCadExport(home, worker, async () => source, { choose: choose(name), confirmEditingCopy: editing }, signal);

try {
	const file = join(folder, "source.step");
	const contents = "ISO-10303-21; test source bytes END-ISO-10303-21;";
	await writeFile(file, contents);
	const sha256 = createHash("sha256").update(contents).digest("hex");
	const source: CadExportSource = { projectDir: folder, file, sha256, name: basename(file), format: "step" };
	assert.equal(cadExportRequest.safeParse({ kind: "analysis", modelId: "current", revision: 2, format: "step", path: file }).success, false);
	assert.equal(await save(source), undefined, "Cancelling the picker must not create an artifact.");
	assert.deepEqual(await readdir(folder), ["source.step"]);

	assert.deepEqual(await save(source, "copy"), { file: join(folder, "copy.step"), quality: "original", bodies: undefined });
	assert.equal(await readFile(join(folder, "copy.step"), "utf8"), contents);
	await assert.rejects(save(source, "source.step"), /already uses that name/);
	assert.equal(await readFile(file, "utf8"), contents);
	await assert.rejects(save({ ...source, sha256: "0".repeat(64) }, "unverified.step"), /changed/);

	let lookups = 0;
	await assert.rejects(saveCadExport(home, worker, async () => ++lookups === 1 ? source : { ...source, name: "changed" },
		{ choose: choose("stale.step"), confirmEditingCopy: editing }, signal), /selected CAD changed/);
	lookups = 0;
	await assert.rejects(saveCadExport(home, worker, async () => ++lookups < 3 ? source : { ...source, name: "changed" },
		{ choose: choose("late-stale.step"), confirmEditingCopy: editing }, signal), /selected CAD changed/);
	const cancelled = new AbortController();
	await assert.rejects(saveCadExport(home, worker, async () => source, {
		choose: async () => { cancelled.abort(); return join(folder, "cancelled.step"); }, confirmEditingCopy: editing,
	}, cancelled.signal), { name: "AbortError" });
	assert.deepEqual((await readdir(folder)).sort(), ["copy.step", "source.step"]);
	console.log("PASS CAD export source bytes, picker cancellation, stale selection, abort, tamper and no overwrite.");

	const fixtureRoot = process.env.THERMAL_CAD_EXPORT_HOME;
	if (fixtureRoot) {
		const record = JSON.parse(await readFile("qa/measured-29-body/occt-reconstruction-20261203/j6-official-desktop-20261204.json", "utf8"));
		const nativeReceipt = record.j6CompletePair.receipt;
		const ownership = JSON.parse(await readFile(record.j6FiniteAdopted.receipt.path, "utf8"));
		const projectDir = join(fixtureRoot, "projects", record.officialApp.project);
		const sha256: string = record.officialApp.sourceSha256;
		const file = join(projectDir, "cad", "analysis", record.officialApp.task, `${sha256}.step`);
		const pair = { receiptFile: relative(projectDir, nativeReceipt.path), receiptSha256: nativeReceipt.sha256 };
		const positiveGapPointsMm = ownership.geometryChecks.positiveGapWitnesses.map((row: { pointMm: number[] }) => row.pointMm);
		const real: CadExportSource = { projectDir, file, sha256, name: "example", format: "step", pair,
			diagnostic: true, positiveGapPointsMm };
		const tasks = join(projectDir, ".thermal", "tasks.json");
		const draftBefore = await materialMeshFileHash(tasks);
		const brep = await save({ ...real, format: "brep" }, "J6.brep");
		assert.equal(brep?.bodies, 2);
		const receipt = JSON.parse(await readFile(nativeReceipt.path, "utf8"));
		assert.equal(await materialMeshFileHash(brep!.file), receipt.candidate.brep.sha256);
		let warnings = 0;
		const step = await saveCadExport(home, worker, async () => real, {
			choose: choose("Assembly.step"),
			confirmEditingCopy: async () => { warnings++; return true; },
		}, signal);
		assert.equal(step?.bodies, 29);
		assert.equal(step?.quality, "for-editing");
		assert.equal(warnings, 1);
		assert.equal(await materialMeshFileHash(file), sha256);
		assert.equal(await materialMeshFileHash(tasks), draftBefore);
		console.log("PASS official J6: two native BREP solids, 29 STEP occurrences, three checked positive gaps, editing confirmation and source preservation.");
	}
} finally {
	await rm(folder, { recursive: true, force: true });
}
