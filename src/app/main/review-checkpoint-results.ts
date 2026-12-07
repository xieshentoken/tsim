import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { buildCheckpointSurface } from "../../engine/cloud-checkpoint-surface.ts";
import type { SurfaceBundle } from "../../engine/surfaces.ts";
import type { ReviewGridCheckpoint } from "../shared/review-grid-checkpoint.ts";
import type { ViewPayload } from "../shared/api.ts";
import type { WorkflowScope } from "../shared/simulation-workflow.ts";
import { cloudReturnLocation } from "./cloud-return-location.ts";

export interface CheckpointBasis extends WorkflowScope {
	meshSha256: string;
	specSha256: string;
	sourceSha256: string;
	cells: number;
	title: string;
	inputFingerprint?: string;
	gridArchiveSha256?: string;
}

interface SavedCheckpoint {
	version: 1;
	checkpoint: ReviewGridCheckpoint;
	inputFingerprint: string;
	archiveSha256: {grid: string; checkpoint: string};
	previewSha256: string;
	regionKinds: ViewPayload["regionKinds"];
}
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export function checkpointId(scope: WorkflowScope, archiveSha256: string, inputFingerprint: string) {
	return digest(JSON.stringify([scope.project,scope.taskId,archiveSha256,inputFingerprint]));
}
const registry = (projectDir: string) => join(projectDir, ".thermal", "cloud-returns", "results");
const validId = /^[a-f0-9]{64}$/;
const previewName = "temperature-surface.v8";
const recordName = "checkpoint.json";

async function recordAt(path: string, project: string, id: string): Promise<SavedCheckpoint> {
	const record: SavedCheckpoint = JSON.parse(await readFile(path, "utf8"));
	if (record.version !== 1 || record.checkpoint?.project !== project || record.checkpoint.id !== id ||
		!isAbsolute(record.checkpoint.path) || !validId.test(record.inputFingerprint) || !validId.test(record.previewSha256))
		throw new Error("Invalid saved checkpoint record.");
	return record;
}
export async function listCheckpoints(dir: string, project: string): Promise<ReviewGridCheckpoint[]> {
	let names: string[];
	try { names = await readdir(registry(dir)); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	const entries = await Promise.all(names.filter(n => validId.test(n.replace(/\.json$/, "")) && n.endsWith(".json")).map(
		async n => (await recordAt(join(registry(dir), n), project, n.slice(0,-5))).checkpoint));
	return entries.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || b.iteration - a.iteration);
}

export async function checkpointRecord(dir: string, project: string, id: string) {
	if (!validId.test(id)) throw new Error("Select a checkpoint in this project.");
	const saved = await recordAt(join(registry(dir), id + ".json"), project, id);
	if (await realpath(saved.checkpoint.path) !== saved.checkpoint.path) throw new Error("The saved checkpoint folder has been replaced by a link.");
	return saved;
}

export async function openCheckpoint(dir: string, scope: WorkflowScope, id: string) {
	const saved = await checkpointRecord(dir,scope.project,id);
	const file = join(saved.checkpoint.path, previewName);
	const info = await lstat(file);
	if (!info.isFile() || info.size > 80 * 1024 ** 2) throw new Error("The saved checkpoint preview is unavailable.");
	const bytes = await readFile(file);
	if (digest(bytes) !== saved.previewSha256) throw new Error("The saved temperature surface has changed. Restore it from the verified return.");
	const view: ViewPayload = {selectedViewport:true, workflowScope:scope, request:{runId:id,field:"T",display:"surface"},
		bundle:deserialize(bytes) as SurfaceBundle, reviewGridCheckpoint:saved.checkpoint, regionKinds:saved.regionKinds};
	return {view, checkpoint:saved.checkpoint};
}

async function publishIndex(dir: string, saved: SavedCheckpoint) {
	const index = registry(dir);
	await mkdir(index, {recursive:true});
	const pending = join(index, randomUUID() + ".tmp");
	try {
		await writeFile(pending, JSON.stringify(saved), {flag:"wx",mode:0o600});
		await rename(pending, join(index, saved.checkpoint.id + ".json"));
	} finally { await rm(pending, {force:true}); }
}

async function fileDigest(path: string, signal: AbortSignal) {
	const before = await lstat(path);
	if (!before.isFile()) throw new Error("Choose a regular ZIP archive.");
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path,{signal})) hash.update(chunk);
	const after = await lstat(path);
	if (before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs)
		throw new Error("The ZIP changed during verification. Retry after the download finishes.");
	return hash.digest("hex");
}

/** Reopen the identical verified inputs without re-reading the multi-region OpenFOAM fields. */
async function existingReturn(dir:string, basis:CheckpointBasis, grid:string, zip:string, signal:AbortSignal) {
	const candidates = (await listCheckpoints(dir,basis.project)).filter(c =>
		c.taskId === basis.taskId && c.meshSha256 === basis.meshSha256 && c.cells === basis.cells && c.inputFingerprint &&
		(!basis.inputFingerprint || basis.inputFingerprint === c.inputFingerprint));
	if (!candidates.length) return;
	const sha = await fileDigest(zip,signal);
	const existing = candidates.find(c => checkpointId(basis,sha,c.inputFingerprint!) === c.id);
	if (!existing) return;
	const saved = await recordAt(join(registry(dir),existing.id + ".json"),basis.project,existing.id);
	const storedGrid = join(existing.path,"thermal-review-grid.zip"), storedZip = join(existing.path,"thermal-checkpoint.zip");
	const chosenGridHash = await fileDigest(grid,signal);
	if (chosenGridHash !== saved.archiveSha256.grid || (basis.gridArchiveSha256 && chosenGridHash !== basis.gridArchiveSha256))
		throw new Error("The chosen input ZIP does not match this verified checkpoint.");
	const evidence = JSON.parse(await readFile(join(existing.path,"provenance.json"),"utf8")).provenance;
	if (evidence.specSha256 !== basis.specSha256 || evidence.sourceSha256 !== basis.sourceSha256 || evidence.meshSha256 !== basis.meshSha256)
		throw new Error("Checkpoint inputs do not match this task’s selected CAD, grid and thermal settings.");
	if ((storedGrid !== grid && await fileDigest(storedGrid,signal) !== chosenGridHash) ||
		(storedZip !== zip && await fileDigest(storedZip,signal) !== sha))
		throw new Error("The saved checkpoint archives have changed. Existing files were preserved.");
	await openCheckpoint(dir,basis,existing.id);
	return {checkpoint:existing,inputFingerprint:saved.inputFingerprint,gridArchiveSha256:chosenGridHash,added:false};
}

