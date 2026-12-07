import type { CloudJobMode } from "../../../engine/cloud-handoff/resident-contract.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cloudFile, cloudRelative, cloudTree } from "../simulation-workflow/cloud-files.ts";
import { CLOUD_MESH_INPUT_FILES, MESH_INPUT_FORMAT } from "../../../engine/cloud-handoff/mesh-contract.ts";
import { stable } from "../../../engine/export/snapshot.ts";

export const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_BYTES = 20 * 1024 ** 3;
const MAX_FILES = 10_000;
const MAX_MANIFEST_BYTES = 8 * 1024 ** 2;
const SHA = /^[a-f0-9]{64}$/;

interface Part {
	bytes: number;
	sha256: string;
}
type Entry = Part & { path: string };
export interface TransferLayout { files: Entry[]; chunks: Part[] }

export function partName(index: number): string {
	return String(index).padStart(8, "0") + ".bin";
}

export function digestBuffer(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

function checkedPart(raw: unknown, limit: number): Part {
	const part = raw as Partial<Part> | undefined;
	if (!part || !Number.isSafeInteger(part.bytes) || part.bytes! < 0 || part.bytes! > limit || (typeof part.sha256 !== "string" || !SHA.test(part.sha256))) {
		throw new Error("Invalid cloud transfer digest.");
	}
	return { bytes: part.bytes!, sha256: part.sha256! };
}

export function checkedLayout(raw: unknown): TransferLayout {
	const value = raw as Partial<TransferLayout> | undefined;
	if (!value || !Array.isArray(value.files) || !Array.isArray(value.chunks) || !value.files.length ||
		value.files.length > MAX_FILES || value.chunks.length > MAX_BYTES / CHUNK_BYTES) {
		throw new Error("Invalid cloud transfer layout.");
	}
	const files = value.files.map((entry, index) => {
		if (!cloudRelative(entry?.path) || (index > 0 && value.files![index - 1].path >= entry.path)) {
			throw new Error("Unsafe or duplicate cloud transfer path.");
		}
		return { path: entry.path, ...checkedPart(entry, MAX_BYTES) };
	});
	const chunks = value.chunks.map((part, index) => {
		const chunk = checkedPart(part, CHUNK_BYTES);
		if (!chunk.bytes || (index < value.chunks!.length - 1 && chunk.bytes !== CHUNK_BYTES)) {
			throw new Error("Invalid cloud transfer chunk size.");
		}
		return chunk;
	});
	const bytes = totalBytes(files);
	if (!bytes || bytes > MAX_BYTES || totalBytes(chunks) !== bytes) throw new Error("Invalid cloud transfer length.");
	return { files, chunks };
}

export function totalBytes(parts: Part[]): number {
	return parts.reduce((total, part) => total + part.bytes, 0);
}

export async function inputFiles(root: string, exportId: string, inputFingerprint: string, mode?: CloudJobMode): Promise<Entry[]> {
	const name = "input-manifest.json";
	const manifestPath = await cloudFile(root, name);
	if ((await lstat(manifestPath)).size > MAX_MANIFEST_BYTES) throw new Error("Cloud input manifest exceeds the transfer limit.");
	const raw = await readFile(manifestPath);
	const manifest = JSON.parse(raw.toString("utf8"));
	const mesh = mode === "mesh" || mode === "resident-mesh";
	const resident = mode === "resident-solve";
	const policy = mesh ? { meshPolicy: manifest?.meshPolicy } : {
		stopPolicy: manifest?.stopPolicy, ...(resident && { residentSource: manifest?.residentSource }),
	};
	if ((mode === "resident-mesh") !== !!manifest?.meshPolicy?.resident || resident !== !!manifest?.residentSource)
		throw new Error("The cloud input package does not match the approved mesh retention mode.");
	if (manifest?.format !== (mesh ? MESH_INPUT_FORMAT : "thermal-cloud-input-v1") || manifest.handoffId !== exportId || manifest.inputFingerprint !== inputFingerprint ||
		!Array.isArray(manifest.files) || manifest.files.length > MAX_FILES - 1 ||
		digestBuffer(Buffer.from(stable({ identity: manifest.identity, files: manifest.files, ...policy }))) !== inputFingerprint) {
		throw new Error("The frozen cloud package does not match this job.");
	}
	const files: Entry[] = [{ path: name, bytes: raw.length, sha256: digestBuffer(raw) }];
	for (const entry of manifest.files) {
		if (!cloudRelative(entry?.path) || (resident && entry.path.split("/").includes("polyMesh")) || (mesh ? !CLOUD_MESH_INPUT_FILES.includes(entry.path)
			: !entry.path.startsWith("case/") && !["run-remote.py", "README.md"].includes(entry.path))) {
			throw new Error("Unapproved cloud input file.");
		}
		files.push({ path: entry.path, ...checkedPart(entry, MAX_BYTES) });
	}
	files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	if ((mesh && files.length !== CLOUD_MESH_INPUT_FILES.length + 1) || JSON.stringify(files.map(entry => entry.path)) !== JSON.stringify(await cloudTree(root)) || totalBytes(files) > MAX_BYTES) {
		throw new Error("The cloud input package has unexpected files or exceeds 20 GiB.");
	}
	return files;
}

/** Stream ordered files into fixed-size blocks with one block in memory. Verify each source file. */
export async function* sourceChunks(root: string, files: Entry[], signal: AbortSignal): AsyncGenerator<Buffer> {
	let block = Buffer.allocUnsafe(CHUNK_BYTES), used = 0;
	for (const file of files) {
		const input = await cloudFile(root, file.path), hash = createHash("sha256");
		let bytes = 0;
		const handle = await open(input, constants.O_RDONLY | constants.O_NOFOLLOW);
		for await (const data of handle.createReadStream({ signal })) {
			const chunk = data as Buffer;
			bytes += chunk.length;
			if (bytes > file.bytes) throw new Error("A frozen cloud input grew during transfer.");
			hash.update(chunk);
			for (let offset = 0; offset < chunk.length;) {
				const length = Math.min(CHUNK_BYTES - used, chunk.length - offset);
				chunk.copy(block, used, offset, offset + length);
				offset += length;
				used += length;
				if (used === CHUNK_BYTES) {
					yield block;
					block = Buffer.allocUnsafe(CHUNK_BYTES);
					used = 0;
				}
			}
		}
		if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) throw new Error("A frozen cloud input changed during transfer.");
	}
	if (used) yield block.subarray(0, used);
}

