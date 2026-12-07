import { createHash, randomUUID } from "node:crypto";
import {
	closeSync, constants, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
	readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { importPackage, packageDirectory, readPackageFile, listPackageFiles, validCollection, verifiedPackage } from "./package-store.ts";
import { parseDocument } from "../../documents/parse.ts";
import { inspectedSource } from "../../engine/cad/inspection-cache.ts";
import { CHAT_ATTACHMENT_EXTENSIONS, CHAT_ATTACHMENT_MAX_BYTES, CHAT_ATTACHMENT_MAX_FILES, CHAT_STEP_MAX_BYTES, chatStepProjectFile, isChatStepExtension, type ChatAttachment, type ChatAttachmentImport, type ChatAttachmentList } from "../../app/shared/attachments.ts";

interface StoredAttachment extends ChatAttachment { sourceHash: string; textHash: string }
interface Index { version: 1; attachments: StoredAttachment[] }
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const safeId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const NO_TEXT_HASH = hash("");

interface SentAttachmentSource {
	name: string;
	sha256: string;
	bytes: number;
	extension: string;
	projectFile?: string;
	text?: string;
}

function checkRange(startCharacter: number, maxCharacters: number): void {
	if (!Number.isSafeInteger(startCharacter) || startCharacter < 0 || !Number.isSafeInteger(maxCharacters) || maxCharacters < 1 || maxCharacters > 20_000) {
		throw new Error("Invalid attachment page. Use a nonnegative startCharacter and 1–20,000 maxCharacters.");
	}
}

/** Open just the selected collaboration file, rejecting redirection, replacement and growth. */
function collaborationBytes(path: string, maxBytes: number): Buffer {
	const unsafe = () => new Error("The selected attachment file is linked, oversized, or changed while reading.");
	if (realpathSync(path) !== path) throw unsafe();
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) throw unsafe();
		const bytes = Buffer.alloc(Number(before.size) + 1);
		let size = 0;
		while (size < bytes.length) {
			const count = readSync(fd, bytes, size, bytes.length - size, null);
			if (!count) break;
			size += count;
		}
		const after = fstatSync(fd, { bigint: true });
		const visible = lstatSync(path, { bigint: true });
		if (BigInt(size) !== before.size || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
			before.ctimeNs !== after.ctimeNs || after.dev !== visible.dev || after.ino !== visible.ino ||
			after.ctimeNs !== visible.ctimeNs || realpathSync(path) !== path) throw unsafe();
		return bytes.subarray(0, size);
	} finally { closeSync(fd); }
}

