import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { inspectedSource } from "../../../engine/cad/inspection-cache.ts";
import type { RunState } from "../../../engine/types.ts";
import type { SimulationExecutionReceipt, SimulationExecutionStage } from "../../shared/simulation-execution.ts";

const stages: SimulationExecutionStage[] = ["preparing", "mesh_ready", "starting", "running", "verified", "failed", "uncertain"];
export const digestPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const caseNamePattern = /^[a-z0-9-]{1,40}-[a-f0-9]{8}-[a-f0-9-]{36}$/;

export interface ExecutionRecord extends Omit<SimulationExecutionReceipt, "run"> {
	version: 1;
	taskId: string;
	caseName: string;
	specHash: string;
	caseHash?: string;
	meshHash?: string;
	meshPreviewHash?: string;
	inputsHash?: string;
	sourceSha256?: string;
	runId?: string;
	savedRunHash?: string;
	receivedMesh?: { caseId: string; sha256: string; previousAttemptId: string };
	importedCloud?: { exportId: string; resultHash: string; sourceAttemptId: string; provenanceHash: string };
}

interface StartClaim {
	attemptId: string;
	fingerprint: string;
	caseName: string;
	inputsHash: string;
}

export const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const jsonHash = (value: unknown) => sha256(JSON.stringify(value));

export function isRunId(caseName: string, runId: unknown): runId is string {
	return typeof runId === "string" && runId.startsWith(`${caseName}@`) && /^[0-9]{1,16}$/.test(runId.slice(caseName.length + 1));
}

export function isTerminal(state: unknown): state is Extract<RunState, "converged" | "stopped" | "failed" | "diverged"> {
	return state === "converged" || state === "stopped" || state === "failed" || state === "diverged";
}

export function readNativeJson(file: string): { value: unknown; hash: string } {
	if (realpathSync(file) !== file) throw new Error("A workflow record or case file is linked.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink !== 1) throw new Error("A workflow record or case file is not a regular file.");
		const data = readFileSync(fd);
		return { value: JSON.parse(data.toString("utf8")), hash: sha256(data) };
	} finally { closeSync(fd); }
}

