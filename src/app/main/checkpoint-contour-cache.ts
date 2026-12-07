import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { buildContinuousCheckpointSurface } from "../../engine/checkpoint-continuous-surface.ts";
import type { SurfaceBundle } from "../../engine/surfaces.ts";
import { checkpointRecord } from "./review-checkpoint-results.ts";

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const cacheName = "continuous-temperature-v1.bin";
const maxCacheBytes = 256 * 1024 ** 2;
type Record = Awaited<ReturnType<typeof checkpointRecord>>;

async function inputSignature(record: Record, paths: string[]) {
	const files = await Promise.all(paths.map(async path => {
		const st = await lstat(path,{bigint:true});
		if (!st.isFile() || st.nlink !== 1n) throw new Error("The original checkpoint archives must be local regular files.");
		return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].map(String);
	}));
	return hash(JSON.stringify([record.checkpoint.id,record.inputFingerprint,record.archiveSha256.grid,record.archiveSha256.checkpoint,files]));
}

/** A small header and serialized typed arrays are published together by a single rename. */
async function cached(file:string, signature:string, signal:AbortSignal): Promise<SurfaceBundle | undefined> {
	const handle = await open(file,constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!handle) return;
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.size < 129 || st.size > maxCacheBytes) return;
		const data = await handle.readFile({signal});
		if (data.toString("ascii",0,64) !== signature) return;
		const bytes = data.subarray(128);
		if (data.toString("ascii",64,128) !== hash(bytes)) return;
		try { return deserialize(bytes) as SurfaceBundle; }
		catch { return; } // A different Electron serialization version can rebuild the surface.
	} finally { await handle.close(); }
}

async function save(file:string, signature:string, bundle:SurfaceBundle, signal:AbortSignal) {
	const bytes = serialize(bundle);
	if (bytes.length + 128 > maxCacheBytes) return;
	const stage = file + "." + randomUUID() + ".tmp";
	try {
		const h = await open(stage,"wx",0o600);
		try {
			await h.writeFile(signature + hash(bytes),{signal});
			await h.writeFile(bytes,{signal});
		} finally { await h.close(); }
		signal.throwIfAborted();
		await rename(stage,file);
	} finally { await rm(stage,{force:true}); }
}

export class CheckpointContourCache {
	private build: typeof buildContinuousCheckpointSurface;
	private active?: {key:string; stop:AbortController; work:Promise<SurfaceBundle>};
	constructor(build = buildContinuousCheckpointSurface) { this.build = build; }

	open(dir:string, project:string, id:string) {
		const key = JSON.stringify([dir,project,id]);
		if (this.active?.key === key && !this.active.stop.signal.aborted) return this.active.work;
		const previous = this.cancel();
		const stop = new AbortController();
		const work = (async () => {
			await previous;
			stop.signal.throwIfAborted();
			const record = await checkpointRecord(dir,project,id);
			const path = record.checkpoint.path;
			const gridArchivePath = join(path,"thermal-review-grid.zip");
			const checkpointArchivePath = join(path,"thermal-checkpoint.zip");
			const inputs = [gridArchivePath,checkpointArchivePath];
			const signature = await inputSignature(record,inputs);
			const file = join(path,cacheName);
			const existing = await cached(file,signature,stop.signal);
			if (existing) return existing;
			const result = await this.build({gridArchivePath,checkpointArchivePath,signal:stop.signal});
			const {bundle,archiveSha256,inputFingerprint} = result;
			if (inputFingerprint !== record.inputFingerprint || archiveSha256.grid !== record.archiveSha256.grid ||
				archiveSha256.checkpoint !== record.archiveSha256.checkpoint || Number(bundle.time) !== record.checkpoint.iteration ||
				bundle.patches.some(p => record.regionKinds[p.region] !== p.regionKind) || await inputSignature(record,inputs) !== signature)
				throw new Error("Continuous contours do not match the saved checkpoint and its native archives.");
			stop.signal.throwIfAborted();
			try { await save(file,signature,bundle,stop.signal); }
			catch (error) {
				if (!["EACCES","EROFS","ENOSPC","EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
				bundle.previewWarnings = [...(bundle.previewWarnings ?? []),"The local result folder could not save the display cache. Reopening may require preparing these contours again."];
			}
			return bundle;
		})().finally(() => { if (this.active?.stop === stop) this.active = undefined; });
		this.active = {key,stop,work};
		return work;
	}
	cancel() {
		this.active?.stop.abort();
		return this.active?.work.then(() => {}, () => {});
	}
	async close() { await this.cancel(); }
}