export async function saveCheckpoint(dir: string, basis: CheckpointBasis, grid: string, zip: string,
	signal: AbortSignal, stillCurrent: () => Promise<void>, build = buildCheckpointSurface) {
	const reused = await existingReturn(dir,basis,grid,zip,signal);
	if (reused) { await stillCurrent(); signal.throwIfAborted(); return reused; }
	const {destination, usingProjectDefault} = cloudReturnLocation(dir);
	if (usingProjectDefault) await mkdir(destination, {recursive:true});
	const root = await realpath(destination);
	const parent = join(root, "colab-checkpoints");
	await mkdir(parent, {recursive:true});
	if (await realpath(parent) !== parent) throw new Error("The checkpoint results folder must be inside the selected destination.");
	const staging = await mkdtemp(join(parent, ".import-"));
	try {
		const gridArchivePath = join(staging, "thermal-review-grid.zip");
		const checkpointArchivePath = join(staging, "thermal-checkpoint.zip");
		for (const [source, target] of [[grid, gridArchivePath], [zip, checkpointArchivePath]]) {
			signal.throwIfAborted();
			const before = await lstat(source);
			if (!before.isFile() || before.size <= 0) throw new Error("Choose a complete, regular ZIP archive.");
			await copyFile(source, target, constants.COPYFILE_FICLONE);
			const after = await lstat(source);
			if (before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino)
				throw new Error("The return archive changed during import. Retry when the download finishes.");
		}
		const result = await build({gridArchivePath, checkpointArchivePath, signal});
		const {provenance} = result;
		if (provenance.meshSha256 !== basis.meshSha256 || provenance.specSha256 !== basis.specSha256 || provenance.sourceSha256 !== basis.sourceSha256 ||
			(basis.inputFingerprint && basis.inputFingerprint !== provenance.inputFingerprint) ||
			(basis.gridArchiveSha256 && basis.gridArchiveSha256 !== provenance.archiveSha256.grid) ||
			result.regions.reduce((n,r) => n + r.cells, 0) !== basis.cells)
			throw new Error("Checkpoint inputs do not match this task’s selected CAD, grid and thermal settings.");
		const id = checkpointId(basis, provenance.archiveSha256.checkpoint, provenance.inputFingerprint);
		const finalPath = join(parent, id);
		await stillCurrent();
		signal.throwIfAborted();
		// Reuse an existing verified publication, including one on a previous destination.
		try {
			const opened = await openCheckpoint(dir, basis, id);
			return {checkpoint:opened.checkpoint, inputFingerprint:provenance.inputFingerprint, gridArchiveSha256:provenance.archiveSha256.grid, added:false};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const bytes = serialize(result.bundle);
		const checkpoint: ReviewGridCheckpoint = {project:basis.project, taskId:basis.taskId, title:basis.title,
			inputFingerprint:provenance.inputFingerprint, cells:basis.cells, meshSha256:basis.meshSha256, iteration:Number(result.bundle.time),
			createdAt:provenance.createdAt ?? new Date().toISOString(), converged:provenance.converged,
			validationStatus:provenance.validationStatus, path:finalPath, id};
		let saved: SavedCheckpoint = {version:1, checkpoint, inputFingerprint:provenance.inputFingerprint,
			archiveSha256:provenance.archiveSha256, previewSha256:digest(bytes), regionKinds:Object.fromEntries(result.regions.map(r => [r.name,r.kind]))};
		await writeFile(join(staging,previewName), bytes, {mode:0o600});
		await writeFile(join(staging,"provenance.json"), JSON.stringify({provenance,regions:result.regions,
			sampledFaces:result.sampledFaces,totalFaces:result.totalFaces,warnings:result.warnings}), {mode:0o600});
		await writeFile(join(staging,recordName), JSON.stringify(saved), {mode:0o600});
		await stillCurrent();
		signal.throwIfAborted();
		try { await rename(staging,finalPath); }
		catch (error) {
			if (!["EEXIST","ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			const previous = await recordAt(join(finalPath,recordName), basis.project,id);
			if (previous.checkpoint.path !== finalPath || previous.previewSha256 !== saved.previewSha256 ||
				digest(await readFile(join(finalPath, previewName))) !== previous.previewSha256)
				throw new Error("An existing checkpoint folder conflicts with this return.");
			saved = previous;
		}
		await publishIndex(dir,saved);
		return {checkpoint:saved.checkpoint, inputFingerprint:saved.inputFingerprint, gridArchiveSha256:saved.archiveSha256.grid, added:true};
	} finally { await rm(staging, {recursive:true, force:true}); }
}
