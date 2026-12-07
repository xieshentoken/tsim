/** Content-bound identities for inspection results; hashing never changes the CAD file. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";

export interface InspectedSource {
	path: string;
	size: number;
	mtimeNs: string;
	ctimeNs: string;
	device: string;
	inode: string;
	sha256: string;
}

const MAX_INSPECTION_CACHE_BYTES = 32 * 1024 * 1024;
const fields = ["path", "size", "mtimeNs", "ctimeNs", "device", "inode", "sha256"] as const;

function stopped(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Stopped while reading the CAD source identity.");
}

function sameStat(a: BigIntStats, b: BigIntStats): boolean {
	return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Stream SHA256 with cancellation, rejecting replacement or modification during the read. */
export async function inspectedSource(file: string, signal?: AbortSignal): Promise<InspectedSource> {
	stopped(signal);
	const path = resolve(file);
	const before = await lstat(path, { bigint: true });
	if (!before.isFile()) throw new Error("The CAD source must be a regular, non-linked file.");
	const canonical = await realpath(path);
	stopped(signal);
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = await handle.stat({ bigint: true });
		if (!sameStat(before, opened)) throw new Error("The CAD source changed while its identity was being opened.");
		const digest = createHash("sha256");
		const stream = handle.createReadStream({ highWaterMark: 64 * 1024, autoClose: false, signal });
		try {
			for await (const chunk of stream) { stopped(signal); digest.update(chunk); }
		} catch (error) {
			if (signal?.aborted) throw new Error("Stopped while reading the CAD source identity.", { cause: error });
			throw error;
		}
		stopped(signal);
		const after = await handle.stat({ bigint: true });
		const visible = await lstat(path, { bigint: true });
		if (!sameStat(opened, after) || !sameStat(after, visible) || await realpath(path) !== canonical) throw new Error("The CAD source changed while its identity was being read; no cached inspection was accepted.");
		if (after.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("The CAD source is too large to identify safely.");
		stopped(signal);
		return { path: canonical, size: Number(after.size), mtimeNs: after.mtimeNs.toString(), ctimeNs: after.ctimeNs.toString(), device: after.dev.toString(), inode: after.ino.toString(), sha256: digest.digest("hex") };
	} finally { await handle.close(); }
}

export function sameInspectedSource(a: InspectedSource, b: InspectedSource): boolean {
	return fields.every(field => a[field] === b[field]);
}

export function inspectedSourceIsCurrent(source: InspectedSource): boolean {
	try {
		const stat = lstatSync(source.path, { bigint: true });
		return stat.isFile() && stat.size === BigInt(source.size) &&
			stat.dev.toString() === source.device && stat.ino.toString() === source.inode &&
			stat.mtimeNs.toString() === source.mtimeNs && stat.ctimeNs.toString() === source.ctimeNs;
	} catch { return false; }
}

/** Prefix remains path-bound so the caller can prune older results for just this source. */
export function inspectionCacheKey(source: InspectedSource, version: number | string): string {
	const digest = createHash("sha256").update(JSON.stringify(fields.map(field => source[field]))).digest("hex");
	return `${source.path}\u0000${version}\u0000${digest}`;
}

/** Invalid/partial JSON is a cache miss. Links and filesystem errors remain explicit failures. */
export function readInspectionCache(file: string): Record<string, unknown> {
	let stat;
	try { stat = lstatSync(file); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
	if (!stat.isFile()) throw new Error("The inspection cache must be a regular, non-linked file.");
	if (stat.size > MAX_INSPECTION_CACHE_BYTES) return {};
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("The inspection cache changed while opening.");
		const chunks: Buffer[] = [];
		let bytes = 0;
		while (bytes <= MAX_INSPECTION_CACHE_BYTES) {
			const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_INSPECTION_CACHE_BYTES + 1 - bytes));
			const count = readSync(fd, chunk, 0, chunk.length, null);
			if (!count) break;
			bytes += count; chunks.push(chunk.subarray(0, count));
		}
		if (bytes > MAX_INSPECTION_CACHE_BYTES) return {};
		let value: unknown;
		try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
		catch { return {}; }
		return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	} finally { closeSync(fd); }
}
