import { createHash } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExportFile } from "./files.ts";

export interface ExportDigest { path: string; bytes: number; sha256: string; executable: boolean }
export function inside(root: string, file: string): boolean {
	const rel = relative(resolve(root), resolve(file));
	return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}
export function checkedSource(file: string, roots: string[]): string {
	const path = resolve(file);
	const root = roots.map(r => realpathSync(r)).filter(r => inside(r, path)).sort((a,b) => b.length-a.length)[0];
	if (!root) throw new Error("Export source is outside its allowed project/resources directory.");
	let cursor = root;
	for (const part of relative(root, path).split(sep).filter(Boolean)) {
		cursor = resolve(cursor, part);
		if (lstatSync(cursor).isSymbolicLink()) throw new Error("Linked export files are not supported: " + relative(root, path));
	}
	if (!lstatSync(path).isFile() || !inside(root, realpathSync(path))) throw new Error("Export input is not a regular project/resource file.");
	return path;
}
export function packagePath(path: string): void {
	if (!path || path.startsWith("/") || /[\\\0\r\n]/.test(path) || path.split("/").some(p => !p || p === "." || p === "..")) throw new Error("Invalid export package path: " + path);
}
export function stable(value: unknown): string {
	if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
	if (value && typeof value === "object") return "{" + Object.entries(value).filter(([,v]) => v !== undefined).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => JSON.stringify(k)+":"+stable(v)).join(",") + "}";
	return JSON.stringify(value) ?? "null";
}
export const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export async function digestFiles(files: ExportFile[], roots: string[], signal?: AbortSignal): Promise<ExportDigest[]> {
	const seen = new Set<string>(), result: ExportDigest[] = [];
	if (files.length > 100_000) throw new Error("Export has too many files.");
	for (const file of [...files].sort((a,b) => a.path.localeCompare(b.path))) {
		signal?.throwIfAborted(); packagePath(file.path);
		if (seen.has(file.path) || (file.source === undefined) === (file.content === undefined)) throw new Error("Duplicate or invalid export file: " + file.path);
		seen.add(file.path);
		let bytes = 0, hash = createHash("sha256");
		if (file.source) {
			const path = checkedSource(file.source, roots);
			for await (const chunk of createReadStream(path, { signal })) { hash.update(chunk); bytes += chunk.length; }
		} else { const content = Buffer.from(file.content!); bytes = content.length; hash.update(content); }
		result.push({ path: file.path, bytes, sha256: hash.digest("hex"), executable: !!file.executable });
	}
	return result;
}
