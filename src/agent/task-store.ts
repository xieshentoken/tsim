import { randomUUID } from "node:crypto";
import {
	closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
	readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";


/** Task identity is independent of the project's shared case files. */
export interface TaskInfo {
	id: string;
	title: string;
	updatedAt: string;
	archived: boolean;
	deleted?: boolean;
	runId?: string;
}

export interface TaskList {
	activeId: string;
	tasks: TaskInfo[];
}

export type TaskAction =
	| { kind: "create"; title?: string; runId?: string }
	| { kind: "switch"; id: string }
	| { kind: "rename"; id: string; title: string }
	| { kind: "archive"; id: string; archived: boolean }
	| { kind: "delete" | "restoreDeleted"; id: string };

export interface TaskCheckpoint {
	draft?: Record<string, unknown>;
	caseDir?: string;
	appNotes?: string[];
}
export interface TaskAdoptionCheckpoint {
	adoptionId: string;
	beforeFingerprint: string;
	afterFingerprint: string;
	draftHash: string;
}
interface TaskRecord extends TaskInfo, TaskCheckpoint {
	file: string;
	collaborationCheckpoint?: TaskAdoptionCheckpoint;
}
interface TaskIndex { version: 1; activeId: string; tasks: Record<string, TaskRecord> }

class VisibleTaskIndexWriteError extends Error {}

/** Small sidecar index; original Pi transcripts are never renamed, rewritten or removed. */
export class TaskStore {
	readonly directory: string;
	private readonly file: string;
	private readonly projectDir: string;
	private index: TaskIndex;

	constructor(projectDir: string) {
		this.projectDir = projectDir;
		this.directory = join(projectDir, ".thermal", "sessions");
		this.file = join(projectDir, ".thermal", "tasks.json");
		mkdirSync(this.directory, { recursive: true });
		this.index = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : { version: 1, activeId: "", tasks: {} };
		if (this.index.version !== 1 || !this.index.tasks || typeof this.index.activeId !== "string") throw new Error(`Invalid task index: ${this.file}`);
		for (const task of Object.values(this.index.tasks)) {
			if (!task || typeof task.file !== "string" || basename(task.file) !== task.file || !task.file.endsWith(".jsonl") || typeof task.id !== "string" || typeof task.title !== "string") throw new Error(`Invalid task record: ${this.file}`);
		}
		for (const file of readdirSync(this.directory).filter((f) => f.endsWith(".jsonl"))) {
			const path = join(this.directory, file);
			const header = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]);
			if (header.type !== "session" || typeof header.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(header.id) || ["__proto__","constructor","prototype"].includes(header.id)) throw new Error(`Invalid session header: ${path}`);
			if (!this.index.tasks[header.id]) this.index.tasks[header.id] = {
				id: header.id, file, title: "Earlier conversation", archived: false, updatedAt: statSync(path).mtime.toISOString(),
			};
		}
		const active = this.index.tasks[this.index.activeId];
		if (!active || active.deleted || active.archived) this.index.activeId = this.list().tasks.find((t) => !t.archived && !t.deleted)?.id ?? "";
		if (!this.index.activeId) this.index.activeId = this.create();
		this.save();
	}

	get active(): TaskRecord { return this.get(this.index.activeId); }
	get(id: string): TaskRecord {
		if (typeof id !== "string" || !Object.hasOwn(this.index.tasks, id)) throw new Error("This task does not belong to the current project.");
		return this.index.tasks[id];
	}
	list(): TaskList {
		return { activeId: this.index.activeId, tasks: Object.values(this.index.tasks).map(({ id, title, updatedAt, archived, runId, deleted }) => ({
			id, title, updatedAt, archived, runId, ...(deleted ? { deleted: true } : {}),
		})).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
	}
	manager(id = this.index.activeId): SessionManager {
		const task = this.get(id);
		if (task.deleted) throw new Error("Restore this deleted task before opening it.");
		const path = join(this.directory, task.file);
		if (!existsSync(path)) throw new Error(`The transcript for '${task.title}' is missing. Its task record has been kept.`);
		return SessionManager.open(path, this.directory, this.projectDir);
	}
	create(title = "New task", runId?: string): string {
		const name = this.title(title);
		const manager = SessionManager.create(this.projectDir, this.directory);
		const file = manager.getSessionFile()!;
		// Pi defers empty sessions until the first user message. Persist just its public
		// header so an empty named task also survives an application restart.
		writeFileSync(file, JSON.stringify(manager.getHeader()) + "\n", { flag: "wx", mode: 0o600 });
		const id = manager.getSessionId();
		this.index.tasks[id] = { id, file: basename(file), title: name, updatedAt: new Date().toISOString(), archived: false, runId };
		this.save();
		return id;
	}
	activate(id: string): void {
		if (this.get(id).deleted) throw new Error("Restore this deleted task before opening it.");
		if (this.get(id).archived) throw new Error("Restore this archived task before opening it.");
		this.index.activeId = id;
		this.save();
	}
	rename(id: string, title: string): void { this.get(id).title = this.title(title); this.save(); }
	archive(id: string, archived: boolean): void {
		if (id === this.index.activeId && archived) throw new Error("Switch to another task before archiving this one.");
		if (typeof archived !== "boolean") throw new Error("Invalid archive state.");
		this.get(id).archived = archived;
		this.save();
	}
	setDeleted(id: string, deleted: boolean): void {
		const task = this.get(id);
		if (deleted && id === this.index.activeId) throw new Error("Switch to another task before deleting the active task.");
		const previous = task.deleted;
		task.deleted = deleted || undefined;
		try { this.save(); }
		catch (error) {
			if (!(error instanceof VisibleTaskIndexWriteError)) task.deleted = previous;
			throw error;
		}
	}
	checkpoint(state: TaskCheckpoint & { runId?: string }, id = this.index.activeId): void {
		const checkpoint = structuredClone(state);
		if (checkpoint.caseDir) {
			const path = resolve(this.projectDir, checkpoint.caseDir);
			if (!path.startsWith(resolve(this.projectDir) + sep)) throw new Error("The saved case must belong to this project.");
			checkpoint.caseDir = relative(this.projectDir, path);
		}
		Object.assign(this.get(id), checkpoint, { updatedAt: new Date().toISOString() });
		this.save();
	}
	/** Commit the adoption marker and settings with one replacement of the task index. */
	checkpointAdoption(id: string, draft: Record<string, unknown>, proof: TaskAdoptionCheckpoint, clearCaseDir = false): void {
		const task = this.active;
		if (task.id !== id || task.archived || task.deleted) throw new Error("Open the original task before adopting a result.");
		const next: TaskIndex = structuredClone(this.index);
		Object.assign(next.tasks[id], {
			draft: structuredClone(draft),
			collaborationCheckpoint: { ...proof },
			updatedAt: new Date().toISOString(),
		});
		if (clearCaseDir) delete next.tasks[id].caseDir;
		const expected = JSON.stringify(this.index, null, 2);
		const verifyCurrent = () => {
			if (this.readAdoptionIndex() !== expected) throw new Error("The task index changed outside this window. Reopen the project before retrying.");
		};
		verifyCurrent();
		this.writeDurableIndex(next, verifyCurrent);
	}
	/** Reopen and sync the actual checkpoint before a missing adoption receipt can be recovered. */
	readAdoptionCheckpoint(id: string): { proof: TaskAdoptionCheckpoint; draft: Record<string, unknown> } | undefined {
		const directory = this.adoptionDirectory();
		try {
			const index = JSON.parse(this.readAdoptionIndex(true)) as TaskIndex;
			if (index.version !== 1 || !index.tasks || typeof index.activeId !== "string") throw new Error("Invalid saved task index.");
			const task = Object.hasOwn(index.tasks, id) ? index.tasks[id] : undefined;
			const proof = task?.collaborationCheckpoint;
			if (task?.id !== id || !proof || !task.draft) return undefined;
			fsyncSync(directory);
			return { proof, draft: task.draft };
		} finally { closeSync(directory); }
	}
	private adoptionDirectory(): number {
		const directory = dirname(this.file);
		if (realpathSync(directory) !== directory) throw new Error("The task index directory is linked.");
		return openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	}
	private readAdoptionIndex(sync = false): string {
		const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const before = fstatSync(fd, { bigint: true });
			if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid?.() ?? -1) ||
				(before.mode & 0o077n) !== 0n) throw new Error("The task index must be a private local file.");
			const text = readFileSync(fd, "utf8");
			if (sync) fsyncSync(fd);
			const after = fstatSync(fd, { bigint: true });
			const visible = lstatSync(this.file, { bigint: true });
			if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
				after.dev !== visible.dev || after.ino !== visible.ino || after.ctimeNs !== visible.ctimeNs) {
				throw new Error("The task index changed while it was being read.");
			}
			return text;
		} finally { closeSync(fd); }
	}
	/** Clear only deleted result associations; settings and transcripts stay intact. */
	detachRuns(runs: Array<{ runId: string; caseName: string }>): void {
		let changed = false;
		for (const task of Object.values(this.index.tasks)) {
			if (runs.some(r => r.runId === task.runId)) { delete task.runId; changed = true; }
			if (task.caseDir && runs.some(r => {
				const base = resolve(this.projectDir, "cases", r.caseName), path = resolve(this.projectDir, task.caseDir!);
				return path === base || path.startsWith(base + sep);
			})) { delete task.caseDir; changed = true; }
		}
		if (changed) this.save();
	}
	private title(value: string): string {
		if (typeof value !== "string" || !value.trim() || value.length > 160) throw new Error("Use a task title between 1 and 160 characters.");
		return value.trim();
	}
	private writeDurableIndex(next: TaskIndex, verifyCurrent?: () => void): void {
		const directory = this.adoptionDirectory();
		const temporary = join(dirname(this.file), `.tasks-adoption-${randomUUID()}.tmp`);
		let staged = false;
		let renamed = false;
		try {
			try {
				const fd = openSync(temporary, "wx", 0o600);
				staged = true;
				try {
					writeFileSync(fd, JSON.stringify(next, null, 2));
					fsyncSync(fd);
				} finally { closeSync(fd); }
				verifyCurrent?.();
				renameSync(temporary, this.file);
				renamed = true;
				// If directory sync fails, the rename is visible. Never overwrite it with the old draft.
				this.index = next;
				fsyncSync(directory);
			} finally {
				closeSync(directory);
				if (staged && !renamed) rmSync(temporary, { force: true });
			}
		} catch (error) {
			if (renamed) throw new VisibleTaskIndexWriteError("The task index was replaced but could not be synced.", { cause: error });
			throw error;
		}
	}

	private save(): void {
		// Later task operations and a reopen must preserve any previously synced adoption proof.
		if (Object.values(this.index.tasks).some(task => task.collaborationCheckpoint)) {
			this.writeDurableIndex(this.index);
			return;
		}
		const temporary = this.file + ".tmp";
		writeFileSync(temporary, JSON.stringify(this.index, null, 2), { mode: 0o600 });
		renameSync(temporary, this.file);
	}
}
