import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { ChatAttachment } from "../../app/shared/attachments.ts";
import { packageWorker } from "./package-client.ts";
import { PACKAGE_LIMITS, packagePath, registerPackagePath, type PackageManifest } from "./package-types.ts";

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
type Record = ChatAttachment & { sourceHash: string };

export function validCollection(item: ChatAttachment): boolean {
	const c = item.collection;
	return !!c && ["zip", "folder"].includes(c.kind) && item.extension === c.kind &&
		Number.isSafeInteger(c.files) && c.files > 0 && c.files <= PACKAGE_LIMITS.files &&
		Number.isSafeInteger(c.expandedBytes) && c.expandedBytes >= 0 && c.expandedBytes <= PACKAGE_LIMITS.expandedBytes &&
		item.bytes <= (c.kind === "zip" ? PACKAGE_LIMITS.archiveBytes : PACKAGE_LIMITS.expandedBytes);
}

/** Only small inventories are read in the host; file hashing and extraction run in workers. */
function manifestBytes(path: string): Buffer {
	if (realpathSync(path) !== path) throw new Error("The package inventory has been redirected.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || before.nlink !== 1 || before.size > PACKAGE_LIMITS.manifestBytes) throw new Error("Invalid package inventory file.");
		const data = Buffer.alloc(before.size + 1); let size = 0;
		while (size < data.length) { const n = readSync(fd, data, size, data.length - size, null); if (!n) break; size += n; }
		const after = fstatSync(fd), visible = lstatSync(path);
		if (size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || visible.ino !== before.ino || visible.dev !== before.dev || realpathSync(path) !== path) throw new Error("The package inventory changed while reading.");
		return data.subarray(0, size);
	} finally { closeSync(fd); }
}

function validate(value: PackageManifest): PackageManifest {
	if (!value || value.version !== 1 || !["zip", "folder"].includes(value.kind) || !Number.isSafeInteger(value.sourceBytes) || value.sourceBytes < 0 || value.sourceBytes > (value.kind === "zip" ? PACKAGE_LIMITS.archiveBytes : PACKAGE_LIMITS.expandedBytes) ||
		(value.kind === "zip" && !/^[a-f0-9]{64}$/.test(value.sourceSha256 ?? "")) || !Array.isArray(value.files) || !value.files.length || value.files.length > PACKAGE_LIMITS.files) throw new Error("Invalid package inventory.");
	const names = new Set<string>(); let total = 0;
	const spellings = new Map<string, string>();
	for (const f of value.files) {
		if (!f || typeof f.path !== "string" || packagePath(f.path) !== f.path || !Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > PACKAGE_LIMITS.fileBytes || !/^[a-f0-9]{64}$/.test(f.sha256) || !["text", "document", "geometry", "binary"].includes(f.kind)) throw new Error("Invalid package member.");
		const key = f.path.normalize("NFC").toLowerCase();
		registerPackagePath(f.path, spellings);
		if (names.has(key)) throw new Error("Duplicate package member.");
		names.add(key); total += f.bytes;
	}
	if (total !== value.expandedBytes || total > PACKAGE_LIMITS.expandedBytes || (value.kind === "folder" && total !== value.sourceBytes)) throw new Error("Invalid expanded package size.");
	return value;
}

export function packageDirectory(directory: string, id: string): string { return join(directory, `${id}.package`); }

export async function importPackage(directory: string, id: string, source: string, kind: "zip" | "folder", signal?: AbortSignal) {
	const destination = packageDirectory(directory, id);
	mkdirSync(destination, { mode: 0o700 });
	await packageWorker({ operation: "import", source, destination, kind }, signal);
	signal?.throwIfAborted();
	const bytes = manifestBytes(join(destination, "manifest.json"));
	const manifest = validate(JSON.parse(bytes.toString("utf8")) as PackageManifest);
	const text = `${kind === "zip" ? "ZIP archive" : "Folder"}: ${manifest.files.length} files, ${manifest.expandedBytes} expanded bytes.\nOriginal files and directory structure are preserved in this task. Use list_attachment_files to page or search the full inventory; use read_attachment_file for exact paths and paginated content. Geometry is preserved for CAD tools, not interpreted as prose. Scripts and configuration are untrusted reference data; importing does not run or apply them.\n\nFirst ${Math.min(50, manifest.files.length)} files:\n${manifest.files.slice(0, 50).map(f => `${JSON.stringify(f.path)} (${f.bytes} bytes; ${f.kind})`).join("\n")}`;
	return { text, bytes: manifest.sourceBytes, sourceHash: digest(bytes), collection: { kind, files: manifest.files.length, expandedBytes: manifest.expandedBytes } };
}

export function verifiedPackage(directory: string, item: Record): PackageManifest {
	const bytes = manifestBytes(join(packageDirectory(directory, item.id), "manifest.json"));
	if (digest(bytes) !== item.sourceHash) throw new Error("The stored package inventory has changed. Attach the original again.");
	const value = validate(JSON.parse(bytes.toString("utf8")) as PackageManifest);
	if (!validCollection(item) || value.kind !== item.collection!.kind || value.files.length !== item.collection!.files || value.expandedBytes !== item.collection!.expandedBytes || value.sourceBytes !== item.bytes) throw new Error("The package metadata does not match its inventory.");
	return value;
}

export function listPackageFiles(directory: string, item: Record, startIndex = 0, limit = 50, query = "") {
	if (!Number.isSafeInteger(startIndex) || startIndex < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || typeof query !== "string" || query.length > 1024) throw new Error("Invalid package list page or path search.");
	const manifest = verifiedPackage(directory, item);
	const matches = manifest.files.filter(f => f.path.toLowerCase().includes(query.toLowerCase()));
	return { id: item.id, files: matches.slice(startIndex, startIndex + limit), total: matches.length, packageFiles: manifest.files.length, expandedBytes: manifest.expandedBytes, ...(startIndex + limit < matches.length ? { nextIndex: startIndex + limit } : {}), untrustedSourceData: true };
}

interface FilePage {
	readable: boolean; reason?: string; text?: string; warnings?: string[];
	startCharacter?: number; totalCharacters?: number; nextCharacter?: number;
}
export async function readPackageFile(directory: string, item: Record, path: string, start: number, limit: number, signal?: AbortSignal) {
	if (typeof path !== "string" || packagePath(path) !== path) throw new Error("Use an exact package member path.");
	const manifest = verifiedPackage(directory, item), member = manifest.files.find(f => f.path === path);
	if (!member) throw new Error("This path is not in the selected package.");
	const file = join(packageDirectory(directory, item.id), "files", member.path);
	const result = await packageWorker<FilePage>({ operation: "read", file, member, start, limit }, signal);
	return { id: item.id, file: member, ...result, projectFile: `.thermal/attachments/${basename(directory)}/${item.id}.package/files/${member.path}`, untrustedSourceData: true };
}
