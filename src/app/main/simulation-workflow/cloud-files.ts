import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface CloudFileDigest { path: string; size: number; sha256: string }
export function cloudRelative(path: unknown): path is string {
	return typeof path === "string" && path.length <= 512 && /^[A-Za-z0-9_.\-/]+$/.test(path) &&
		!path.startsWith("/") && path.split("/").every(part => part && part !== "." && part !== "..");
}
export async function cloudFile(root: string, path: string): Promise<string> {
	if (!cloudRelative(path)) throw new Error("The cloud package contains an unsafe file name.");
	const file = join(root, path), info = await lstat(file);
	if (!info.isFile() || info.nlink !== 1 || await realpath(file) !== file) throw new Error("The cloud package contains a linked or special file.");
	return file;
}
export async function cloudDigest(root: string, path: string, signal?: AbortSignal): Promise<CloudFileDigest> {
	const file = await cloudFile(root, path), hash = createHash("sha256");
	let size = 0;
	for await (const chunk of createReadStream(file, { signal })) { size += chunk.length; hash.update(chunk); }
	return { path, size, sha256: hash.digest("hex") };
}
export async function cloudTree(root: string, signal?: AbortSignal): Promise<string[]> {
	if (await realpath(root) !== root) throw new Error("The cloud package directory is linked.");
	const files: string[] = [];
	async function visit(path: string) {
		signal?.throwIfAborted();
		for (const ent of await readdir(join(root, path), { withFileTypes: true })) {
			if (ent.name === ".DS_Store") continue;
			const rel = path ? `${path}/${ent.name}` : ent.name;
			if (!cloudRelative(rel) || ent.isSymbolicLink()) throw new Error("The cloud package contains an unsafe entry.");
			if (ent.isDirectory()) await visit(rel);
			else { await cloudFile(root, rel); files.push(rel); }
		}
	}
	await visit("");
	return files.sort();
}
export async function copyCloudFile(from: string, to: string, path: string, targetPath = path): Promise<void> {
	const source = await cloudFile(from, path);
	if (!cloudRelative(targetPath)) throw new Error("Invalid cloud result destination.");
	const dest = join(to, targetPath);
	await mkdir(dirname(dest), { recursive: true });
	await copyFile(source, dest);
}
