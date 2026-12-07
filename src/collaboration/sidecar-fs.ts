import { randomUUID } from "node:crypto";
import {
	closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
	readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { maxAutomaticStepBytes, maxBrowserStepBytes } from "./cad.ts";
import { copyBrowserStepSync, type BrowserStepFile } from "./browser-step-file.ts";
import { CollaborationError, recordIdPattern } from "./contracts.ts";
import { maxRecordBytes } from "./json.ts";
import { maxExplanationFileBytes, maxManifestFileBytes } from "./validation/artifacts.ts";

export interface LocalTaskContext {
	homeRoot: string;
	projectDir: string;
	taskId: string;
}

export type CommitStep = "staging-created" | "before-rename" | "after-rename" | "committed";
export interface CommitHooks {
	onCommit?: (step: CommitStep) => void;
}

interface ValidationFiles {
	explanation: string;
	manifest: string;
}

interface SidecarRecord {
	encoded: string;
	validationFiles?: ValidationFiles;
	step?: StepArtifact;
	browserStep?: BrowserStepFile;
}

export type StepArtifact = { name: "source.step" | "received.step"; bytes: Buffer };
export type BrowserStepArtifact = BrowserStepFile & { sha256: string; sizeBytes: number; beforeCommit?: () => void };

function writePrivateFile(path: string, content: string | Buffer): void {
	const fd = openSync(path, "wx", typeof content === "string" ? 0o600 : 0o400);
	try {
		writeFileSync(fd, content);
		fsyncSync(fd);
	} finally { closeSync(fd); }
}

function bounded(content: string, maxBytes: number): boolean {
	return typeof content === "string" && content.length > 0 && Buffer.byteLength(content) <= maxBytes;
}

const noFollowRead = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const sequenceName = (sequence: number) => String(sequence).padStart(16, "0");
const stagePattern = /^\.stage-[a-f0-9-]{36}$/;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

function checkRequestId(requestId: string): void {
	if (typeof requestId !== "string" || !recordIdPattern.test(requestId)) throw new CollaborationError("VALIDATION_FAILED");
}

function syncDirectory(path: string): void {
	const fd = openSync(path, noFollowRead | constants.O_DIRECTORY);
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** One existing project, selected by the local host. Remote identifiers never select this path. */
export function openSidecar(context: LocalTaskContext, hooks?: CommitHooks) {
	const { homeRoot, projectDir, taskId } = context;
	if (typeof homeRoot !== "string" || typeof projectDir !== "string" || typeof taskId !== "string" || homeRoot !== resolve(homeRoot) ||
		projectDir !== resolve(projectDir) || dirname(projectDir) !== join(homeRoot, "projects") || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) {
		throw new CollaborationError("TARGET_INACTIVE");
	}
	const projects = join(homeRoot, "projects");
	const taskDirectory = join(projectDir, ".thermal", "collaboration", taskId);
	const uid = process.getuid?.();
	let device: number;
	let homeInode: number;
	let projectInode: number;

	function checkProject(): void {
		try {
			const home = lstatSync(homeRoot);
			device ??= home.dev;
			if (!directory(homeRoot) || !directory(projects) || !directory(projectDir)) throw new Error("The local collaboration project is missing.");
			const project = lstatSync(projectDir);
			homeInode ??= home.ino;
			projectInode ??= project.ino;
			if (home.dev !== device || home.ino !== homeInode || project.ino !== projectInode) {
				throw new Error("The local collaboration project changed since it was opened.");
			}
		} catch (error) {
			throw new CollaborationError("TARGET_INACTIVE", { cause: error });
		}
	}

	function directory(path: string): boolean {
		try {
			const info = lstatSync(path);
			if (!info.isDirectory() || info.dev !== device || info.uid !== uid || (info.mode & 0o022) !== 0 || realpathSync(path) !== path) {
				throw new CollaborationError("STORAGE_CORRUPT");
			}
			return true;
		} catch (error) {
			// A competing writer can rename or remove its stage between lstat and realpath.
			if (errorCode(error) === "ENOENT") return false;
			throw error;
		}
	}

	function taskPath(create: boolean): string | undefined {
		checkProject();
		for (const path of [join(projectDir, ".thermal"), dirname(taskDirectory), taskDirectory]) {
			if (!directory(path)) {
				if (!create) return undefined;
				try { mkdirSync(path, { mode: 0o700 }); }
				catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
				if (!directory(path)) throw new CollaborationError("STORAGE_FAILED");
			}
			if (create) syncDirectory(dirname(path));
		}
		return taskDirectory;
	}

	function readPrivateBytes(path: string, maxBytes: number, readOnly = false): Buffer {
		let fd: number;
		try { fd = openSync(path, noFollowRead); }
		catch (error) {
			if (["ENOENT", "ELOOP", "ENOTDIR"].includes(errorCode(error) ?? "")) {
				throw new CollaborationError("STORAGE_CORRUPT", { cause: error });
			}
			throw error;
		}
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.nlink !== 1 || info.dev !== device || info.uid !== uid ||
				(info.mode & 0o077) !== 0 || info.size < 1 || info.size > maxBytes ||
				(readOnly && (info.mode & 0o777) !== 0o400)) {
				throw new CollaborationError("STORAGE_CORRUPT");
			}
			const bytes = Buffer.alloc(info.size + 1);
			let offset = 0;
			while (offset < bytes.length) {
				const count = readSync(fd, bytes, offset, bytes.length - offset, null);
				if (!count) break;
				offset += count;
			}
			if (offset !== info.size) throw new CollaborationError("STORAGE_CORRUPT");
			return bytes.subarray(0, offset);
		} finally {
			closeSync(fd);
		}
	}

	function readFile(path: string, maxBytes: number): string {
		const bytes = readPrivateBytes(path, maxBytes);
		try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
		catch (error) { throw new CollaborationError("STORAGE_CORRUPT", { cause: error }); }
	}

	checkProject();

	return {
		list(): string[] {
			const task = taskPath(false);
			if (!task) return [];
			return readdirSync(task).filter(name => {
				if (stagePattern.test(name)) { directory(join(task, name)); return false; }
				if (!directory(join(task, name))) throw new CollaborationError("STORAGE_CORRUPT");
				if (!recordIdPattern.test(name)) throw new CollaborationError("STORAGE_CORRUPT");
				return true;
			});
		},
		read(requestId: string): SidecarRecord[] | undefined {
			checkRequestId(requestId);
			const task = taskPath(false);
			if (!task) return undefined;
			const request = join(task, requestId);
			if (!directory(request)) return undefined;
			const commits = readdirSync(request).filter(name => {
				if (!stagePattern.test(name)) return true;
				directory(join(request, name));
				return false;
			}).sort();
			if (!commits.length) throw new CollaborationError("STORAGE_CORRUPT");
			const records = commits.map((name, index): SidecarRecord => {
				const commit = join(request, name);
				if (name !== sequenceName(index + 1) || !directory(commit)) throw new CollaborationError("STORAGE_CORRUPT");
				const names = readdirSync(commit).sort();
				const plain = names.length === 1 && names[0] === "record.json";
				const step = names.length === 2 && names.includes("record.json")
					? names.find(item => item === "source.step" || item === "received.step") as StepArtifact["name"] | undefined
					: undefined;
				const large = names.length === 2 && names.includes("record.json")
					? names.find(item => item === "browser-source.step" || item === "browser-received.step") as BrowserStepFile["name"] | undefined : undefined;
				if (!plain && !step && !large && (names.length !== 3 || names[0] !== "explanation.md" || names[1] !== "manifest.json" || names[2] !== "record.json")) {
					throw new CollaborationError("STORAGE_CORRUPT");
				}
				const encoded = readFile(join(commit, "record.json"), maxRecordBytes);
				if (plain) return { encoded };
				if (step) return { encoded, step: { name: step, bytes: readPrivateBytes(join(commit, step), maxAutomaticStepBytes, true) } };
				if (large) {
					const path = join(commit, large);
					const info = lstatSync(path);
					if (!info.isFile() || info.nlink !== 1 || info.dev !== device || info.uid !== uid ||
						(info.mode & 0o777) !== 0o400 || info.size < 1 || info.size > maxBrowserStepBytes) throw new CollaborationError("STORAGE_CORRUPT");
					return { encoded, browserStep: { name: large, path, sizeBytes: info.size } };
				}
				return { encoded, validationFiles: {
					explanation: readFile(join(commit, "explanation.md"), maxExplanationFileBytes),
					manifest: readFile(join(commit, "manifest.json"), maxManifestFileBytes),
				} };
			});
			// Sync after observing the record, including a writer interrupted immediately after rename.
			syncDirectory(request);
			syncDirectory(task);
			return records;
		},
		commit(requestId: string, sequence: number, encoded: string, validationFiles?: ValidationFiles, step?: StepArtifact, browserStep?: BrowserStepArtifact): boolean {
			checkRequestId(requestId);
			if (!Number.isSafeInteger(sequence) || sequence < 1 || !bounded(encoded, maxRecordBytes) ||
				(validationFiles && (sequence === 1 || !bounded(validationFiles.explanation, maxExplanationFileBytes) ||
					!bounded(validationFiles.manifest, maxManifestFileBytes))) ||
				(step && (sequence === 1 || validationFiles || (step.name !== "source.step" && step.name !== "received.step") ||
					!Buffer.isBuffer(step.bytes) || step.bytes.length < 1 || step.bytes.length > maxAutomaticStepBytes)) ||
				(browserStep && (sequence === 1 || validationFiles || step ||
					!/^browser-(source|received)\.step$/.test(browserStep.name)))) {
				throw new CollaborationError("VALIDATION_FAILED");
			}
			const task = taskPath(sequence === 1);
			if (!task) throw new CollaborationError("STORAGE_CORRUPT");
			const request = join(task, requestId);
			const first = sequence === 1;
			const parent = first ? task : request;
			const target = first ? request : join(request, sequenceName(sequence));
			if (!directory(parent)) throw new CollaborationError("STORAGE_CORRUPT");
			if (directory(target)) {
				// Only a nonempty committed directory is a valid competing target.
				if (!readdirSync(target).length) throw new CollaborationError("STORAGE_CORRUPT");
				return false;
			}
			const stage = join(parent, `.stage-${randomUUID()}`);
			mkdirSync(stage, { mode: 0o700 });
			const stagedInode = lstatSync(stage).ino;
			const ownStage = () => directory(stage) && lstatSync(stage).ino === stagedInode;
			let renamed = false;
			try {
				hooks?.onCommit?.("staging-created");
				if (!directory(parent) || !ownStage()) throw new CollaborationError("STORAGE_CORRUPT");
				const commit = first ? join(stage, sequenceName(sequence)) : stage;
				if (first) mkdirSync(commit, { mode: 0o700 });
				writePrivateFile(join(commit, "record.json"), encoded);
				if (validationFiles) {
					writePrivateFile(join(commit, "explanation.md"), validationFiles.explanation);
					writePrivateFile(join(commit, "manifest.json"), validationFiles.manifest);
				}
				if (step) writePrivateFile(join(commit, step.name), step.bytes);
				if (browserStep) copyBrowserStepSync(browserStep.path, join(commit, browserStep.name), browserStep);
				syncDirectory(commit);
				if (first) syncDirectory(stage);
				hooks?.onCommit?.("before-rename");
				if (!directory(parent) || !ownStage()) throw new CollaborationError("STORAGE_CORRUPT");
				browserStep?.beforeCommit?.();
				try { renameSync(stage, target); }
				catch (error) {
					if (["EEXIST", "ENOTEMPTY"].includes(errorCode(error) ?? "") && directory(target)) return false;
					throw error;
				}
				renamed = true;
				hooks?.onCommit?.("after-rename");
				syncDirectory(parent);
				hooks?.onCommit?.("committed");
				return true;
			} finally {
				// A process interrupted before rename can leave its stage. Readers never replay it.
				if (!renamed && ownStage()) rmSync(stage, { recursive: true, force: true });
			}
		},
	};
}