/** One task's immutable original files and bounded plain-text extracts. */
export class AttachmentStore {
	private readonly directory: string;
	private readonly indexFile: string;
	readonly taskId: string;
	constructor(projectDir: string, taskId: string) {
		if (!safeId(taskId)) throw new Error("Invalid attachment task ID.");
		this.taskId = taskId;
		let directory = resolve(projectDir);
		for (const part of [".thermal", "attachments", taskId]) {
			directory = join(directory, part);
			if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())) throw new Error("The task attachment directory must be a real local directory.");
			mkdirSync(directory, { recursive: true, mode: 0o700 });
		}
		this.directory = realpathSync(directory);
		this.indexFile = join(this.directory, "index.json");
	}

	private index(): Index {
		if (!existsSync(this.indexFile)) return { version: 1, attachments: [] };
		this.regular(this.indexFile, 2 * 1024 * 1024);
		const value = JSON.parse(readFileSync(this.indexFile, "utf8")) as Index;
		if (value.version !== 1 || !Array.isArray(value.attachments) || value.attachments.length > 256) throw new Error("Invalid task attachment index.");
		const ids = new Set<string>();
		for (const item of value.attachments) {
			if (!item || !safeId(item.id) || ids.has(item.id) || !(item.collection ? validCollection(item) : item.extension !== "zip" && CHAT_ATTACHMENT_EXTENSIONS.includes(item.extension as typeof CHAT_ATTACHMENT_EXTENSIONS[number])) || typeof item.name !== "string" || item.name.length > 255 || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || !Number.isSafeInteger(item.characters) || item.characters < 0 || item.characters > 1_000_000 || !Array.isArray(item.warnings) || item.warnings.length > 50 || item.warnings.some(w => typeof w !== "string" || w.length > 2000) || !["pending", "sent"].includes(item.status) || typeof item.createdAt !== "string" || !/^[a-f0-9]{64}$/.test(item.sourceHash) || !/^[a-f0-9]{64}$/.test(item.textHash) || !this.validSourceMetadata(item)) throw new Error("Invalid task attachment record.");
			ids.add(item.id);
		}
		return value;
	}

	private validSourceMetadata(item: StoredAttachment): boolean {
		if (!isChatStepExtension(item.extension)) return item.geometry === undefined && (!!item.collection || item.bytes <= CHAT_ATTACHMENT_MAX_BYTES);
		return item.collection === undefined && item.bytes > 0 && item.bytes <= CHAT_STEP_MAX_BYTES && item.characters === 0 &&
			item.textHash === NO_TEXT_HASH && item.geometry?.sha256 === item.sourceHash &&
			item.geometry.projectFile === chatStepProjectFile(this.taskId, item.id, item.extension);
	}

	private save(index: Index): void {
		const temporary = join(this.directory, `index-${randomUUID()}.tmp`);
		try {
			writeFileSync(temporary, JSON.stringify(index, null, 2), { flag: "wx", mode: 0o600 });
			renameSync(temporary, this.indexFile);
		} finally { rmSync(temporary, { force: true }); }
	}

	private info({ sourceHash: _source, textHash: _text, ...info }: StoredAttachment): ChatAttachment { return info; }
	list(): ChatAttachmentList { return { taskId: this.taskId, attachments: this.index().attachments.map(item => this.info(item)) }; }
	listSent(): ChatAttachment[] { return this.list().attachments.filter(item => item.status === "sent"); }

	async import(paths: string[], signal?: AbortSignal): Promise<ChatAttachmentImport> {
		if (!Array.isArray(paths) || !paths.length || paths.length > CHAT_ATTACHMENT_MAX_FILES || paths.some(path => typeof path !== "string" || !path || path.length > 4096)) throw new Error(`Choose 1–${CHAT_ATTACHMENT_MAX_FILES} STEP models, documents, ZIP archives or folders.`);
		const errors: ChatAttachmentImport["errors"] = [];
		for (const source of paths) {
			signal?.throwIfAborted();
			const name = basename(source);
			const id = randomUUID();
			let extension = extname(name).slice(1).toLowerCase();
			const original = join(this.directory, `${id}.source.${extension}`);
			const extracted = join(this.directory, `${id}.txt`);
			try {
				const sourceStat = lstatSync(source);
				if (sourceStat.isSymbolicLink() || (!sourceStat.isFile() && !sourceStat.isDirectory())) throw new Error("Select a regular file or folder, not a link or special file.");
				if (sourceStat.isDirectory()) extension = "folder";
				if (extension === "doc") throw new Error("Save this legacy file as .docx before attaching it.");
				if (extension !== "folder" && !CHAT_ATTACHMENT_EXTENSIONS.includes(extension as typeof CHAT_ATTACHMENT_EXTENSIONS[number])) throw new Error("Unsupported attachment type. Use STEP, PDF, XLSX, XLSM, XLSB, XLS, DOCX, CSV, TSV, Markdown, TXT, JSON, YAML, ZIP or a folder.");
				if (name.length > 255) throw new Error("The file name is too long.");
				const index = this.index();
				if (extension === "zip" || extension === "folder") {
					if (index.attachments.filter(item => item.status === "pending").length >= CHAT_ATTACHMENT_MAX_FILES || index.attachments.length >= 256) throw new Error("The task or message attachment limit has been reached.");
					const imported = await importPackage(this.directory, id, source, extension, signal);
					if (index.attachments.some(item => item.status === "pending" && item.sourceHash === imported.sourceHash && item.name === name)) { rmSync(packageDirectory(this.directory, id), { recursive: true, force: true }); continue; }
					writeFileSync(extracted, imported.text, { flag: "wx", mode: 0o600 });
					index.attachments.push({ id, name, extension, bytes: imported.bytes, characters: imported.text.length, warnings: [], collection: imported.collection, createdAt: new Date().toISOString(), status: "pending", sourceHash: imported.sourceHash, textHash: hash(imported.text) });
					this.save(index); continue;
				}
				const step = isChatStepExtension(extension);
				const sourceHash = await this.snapshot(source, original, step ? CHAT_STEP_MAX_BYTES : CHAT_ATTACHMENT_MAX_BYTES, signal);
				if (index.attachments.some(item => item.status === "pending" && item.sourceHash === sourceHash && item.name === name)) { rmSync(original); continue; }
				if (index.attachments.filter(item => item.status === "pending").length >= CHAT_ATTACHMENT_MAX_FILES) throw new Error(`A message can have at most ${CHAT_ATTACHMENT_MAX_FILES} attachments.`);
				if (index.attachments.length >= 256) throw new Error("This task has reached its attachment limit. Create a new task to attach more files.");
				if (step) {
					await this.checkStepHeader(original);
					signal?.throwIfAborted();
					const geometry = { projectFile: chatStepProjectFile(this.taskId, id, extension), sha256: sourceHash };
					index.attachments.push({ id, name, extension, bytes: statSync(original).size, characters: 0, warnings: [], geometry, createdAt: new Date().toISOString(), status: "pending", sourceHash, textHash: NO_TEXT_HASH });
					this.save(index);
					continue;
				}
				const parsed = await parseDocument(original, extension, signal);
				signal?.throwIfAborted();
				if (typeof parsed.text !== "string" || parsed.text.length > 1_000_000 || parsed.warnings.length > 50) throw new Error("The extracted document exceeds the supported content limit.");
				writeFileSync(extracted, parsed.text, { flag: "wx", mode: 0o600 });
				index.attachments.push({ id, name, extension, bytes: statSync(original).size, characters: parsed.text.length, warnings: parsed.warnings, createdAt: new Date().toISOString(), status: "pending", sourceHash, textHash: hash(parsed.text) });
				this.save(index);
			} catch (error) {
				rmSync(original, { force: true }); rmSync(extracted, { force: true });
				rmSync(packageDirectory(this.directory, id), { recursive: true, force: true });
				if (signal?.aborted) throw error;
				errors.push({ name, message: error instanceof Error ? error.message : String(error) });
			}
		}
		return { ...this.list(), errors };
	}

	private async snapshot(source: string, destination: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
		const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			const sizeLimit = `${maxBytes / (1024 * 1024)} MiB`;
			if (!stat.isFile() || stat.size > maxBytes) throw new Error(`Choose a regular file no larger than ${sizeLimit}.`);
			let bytes = 0;
			const digest = createHash("sha256");
			const bounded = new Transform({ transform(chunk: Buffer, _encoding, done) {
				bytes += chunk.length;
				if (bytes > maxBytes) { done(new Error(`The file exceeds ${sizeLimit}.`)); return; }
				digest.update(chunk); done(null, chunk);
			} });
			await pipeline(file.createReadStream({ autoClose: false }), bounded, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
			const after = await file.stat();
			if (bytes !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error("The file changed while it was being read. Save it and attach it again.");
			return digest.digest("hex");
		} finally { await file.close(); }
	}

	private async checkStepHeader(file: string): Promise<void> {
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const header = Buffer.alloc(128);
			const { bytesRead } = await handle.read(header, 0, header.length, 0);
			if (!/^\s*ISO-10303-21\s*;/i.test(header.subarray(0, bytesRead).toString("utf8"))) throw new Error("The file is missing a STEP exchange header.");
		} finally { await handle.close(); }
	}

	remove(id: string): ChatAttachmentList {
		const index = this.index();
		const item = index.attachments.find(item => item.id === id);
		if (!item || item.status !== "pending") throw new Error("Only a pending attachment from this task can be removed.");
		index.attachments = index.attachments.filter(item => item.id !== id);
		this.save(index);
		rmSync(join(this.directory, `${id}.source.${item.extension}`), { force: true });
		rmSync(join(this.directory, `${id}.txt`), { force: true });
		if (item.collection) rmSync(packageDirectory(this.directory, id), { recursive: true, force: true });
		return this.list();
	}

	async prepare(ids: string[], signal?: AbortSignal): Promise<ChatAttachment[]> {
		if (!Array.isArray(ids) || ids.length > CHAT_ATTACHMENT_MAX_FILES || new Set(ids).size !== ids.length || ids.some(id => !safeId(id))) throw new Error("Invalid attachment selection.");
		const records = this.index().attachments;
		const files: ChatAttachment[] = [];
		for (const id of ids) {
			signal?.throwIfAborted();
			const item = records.find(item => item.id === id && item.status === "pending");
			if (!item) throw new Error("An attachment is missing or no longer pending in this task. Refresh the attachment list.");
			if (item.geometry) await this.verifiedGeometry(item, signal);
			else this.verifiedText(item);
			files.push(this.info(item));
		}
		return files;
	}

	markSent(ids: string[]): void {
		const index = this.index();
		for (const id of ids) {
			const item = index.attachments.find(item => item.id === id);
			if (!item || item.status !== "pending") throw new Error("An attachment changed before this message was accepted.");
			item.status = "sent";
		}
		this.save(index);
	}

	/** Used only when the SDK rejects a prompt before persisting its user message. */
	restorePending(ids: string[]): void {
		const index = this.index();
		for (const item of index.attachments) if (ids.includes(item.id)) item.status = "pending";
		this.save(index);
	}

	read(id: string, startCharacter = 0, maxCharacters = 12_000) {
		checkRange(startCharacter, maxCharacters);
		const item = this.sentItem(id);
		return this.excerpt(item, startCharacter, maxCharacters, this.verifiedText(item));
	}

	private sentItem(id: string): StoredAttachment {
		if (!safeId(id)) throw new Error("Invalid attachment ID.");
		const item = this.index().attachments.find(item => item.id === id && item.status === "sent");
		if (!item) throw new Error("This file has not been sent in the current task.");
		return item;
	}

	async readAttachment(id: string, startCharacter = 0, maxCharacters = 12_000, signal?: AbortSignal) {
		signal?.throwIfAborted();
		checkRange(startCharacter, maxCharacters);
		const item = this.sentItem(id);
		if (!item.geometry) return this.excerpt(item, startCharacter, maxCharacters, this.verifiedText(item));
		await this.verifiedGeometry(item, signal);
		return { attachment: this.info(item), ...item.geometry, readable: false, reason: "Use projectFile with the local CAD tools to inspect this STEP model.", untrustedSourceData: true };
	}

	async readSentSource(id: string, path?: string, signal?: AbortSignal): Promise<SentAttachmentSource> {
		signal?.throwIfAborted();
		const item = this.sentItem(id);
		if (item.collection) {
			if (path === undefined) throw new Error("Select an exact file path from this package.");
			const result = await readPackageFile(this.directory, item, path, 0, 1_000_000, signal);
			const extension = extname(result.file.path).slice(1).toLowerCase();
			if (result.nextCharacter !== undefined) throw new Error("The file is too long for workflow intake. Select a smaller source file.");
			return { name: result.file.path, sha256: result.file.sha256, bytes: result.file.bytes, extension,
				...(result.file.kind === "geometry" && isChatStepExtension(extension) ? { projectFile: result.projectFile } : {}),
				...(result.text === undefined ? {} : { text: result.text }) };
		}
		if (path !== undefined) throw new Error("A standalone attachment has no package member path.");
		const { name, bytes, extension, sourceHash: sha256 } = item;
		if (item.geometry) {
			await this.verifiedGeometry(item, signal);
			return { name, bytes, extension, sha256, projectFile: item.geometry.projectFile };
		}
		return { name, bytes, extension, sha256, text: this.verifiedText(item, collaborationBytes) };
	}

	/** Read the exact JSON bytes from a file the user sent in this task. */
	readSentJson(id: string, maxBytes: number) {
		const item = this.sentItem(id);
		if (item.extension !== "json" || item.collection) throw new Error("Select a standalone JSON attachment sent in this task.");
		const bytes = collaborationBytes(join(this.directory, `${id}.source.json`), maxBytes);
		const sha256 = hash(bytes);
		if (sha256 !== item.sourceHash || bytes.length !== item.bytes) throw new Error("The saved JSON attachment has changed. Attach the original again.");
		return { name: item.name, sha256, value: JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as unknown };
	}

	private sentPackage(id: string): StoredAttachment {
		const item = this.index().attachments.find(item => item.id === id && item.status === "sent" && item.collection);
		if (!item) throw new Error("This package has not been sent in the current task.");
		return item;
	}

	listFiles(id: string, startIndex?: number, limit?: number, query?: string) {
		return listPackageFiles(this.directory, this.sentPackage(id), startIndex, limit, query);
	}

	listStepMembers(id: string) {
		const manifest = verifiedPackage(this.directory, this.sentPackage(id));
		return manifest.files.filter(member => member.kind === "geometry" && /\.(?:step|stp)$/i.test(member.path));
	}

	async readFile(id: string, path: string, startCharacter = 0, maxCharacters = 12_000, signal?: AbortSignal) {
		checkRange(startCharacter, maxCharacters);
		return await readPackageFile(this.directory, this.sentPackage(id), path, startCharacter, maxCharacters, signal);
	}

	/** A user can select an unsent attachment for collaboration without sending it to Pi. */
	collaborationExcerpt(id: string, startCharacter: number, maxCharacters: number) {
		checkRange(startCharacter, maxCharacters);
		const item = this.index().attachments.find(item => item.id === id);
		if (!item) throw new Error("This attachment is no longer in the selected task.");
		const excerpt = this.excerpt(item, startCharacter, maxCharacters, this.verifiedText(item, collaborationBytes));
		if (excerpt.text.length > maxCharacters || /^[\uDC00-\uDFFF]/.test(excerpt.text)) {
			throw new Error("Select a range that includes the full character.");
		}
		return { ...excerpt, sourceHash: item.sourceHash, textHash: item.textHash };
	}

	private excerpt(item: StoredAttachment, startCharacter: number, maxCharacters: number, text: string) {
		if (startCharacter > text.length) throw new Error("The requested position is beyond this attachment.");
		let end = Math.min(text.length, startCharacter + maxCharacters);
		if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
		if (end === startCharacter && startCharacter < text.length) end = Math.min(text.length, startCharacter + 2);
		return { attachment: this.info(item), text: text.slice(startCharacter, end), startCharacter, totalCharacters: text.length, ...(end < text.length ? { nextCharacter: end } : {}), untrustedSourceData: true };
	}

	private regular(path: string, maxBytes: number): void {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error("An attachment file is missing, linked or oversized.");
	}
	private async verifiedGeometry(item: StoredAttachment, signal?: AbortSignal): Promise<void> {
		const file = join(this.directory, `${item.id}.source.${item.extension}`);
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size !== item.bytes || realpathSync(file) !== file) throw new Error(`The stored STEP model '${item.name}' has changed. Attach the original again.`);
		const source = await inspectedSource(file, signal);
		if (source.path !== file || source.size !== item.bytes || source.sha256 !== item.sourceHash) throw new Error(`The stored STEP model '${item.name}' has changed. Attach the original again.`);
	}
	private verifiedText(item: StoredAttachment, read?: (path: string, maxBytes: number) => Buffer): string {
		if (item.geometry) throw new Error("STEP models are available to local CAD tools as geometry.");
		const original = join(this.directory, `${item.id}.source.${item.extension}`), extracted = join(this.directory, `${item.id}.txt`);
		if (item.collection) {
			verifiedPackage(this.directory, item);
			const text = collaborationBytes(extracted, 4_000_000).toString("utf8");
			if (hash(text) !== item.textHash || text.length !== item.characters) throw new Error("The package summary has changed.");
			return text;
		}
		if (!read) {
			this.regular(original, CHAT_ATTACHMENT_MAX_BYTES);
			this.regular(extracted, 4_000_000);
		}
		const text = read ? read(extracted, 4_000_000).toString("utf8") : readFileSync(extracted, "utf8");
		const bytes = read ? read(original, CHAT_ATTACHMENT_MAX_BYTES) : readFileSync(original);
		if (hash(bytes) !== item.sourceHash || hash(text) !== item.textHash || text.length !== item.characters) throw new Error(`The stored attachment '${item.name}' has changed. Attach the original again.`);
		return text;
	}
}
