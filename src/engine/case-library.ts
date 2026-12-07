import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

export interface CaseSelector {
	caseId?: string;
	attemptId?: string;
	runId?: string;
}

export interface ProjectCase {
	caseId: string;
	title: string;
	status: string;
	modifiedAt: string;
	attemptId?: string;
	runId?: string;
	cells?: number;
}

const caseAttempt = /-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
const maxMetadataBytes = 4 * 1024 * 1024;
const maxPageBytes = 32768;

function pathParts(path: string): string[] {
	const parts = path.split("/");
	if (!path || /[\\\x00-\x1f\x7f]/.test(path) || parts.some(part => !part || part === "." || part === ".."))
		throw new Error("Use a plain relative path inside the selected Case.");
	return parts;
}

function directory(root: string, parts: string[]): string {
	let cursor = root;
	for (const part of parts) {
		cursor = join(cursor, part);
		if (!lstatSync(cursor).isDirectory() || realpathSync(cursor) !== cursor)
			throw new Error("Select a regular directory inside the project's Case folders.");
	}
	return cursor;
}

function openCaseFile(root: string, path: string): number {
	const parts = pathParts(path);
	const file = join(directory(root, parts.slice(0, -1)), parts.at(-1)!);
	const before = lstatSync(file);
	if (!before.isFile() || before.nlink !== 1 || realpathSync(file) !== file)
		throw new Error("Select a regular, unlinked Case file.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
			realpathSync(file) !== file) throw new Error("The Case file changed while opening it.");
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function bytesAt(fd: number, offset: number, size: number): Buffer {
	const bytes = Buffer.allocUnsafe(size);
	let read = 0;
	while (read < size) {
		const chunk = readSync(fd, bytes, read, size - read, offset + read);
		if (!chunk) break;
		read += chunk;
	}
	return bytes.subarray(0, read);
}

type CaseMetadata = { spec?: { title?: unknown }; notes?: Record<string, unknown>; solver?: string };
type SavedRun = { runId?: unknown; state?: unknown };

function metadata<T>(root: string, path: string): T | undefined {
	try {
		const fd = openCaseFile(root, path);
		try {
			const { size } = fstatSync(fd);
			if (size > maxMetadataBytes) return;
			return JSON.parse(bytesAt(fd, 0, size).toString("utf8")) as T;
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function projectCases(projectDir: string): Array<{ dir: string; entry: ProjectCase }> {
	const root = realpathSync(projectDir);
	const base = join(root, "cases");
	try { directory(root, ["cases"]); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return readdirSync(base, { withFileTypes: true }).flatMap(item => {
		if (!item.isDirectory()) return [];
		const dir = join(base, item.name);
		const meta = metadata<CaseMetadata>(dir, ".thermal/case.json");
		if (!meta?.spec || typeof meta.spec.title !== "string") return [];
		const run = metadata<SavedRun>(dir, ".thermal/run.json");
		const mesh = metadata<{ checkMeshPassed?: unknown; cells?: unknown }>(dir, ".thermal/mesh.json");
		const runId = typeof run?.runId === "string" ? run.runId : undefined;
		const attemptId = caseAttempt.exec(item.name)?.[1];
		const status = typeof run?.state === "string" && runId ? run.state
			: mesh?.checkMeshPassed === true ? "meshed" : mesh?.checkMeshPassed === false ? "mesh_failed" : "prepared";
		const modifiedAt = lstatSync(dir, { throwIfNoEntry: false })?.mtime.toISOString();
		if (!modifiedAt) return [];
		return [{ dir, entry: {
			caseId: item.name, title: meta.spec.title, status, modifiedAt,
			...(runId && { runId }), ...(attemptId && { attemptId }),
			...(typeof mesh?.cells === "number" && { cells: mesh.cells }),
		} }];
	}).sort((a, b) => b.entry.modifiedAt.localeCompare(a.entry.modifiedAt) || a.entry.caseId.localeCompare(b.entry.caseId));
}

function page<T>(items: T[], offset: number, limit: number) {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
		throw new Error("Invalid page offset or limit.");
	const end = offset + limit;
	return { items: items.slice(offset, end), total: items.length, ...(end < items.length && { nextOffset: end }) };
}

export function listProjectCases(projectDir: string, offset = 0, limit = 50) {
	const { items, ...paging } = page(projectCases(projectDir).map(({ entry }) => entry), offset, limit);
	return { cases: items, ...paging };
}

function realpathIfPresent(path: string): string | undefined {
	try { return realpathSync(path); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function selectProjectCase(projectDir: string, selector: CaseSelector, workflowCaseId?: string, taskCaseDir?: string) {
	const identities = Object.entries(selector).filter(([, value]) => value !== undefined) as Array<[keyof CaseSelector, string]>;
	if (identities.length > 1) throw new Error("Use one Case ID, attempt ID or run ID.");
	const cases = projectCases(projectDir);
	const selected = identities[0];
	const matches = selected ? cases.filter(({ entry }) => entry[selected[0]] === selected[1]) : [];
	if (matches.length > 1) throw new Error("This identifier matches more than one Case. Select a Case ID.");
	const legacyDir = !selected && taskCaseDir ? realpathIfPresent(taskCaseDir) : undefined;
	const match = selected ? matches[0] : cases.find(({ entry }) => entry.caseId === workflowCaseId)
		?? cases.find(({ dir }) => dir === legacyDir);
	if (!match) throw new Error("No matching Case in this project. Use list_cases and select a Case ID.");
	return match;
}

export function listCaseFiles(caseDir: string, folder = "", offset = 0, limit = 50) {
	const dir = directory(caseDir, folder ? pathParts(folder) : []);
	const entries = readdirSync(dir, { withFileTypes: true })
		.filter(entry => entry.isFile() || entry.isDirectory())
		.map(entry => ({ name: entry.name, kind: entry.isDirectory() ? "directory" as const : "file" as const }))
		.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
	const { items, ...paging } = page(entries, offset, limit);
	return { caseId: basename(caseDir), directory: folder, files: items, ...paging };
}

function decodePage(bytes: Buffer, stream: boolean): string {
	try {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream });
		if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw new Error();
		return text;
	} catch {
		throw new Error("Only UTF-8 text Case files can be read. Use a returned offset to continue.");
	}
}

export function readCaseFile(caseDir: string, path: string, offset = 0, maxBytes = maxPageBytes) {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > maxPageBytes)
		throw new Error("Invalid byte offset or page size.");
	const fd = openCaseFile(caseDir, path);
	try {
		const { size } = fstatSync(fd);
		if (offset > size) throw new Error("The requested offset is beyond the end of this Case file.");
		const head = decodePage(bytesAt(fd, 0, Math.min(size, 4096)), size > 4096);
		if (/\bformat\s+binary\s*;/.test(head)) throw new Error("Binary OpenFOAM files cannot be read as text.");
		const bytes = bytesAt(fd, offset, Math.min(maxBytes, size - offset));
		if (bytes.length !== Math.min(maxBytes, size - offset) || fstatSync(fd).size !== size)
			throw new Error("The Case file changed while it was being read.");
		const text = decodePage(bytes, offset + bytes.length < size);
		const end = offset + Buffer.byteLength(text);
		return { caseId: basename(caseDir), path, text, offset, totalBytes: size, ...(end < size && { nextOffset: end }) };
	} finally {
		closeSync(fd);
	}
}

export function caseFileNotes(caseDir: string, path: string): string[] {
	const parts = pathParts(path);
	const coupled = parts[0] === "mechanics" && parts.length > 1;
	const dir = coupled ? join(caseDir, "mechanics") : caseDir;
	if (coupled) parts.shift();
	const filePath = parts.join("/");
	if (parts[0] === "0") parts[0] = "0.orig";
	const notes = metadata<CaseMetadata>(dir, ".thermal/case.json")?.notes;
	const lines = notes?.[filePath] ?? notes?.[parts.join("/")];
	return Array.isArray(lines) ? lines.filter((line): line is string => typeof line === "string").slice(0, 40).map(line => line.slice(0, 500)) : [];
}