function readOptional(file: string) {
	try { return readNativeJson(file); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
}

function syncDirectory(dir: string): void {
	const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeExclusive(file: string, record: object | string): void {
	const fd = openSync(file, "wx", 0o600);
	try {
		writeFileSync(fd, typeof record === "string" ? record : JSON.stringify(record));
		fsyncSync(fd);
	} finally { closeSync(fd); }
}

export function writeWorkflowRecord(file: string, record: object | string): void {
	const dir = dirname(file);
	const tmp = join(dir, `.workflow-${randomUUID()}.tmp`);
	try {
		writeExclusive(tmp, record);
		renameSync(tmp, file);
		syncDirectory(dir);
	} finally { rmSync(tmp, { force: true }); }
}

export class SimulationExecutionStore {
	readonly projectDir: string;
	readonly taskId: string;
	private readonly relativeFolder: string;
	private readonly file: string;

	constructor(projectDir: string, taskId: string) {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("Invalid simulation workflow task.");
		this.projectDir = realpathSync(projectDir);
		this.taskId = taskId;
		this.relativeFolder = `.thermal/simulation-workflow/${taskId}`;
		this.file = join(this.projectDir, this.relativeFolder, "execution.json");
	}

	read(): ExecutionRecord | undefined {
		const entry = readOptional(this.file);
		if (!entry) return undefined;
		return this.parse(entry.value);
	}

	private parse(value: unknown): ExecutionRecord {
		const record = value as ExecutionRecord;
		if (record?.version !== 1 || record.taskId !== this.taskId || !stages.includes(record.stage) ||
			typeof record.message !== "string" || typeof record.updatedAt !== "string" ||
			!uuidPattern.test(record.attemptId) || !digestPattern.test(record.fingerprint) || !digestPattern.test(record.specHash) ||
			!caseNamePattern.test(record.caseName) || !record.caseName.endsWith(`-${record.attemptId}`) ||
			(record.runId !== undefined && !isRunId(record.caseName, record.runId)) ||
			(record.importedCloud !== undefined && (!uuidPattern.test(record.importedCloud.exportId) || !uuidPattern.test(record.importedCloud.sourceAttemptId) || !digestPattern.test(record.importedCloud.resultHash) || !digestPattern.test(record.importedCloud.provenanceHash))) ||
			(record.receivedMesh !== undefined && (!/^[\w-]{1,128}$/.test(record.receivedMesh.caseId) || !digestPattern.test(record.receivedMesh.sha256) || !uuidPattern.test(record.receivedMesh.previousAttemptId))) ||
			[record.caseHash, record.meshHash, record.meshPreviewHash, record.inputsHash, record.savedRunHash, record.sourceSha256].some(hash => hash !== undefined && !digestPattern.test(hash))) {
			throw new Error("The saved simulation workflow record is invalid.");
		}
		return record;
	}

	/** A run carries its allocation ID. Resolve only its own attempt, within this task. */
	readRun(runId: string): ExecutionRecord | undefined {
		if (typeof runId !== "string" || runId.length > 128) throw new Error("Invalid saved workflow run ID.");
		const caseName = runId.split("@", 1)[0];
		const attemptId = caseName.slice(-36);
		if (!caseNamePattern.test(caseName) || !uuidPattern.test(attemptId) || !isRunId(caseName, runId))
			throw new Error("Invalid saved workflow run ID.");
		const current = this.read();
		if (current?.attemptId === attemptId) return current.runId === runId ? current : undefined;
		const archived = this.readArchived(attemptId);
		return archived?.runId === runId ? archived : undefined;
	}

	private readArchived(attemptId: string): ExecutionRecord | undefined {
		const entry = readOptional(join(dirname(this.file), "attempts", `${attemptId}.json`));
		if (!entry) return undefined;
		const record = this.parse(entry.value);
		if (record.attemptId !== attemptId) throw new Error("The archived workflow record has a different attempt ID.");
		return record;
	}

	archivedRuns(): ExecutionRecord[] {
		const folder = join(dirname(this.file), "attempts");
		let names: string[];
		try {
			if (realpathSync(folder) !== folder) return [];
			names = readdirSync(folder);
		} catch (error) {
			if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
			throw error;
		}
		return names.flatMap(name => {
			const attemptId = name.slice(0, -5);
			if (!name.endsWith(".json") || !uuidPattern.test(attemptId)) return [];
			try {
				const record = this.readArchived(attemptId);
				return record?.runId ? [record] : [];
			} catch { return []; }
		});
	}

	write(record: ExecutionRecord): ExecutionRecord {
		projectGeometryDirectory(this.projectDir, this.relativeFolder);
		writeWorkflowRecord(this.file, record);
		return record;
	}

	archive(record: ExecutionRecord): void {
		const folder = projectGeometryDirectory(this.projectDir, `${this.relativeFolder}/attempts`);
		const file = join(folder, `${record.attemptId}.json`);
		if (readOptional(file)) return;
		writeWorkflowRecord(file, record);
	}

	caseDir(record: ExecutionRecord): string {
		return join(this.projectDir, "cases", record.caseName);
	}

	private claimFile(record: ExecutionRecord): string {
		return join(dirname(this.file), `start-${record.attemptId}.json`);
	}

	hasClaim(record: ExecutionRecord): boolean {
		const entry = readOptional(this.claimFile(record));
		if (!entry) return false;
		const claim = entry.value as StartClaim;
		if (claim?.attemptId !== record.attemptId || claim.fingerprint !== record.fingerprint ||
			claim.caseName !== record.caseName || !digestPattern.test(claim.inputsHash) || claim.inputsHash !== record.inputsHash) {
			throw new Error("The stored solver start claim could not be matched to this workflow attempt.");
		}
		return true;
	}

	claim(record: ExecutionRecord): void {
		if (!record.inputsHash) throw new Error("The verified case inputs are unavailable.");
		const file = this.claimFile(record);
		const claim: StartClaim = { attemptId: record.attemptId, fingerprint: record.fingerprint, caseName: record.caseName, inputsHash: record.inputsHash };
		writeExclusive(file, claim);
		syncDirectory(dirname(file));
	}
}

/** The case setup and every mesh/initial-field file the solver will read. */
export async function caseInputsHash(caseDir: string, signal?: AbortSignal,
	preview?: { displayedFiles: ReadonlyMap<string, string>; maxBytes: number }): Promise<string> {
	if (realpathSync(caseDir) !== caseDir) throw new Error("The allocated workflow case is linked.");
	const hash = createHash("sha256");
	let remaining = preview?.maxBytes ?? Infinity;
	const visit = async (path: string): Promise<void> => {
		signal?.throwIfAborted();
		const entries = await readdir(join(caseDir, path), { withFileTypes: true });
		for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
			const rel = join(path, entry.name);
			if (entry.isDirectory()) {
				await visit(rel);
			} else {
				const file = join(caseDir, rel);
				if (!entry.isFile() || realpathSync(file) !== file) throw new Error(`The case input ${rel} is linked or not a regular file.`);
				if (preview && (await lstat(file)).size > remaining) throw new Error("The sealed Case exceeds the preview verification budget.");
				const { size, sha256 } = await inspectedSource(file, signal);
				remaining -= size;
				if (remaining < 0) throw new Error("The sealed Case exceeds the preview verification budget.");
				const displayed = preview?.displayedFiles.get(rel);
				if (displayed && displayed !== sha256) throw new Error("The saved Case inputs changed while reading the mesh.");
				hash.update(JSON.stringify([rel, size, sha256]));
			}
		}
	};
	for (const folder of ["system", "constant", "0", "0.orig"]) await visit(folder);
	for (const name of ["case.json", "mesh.json"]) {
		hash.update(JSON.stringify([name, readNativeJson(join(caseDir, ".thermal", name)).hash]));
	}
	// Optional versioned acceleration evidence travels with, and is sealed with, its initial fields.
	// Legacy Cases lack these files and keep their previous input hash.
	for (const name of ["initialization.json", "dataset-context.json", "cad-source.json"]) {
		const entry = readOptional(join(caseDir, ".thermal", name));
		if (entry) hash.update(JSON.stringify([name, entry.hash]));
	}
	return hash.digest("hex");
}

export function savedWorkflowRun(caseDir: string, record: ExecutionRecord): { runId: string; state: RunState; hash: string } | undefined {
	const entry = readOptional(join(caseDir, ".thermal", "run.json"));
	if (!entry) return undefined;
	const value = entry.value as { runId: unknown; state: unknown };
	if (!isRunId(basename(caseDir), value?.runId) || (record.runId && record.runId !== value.runId) ||
		!isTerminal(value.state) || (record.savedRunHash && record.savedRunHash !== entry.hash)) {
		throw new Error("The saved result does not belong to the confirmed workflow case.");
	}
	return { runId: value.runId, state: value.state, hash: entry.hash };
}