export async function cachedChunk(directory: string, name: string, digest: Part): Promise<Buffer | undefined> {
	try {
		const file = await cloudFile(directory, name);
		if ((await lstat(file)).size !== digest.bytes) return undefined;
		const data = await readFile(file);
		return digestBuffer(data) === digest.sha256 ? data : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function safeDirectory(path: string): Promise<void> {
	const info = await lstat(path);
	if (!info.isDirectory() || await realpath(path) !== path) throw new Error("The cloud transfer directory is unsafe.");
}

export async function existingReturn(path: string, layout: TransferLayout, signal: AbortSignal): Promise<boolean> {
	try { await safeDirectory(path); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (JSON.stringify(await cloudTree(path)) !== JSON.stringify(layout.files.map(file => file.path))) {
		throw new Error("The downloaded return directory has unexpected files.");
	}
	const chunks = sourceChunks(path, layout.files, signal);
	let index = 0;
	for await (const chunk of chunks) {
		if (digestBuffer(chunk) !== layout.chunks[index++]?.sha256) throw new Error("The local result no longer matches the cloud transfer.");
	}
	if (index !== layout.chunks.length) throw new Error("The local return is incomplete.");
	return true;
}

/** Assemble and verify without extracting untrusted archive paths, then publish in one rename. */
export async function publishReturn(path: string, cache: string, layout: TransferLayout, signal: AbortSignal): Promise<void> {
	const stage = path + ".assembling-" + randomUUID();
	await mkdir(stage, { mode: 0o700 });
	try {
		let block: Buffer | undefined, offset = 0, index = 0;
		for (const entry of layout.files) {
			signal.throwIfAborted();
			const filename = join(stage, entry.path), hash = createHash("sha256");
			await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
			const file = await open(filename, "wx", 0o600);
			try {
				for (let remaining = entry.bytes; remaining > 0;) {
					if (!block || offset === block.length) {
						signal.throwIfAborted();
						const descriptor = layout.chunks[index];
						block = await cachedChunk(cache, partName(index++), descriptor);
						if (!block) throw new Error("A verified return chunk is missing.");
						offset = 0;
					}
					const length = Math.min(remaining, block.length - offset);
					const bytes = block.subarray(offset, offset + length);
					await file.writeFile(bytes);
					hash.update(bytes);
					offset += length;
					remaining -= length;
				}
			} finally { await file.close(); }
			if (hash.digest("hex") !== entry.sha256) throw new Error("Cloud return file hash mismatch.");
		}
		signal.throwIfAborted();
		await rename(stage, path);
	} finally { await rm(stage, { recursive: true, force: true }); }
}
