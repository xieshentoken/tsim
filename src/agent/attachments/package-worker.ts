import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, extname, join, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parentPort, workerData } from "node:worker_threads";
import { crc32 } from "node:zlib";
import JSZip from "jszip";
import { EXCEL_EXTENSIONS } from "../../documents/content.ts";
import { parseDocument } from "../../documents/parse.ts";
import { plainText } from "../../documents/plain-text.ts";
import { inspectPackageZip } from "./package-zip.ts";
import { PACKAGE_LIMITS, packagePath, type PackageManifest, type PackageMember } from "./package-types.ts";

type Input = { operation: "import"; source: string; destination: string; kind: "zip" | "folder" }
	| { operation: "read"; file: string; member: PackageMember; start: number; limit: number };

function kind(path: string): PackageMember["kind"] {
	const extension = extname(path).toLowerCase();
	if ([".step", ".stp", ".stl", ".brep"].includes(extension)) return "geometry";
	if (EXCEL_EXTENSIONS.has(extension) || [".pdf", ".docx"].includes(extension)) return "document";
	if (!extension || [".csv", ".tsv", ".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".py", ".sh", ".geo", ".foam", ".xml", ".ini", ".cfg", ".log", ".c", ".h"].includes(extension)) return "text";
	return "binary";
}

async function consume(stream: Readable, destination: string, expected: number, checksum?: number): Promise<string> {
	let bytes = 0, crc = 0;
	const digest = createHash("sha256");
	await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
	const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
		bytes += chunk.length;
		if (bytes > expected) return done(new Error("A package member expanded beyond its declared size."));
		digest.update(chunk); if (checksum !== undefined) crc = crc32(chunk, crc);
		done(null, chunk);
	} });
	await pipeline(stream, meter, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
	if (bytes !== expected || (checksum !== undefined && crc !== checksum)) throw new Error("A package member failed its size or CRC check.");
	return digest.digest("hex");
}

async function snapshot(source: string, destination: string, maximum: number) {
	const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		if (!before.isFile() || before.size > maximum) throw new Error("Package file exceeds the 512 MiB file limit or is not a regular file.");
		const sha256 = await consume(file.createReadStream({ autoClose: false }), destination, before.size);
		const after = await file.stat(), visible = await lstat(source);
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.ino !== visible.ino || before.dev !== visible.dev || visible.isSymbolicLink()) throw new Error("A source file changed during import. Save it and try again.");
		return { bytes: before.size, sha256 };
	} finally { await file.close(); }
}

async function importPackage(input: Extract<Input, { operation: "import" }>): Promise<PackageManifest> {
	const files: PackageMember[] = [];
	let expandedBytes = 0, sourceBytes = 0, sourceSha256: string | undefined;
	const sourceStat = await lstat(input.source);
	if (sourceStat.isSymbolicLink()) throw new Error("Select a real folder or ZIP file, not a symbolic link.");
	const root = await realpath(input.source);
	const record = (path: string, bytes: number, sha256: string) => { files.push({ path, bytes, sha256, kind: kind(path) }); };
	if (input.kind === "zip") {
		const archive = join(input.destination, "archive.zip");
		const copied = await snapshot(root, archive, PACKAGE_LIMITS.archiveBytes);
		sourceBytes = copied.bytes; sourceSha256 = copied.sha256;
		const data = await readFile(archive), entries = inspectPackageZip(data);
		const zip = await JSZip.loadAsync(data, { createFolders: false, decodeFileName: bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes as Uint8Array) });
		for (const entry of entries) {
			const path = packagePath(entry.name), destination = join(input.destination, "files", path);
			if (entry.directory) { await mkdir(destination, { recursive: true, mode: 0o700 }); continue; }
			const member = zip.files[entry.name];
			if (!member || member.dir || member.unsafeOriginalName !== entry.name) throw new Error("ZIP member names are ambiguous or use an unsupported encoding.");
			const sha256 = await consume(member.nodeStream("nodebuffer") as Readable, destination, entry.bytes, entry.crc);
			expandedBytes += entry.bytes; record(path, entry.bytes, sha256);
		}
	} else {
		if (!sourceStat.isDirectory()) throw new Error("Select a folder.");
		if (input.destination === root || input.destination.startsWith(root + sep)) throw new Error("Choose a folder outside this task's attachment storage to avoid copying it into itself.");
		const names = new Set<string>();
		let entries = 0;
		const walk = async (relative = "") => {
			const directory = join(root, relative), before = await lstat(directory);
			if (!before.isDirectory() || before.isSymbolicLink() || await realpath(directory) !== directory) throw new Error("Folders containing links or special files cannot be attached.");
			for (const entry of (await readdir(directory)).sort()) {
				if (++entries > PACKAGE_LIMITS.files) throw new Error(`A folder may contain at most ${PACKAGE_LIMITS.files} entries.`);
				const path = packagePath(relative ? `${relative}/${entry}` : entry), key = path.normalize("NFC").toLowerCase();
				if (names.has(key)) throw new Error("The folder contains case-colliding paths.");
				names.add(key);
				const source = join(root, path), stat = await lstat(source);
				if (stat.isSymbolicLink()) throw new Error("Folders containing symbolic links cannot be attached.");
				if (stat.isDirectory()) { await mkdir(join(input.destination, "files", path), { recursive: true, mode: 0o700 }); await walk(path); }
				else {
					if (!stat.isFile() || stat.size > PACKAGE_LIMITS.fileBytes || expandedBytes + stat.size > PACKAGE_LIMITS.expandedBytes) throw new Error("Folder exceeds 512 MiB per file or 1 GiB total, or contains a special file.");
					if (await realpath(source) !== source) throw new Error("A source path changed during import.");
					const copied = await snapshot(source, join(input.destination, "files", path), PACKAGE_LIMITS.fileBytes);
					expandedBytes += copied.bytes;
					if (expandedBytes > PACKAGE_LIMITS.expandedBytes) throw new Error("Folder exceeds 1 GiB expanded size.");
					record(path, copied.bytes, copied.sha256);
				}
			}
			const after = await lstat(directory);
			if (before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("A folder changed during import. Save it and try again.");
		};
		await walk(); sourceBytes = expandedBytes;
	}
	if (!files.length) throw new Error("The package contains no regular files.");
	files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	const manifest: PackageManifest = { version: 1, kind: input.kind, sourceBytes, sourceSha256, expandedBytes, files };
	const serialized = JSON.stringify(manifest);
	if (Buffer.byteLength(serialized) > PACKAGE_LIMITS.manifestBytes) throw new Error("The package inventory is too large.");
	await writeFile(join(input.destination, "manifest.json"), serialized, { flag: "wx", mode: 0o600 });
	return manifest;
}

async function readMember(input: Extract<Input, { operation: "read" }>) {
	if (await realpath(input.file) !== input.file) throw new Error("The stored package member has been redirected.");
	const file = await open(input.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let data: Buffer | undefined;
	let identity: Awaited<ReturnType<typeof file.stat>>;
	try {
		const before = await file.stat();
		if (!before.isFile() || before.size !== input.member.bytes || before.size > PACKAGE_LIMITS.fileBytes) throw new Error("The stored package member changed.");
		const digest = createHash("sha256"), chunks: Buffer[] = [];
		const readable = ["document", "text"].includes(input.member.kind) && before.size <= PACKAGE_LIMITS.textBytes;
		let bytes = 0;
		for await (const chunk of file.createReadStream({ autoClose: false })) {
			const part = chunk as Buffer; bytes += part.length;
			if (bytes > before.size) throw new Error("The stored package member grew.");
			digest.update(part); if (readable) chunks.push(part);
		}
		const after = await file.stat();
		if (bytes !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || digest.digest("hex") !== input.member.sha256) throw new Error("The stored package member failed its hash check.");
		identity = after;
		if (readable) data = Buffer.concat(chunks);
	} finally { await file.close(); }
	const parsed = data && (input.member.kind === "document" ? await parseDocument(input.file, extname(input.file)) : plainText(data, PACKAGE_LIMITS.textBytes, true));
	const visible = await lstat(input.file);
	if (visible.isSymbolicLink() || visible.ino !== identity!.ino || visible.dev !== identity!.dev || visible.mtimeMs !== identity!.mtimeMs || visible.ctimeMs !== identity!.ctimeMs || await realpath(input.file) !== input.file) throw new Error("The stored package member changed while reading.");
	if (!parsed) return { readable: false, reason: input.member.kind === "geometry" ? "Geometry preserved; use the local CAD tools for geometric inspection, not text interpretation." : "Original preserved. This type or size is not supported for text extraction." };
	if (input.start > parsed.text.length) throw new Error("The requested position is beyond this file.");
	let end = Math.min(parsed.text.length, input.start + input.limit);
	if (end < parsed.text.length && /[\uD800-\uDBFF]/.test(parsed.text[end - 1]!)) end--;
	if (end === input.start && end < parsed.text.length) end = Math.min(parsed.text.length, end + 2);
	return { readable: true, text: parsed.text.slice(input.start, end), warnings: parsed.warnings, startCharacter: input.start, totalCharacters: parsed.text.length, ...(end < parsed.text.length ? { nextCharacter: end } : {}) };
}

const input = workerData as Input;
void (input.operation === "import" ? importPackage(input) : readMember(input)).then(value => parentPort?.postMessage({ ok: true, value }), error => {
	parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message.slice(0, 2000) : "Package operation failed." });
});
