import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, watch, type FSWatcher } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { projectGeometryDirectory } from "../../engine/cad/project-diagnostics.ts";
import type { WorkflowScope } from "../shared/simulation-workflow.ts";
import { cloudReturnLocation } from "./cloud-return-location.ts";
import { readNativeJson, writeWorkflowRecord } from "./simulation-workflow/execution-store.ts";

export interface CheckpointBinding extends WorkflowScope {
	meshSha256: string;
	sourceSha256: string;
	specSha256: string;
	cells: number;
	title: string;
	inputFingerprint: string;
	gridArchive: string;
	gridArchiveSha256: string;
	landingDirectory?: string;
}

const exec = promisify(execFile);
const digest = /^[a-f0-9]{64}$/;
const filename = /^thermal-checkpoint-([a-f0-9]{12})-t([0-9]+(?:\.[0-9]+)?)-[a-f0-9]{12}(?: \([0-9]+\))?\.zip$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const bindingId = (binding: CheckpointBinding) => hash(JSON.stringify([binding.project, binding.taskId, binding.inputFingerprint]));

function validBinding(value: unknown): value is CheckpointBinding {
	const row = value as CheckpointBinding;
	return !!row && typeof row.project === "string" && row.project.length > 0 && row.project.length <= 4096 &&
		typeof row.taskId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(row.taskId) &&
		[row.meshSha256, row.sourceSha256, row.specSha256, row.inputFingerprint, row.gridArchiveSha256].every(value => typeof value === "string" && digest.test(value)) &&
		Number.isSafeInteger(row.cells) && row.cells > 0 && typeof row.title === "string" && row.title.length <= 4096 &&
		typeof row.gridArchive === "string" && isAbsolute(row.gridArchive) &&
		(row.landingDirectory === undefined || typeof row.landingDirectory === "string" && isAbsolute(row.landingDirectory));
}

interface ArchiveIdentity { fingerprint: string; sha256: string; iteration: number }
interface Attempt extends ArchiveIdentity { status: "succeeded" | "failed"; destination?: string }
interface Candidate extends ArchiveIdentity { zip: string; binding: CheckpointBinding }
interface Inspected { signature: string; result?: ArchiveIdentity }

function validIdentity(row: ArchiveIdentity | undefined): row is ArchiveIdentity {
	return !!row && digest.test(row.fingerprint) && digest.test(row.sha256) && Number.isFinite(row.iteration) && row.iteration >= 0;
}

const fileSignature = (info: Awaited<ReturnType<typeof lstat>>) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;

/** Reconcile browser arrivals with explicit local exports; archive authority remains in the host. */
export class ReviewCheckpointWatch {
	private project?: string;
	private generation = 0;
	private closed = false;
	private running = false;
	private pending = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly interval: ReturnType<typeof setInterval>;
	private readonly watchers = new Map<string, FSWatcher>();
	private readonly observed = new Map<string, string>();
	private readonly inspected = new Map<string, Inspected>();
	private inspectedProject?: string;
	private readonly callback: (projectDir: string, binding: CheckpointBinding, zip: string, sha256: string) => Promise<void>;
	private readonly downloads: string;

	constructor(callback: (projectDir: string, binding: CheckpointBinding, zip: string, sha256: string) => Promise<void>, downloadsDir = join(homedir(), "Downloads")) {
		this.callback = callback;
		this.downloads = downloadsDir;
		this.interval = setInterval(() => this.refresh(), 5000);
		this.interval.unref();
	}

	activate(projectDir: string | undefined): void {
		if (this.closed) return;
		if (this.project !== projectDir) {
			this.project = projectDir;
			this.generation++;
			this.observed.clear();
			this.inspected.clear();
			this.inspectedProject = undefined;
			for (const watcher of this.watchers.values()) watcher.close();
			this.watchers.clear();
		}
		this.refresh();
	}

	refresh(): void {
		if (this.closed || !this.project) return;
		this.pending = true;
		if (!this.running && !this.timer) {
			this.timer = setTimeout(() => { this.timer = undefined; void this.drain(); }, 250);
			this.timer.unref();
		}
	}

	async add(projectDir: string, binding: CheckpointBinding): Promise<void> {
		if (!validBinding(binding)) throw new Error("The checkpoint export binding is invalid.");
		const directory = projectGeometryDirectory(projectDir, ".thermal/cloud-returns/bindings");
		writeWorkflowRecord(join(directory, bindingId(binding) + ".json"), {version:1, binding});
		if (projectDir === this.project) this.refresh();
	}

	close(): void {
		this.closed = true;
		this.generation++;
		clearInterval(this.interval);
		if (this.timer) clearTimeout(this.timer);
		for (const watcher of this.watchers.values()) watcher.close();
		this.watchers.clear();
	}

	private async drain() {
		if (this.running || this.closed) return;
		this.running = true;
		try {
			if (this.pending && !this.closed && this.project) {
				this.pending = false;
				try { await this.reconcile(this.project, this.generation); }
				catch { /* A missing/unmounted directory is retried by periodic reconciliation. */ }
			}
		} finally { this.running = false; if (this.pending) this.refresh(); }
	}

	private async bindings(project: string): Promise<CheckpointBinding[]> {
		const folder = projectGeometryDirectory(project, ".thermal/cloud-returns/bindings");
		const bindings: CheckpointBinding[] = [];
		for (const name of await readdir(folder)) {
			if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
			try {
				const saved = readNativeJson(join(folder, name)).value as {version:number; binding:unknown};
				if (saved.version === 1 && validBinding(saved.binding) && name === bindingId(saved.binding) + ".json") bindings.push(saved.binding);
			} catch { /* Invalid records are never made authoritative by a watcher. */ }
		}
		return bindings;
	}

	private async reconcile(project: string, generation: number) {
		const bindings = await this.bindings(project);
		if (this.closed || generation !== this.generation) return;
		const destination = cloudReturnLocation(project).destination;
		const directories = new Set([this.downloads, ...bindings.flatMap(binding => [dirname(binding.gridArchive), ...(binding.landingDirectory ? [binding.landingDirectory] : [])]), destination]);
		for (const [path, watcher] of this.watchers) if (!directories.has(path)) { watcher.close(); this.watchers.delete(path); }
		for (const path of directories) if (!this.watchers.has(path)) {
			try {
				const watcher = watch(path, {persistent:false}, () => this.refresh());
				watcher.on("error", () => { watcher.close(); if (this.watchers.get(path) === watcher) this.watchers.delete(path); });
				this.watchers.set(path, watcher);
			} catch { /* Poll also covers folders created after activation. */ }
		}
		const folder = projectGeometryDirectory(project, ".thermal/cloud-returns");
		const attemptsFile = join(folder, "watch-attempts.json");
		const inspectedFile = join(folder, "watch-inspected.json");
		let attempts: Record<string, Attempt> = {};
		try {
			const saved = readNativeJson(attemptsFile).value as {version:number; attempts:Record<string, Attempt>};
			if (saved.version === 2 && saved.attempts && typeof saved.attempts === "object" && !Array.isArray(saved.attempts)) {
				for (const [key, row] of Object.entries(saved.attempts)) if (validIdentity(row) &&
					(row.status === "succeeded" || row.status === "failed" && typeof row.destination === "string")) attempts[key] = row;
			}
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
		if (this.inspectedProject !== project) {
			try {
				const saved = readNativeJson(inspectedFile).value as {version:number; files:Record<string, Inspected>};
				if (saved.version === 1 && saved.files && typeof saved.files === "object" && !Array.isArray(saved.files)) {
					for (const [path, row] of Object.entries(saved.files)) if (isAbsolute(path) && row && typeof row.signature === "string" &&
						(row.result === undefined || validIdentity(row.result))) this.inspected.set(path, row);
				}
			} catch { /* A missing or invalid optimization cache does not affect import authority. */ }
			this.inspectedProject = project;
		}
		const attempted = (binding: CheckpointBinding, sha256: string, target = destination) => {
			const key = bindingId(binding) + ":" + sha256;
			return attempts[key]?.status === "succeeded" || attempts[key + ":" + hash(target)]?.status === "failed";
		};
		let inspectedChanged = false;
		const candidates: Candidate[] = [];
		const visited = new Set<string>();
		for (const directory of directories) {
			let names: string[];
			try { names = await readdir(directory); } catch { continue; }
			for (const name of names) {
				const match = filename.exec(name);
				if (!match || !bindings.some(binding => binding.inputFingerprint.startsWith(match[1]))) continue;
				const zip = join(directory, name);
				if (visited.has(zip)) continue;
				visited.add(zip);
				try {
					const before = await lstat(zip);
					if (this.closed || generation !== this.generation) return;
					if (!before.isFile() || before.nlink !== 1 || before.size < 1) continue;
					const signature = fileSignature(before);
					if (this.observed.get(zip) !== signature) { this.observed.set(zip, signature); this.refresh(); continue; }
					const cached = this.inspected.get(zip);
					if (cached?.signature === signature) {
						const matches = bindings.filter(binding => binding.inputFingerprint === cached.result?.fingerprint);
						if (cached.result && matches.length === 1 && !attempted(matches[0], cached.result.sha256))
							candidates.push({...cached.result, zip, binding:matches[0]});
						continue;
					}
					const sha = createHash("sha256");
					for await (const chunk of createReadStream(zip)) {
						if (this.closed || generation !== this.generation) return;
						sha.update(chunk);
					}
					const after = await lstat(zip);
					if (this.closed || generation !== this.generation) return;
					if (signature !== fileSignature(after)) { this.refresh(); continue; }
					const sha256 = sha.digest("hex");
					this.inspected.set(zip, {signature});
					inspectedChanged = true;
					const {stdout} = await exec("/usr/bin/unzip", ["-p", zip, "checkpoint-manifest.json"], {encoding:"utf8", maxBuffer:1024 * 1024, timeout:10000});
					const complete = await lstat(zip);
					if (this.closed || generation !== this.generation) return;
					if (signature !== fileSignature(complete)) { this.inspected.delete(zip); this.refresh(); continue; }
					const meta = JSON.parse(stdout) as {format?:string; inputFingerprint?:string; latestTime?:string};
					const iteration = Number(meta.latestTime);
					if (meta.format !== "thermal-review-checkpoint-v1" || typeof meta.inputFingerprint !== "string" || !digest.test(meta.inputFingerprint) ||
						!Number.isFinite(iteration) || iteration < 0 || !/^[0-9]+(?:\.[0-9]+)?$/.test(String(meta.latestTime))) continue;
					this.inspected.set(zip, {signature, result:{fingerprint:meta.inputFingerprint, sha256, iteration}});
					const matches = bindings.filter(binding => binding.inputFingerprint === meta.inputFingerprint);
					if (matches.length !== 1 || attempted(matches[0], sha256)) continue;
					candidates.push({zip, binding:matches[0], fingerprint:meta.inputFingerprint, sha256, iteration});
				} catch { /* A partial download is reconsidered when its bytes change. */ }
			}
		}
		if (inspectedChanged && !this.closed && generation === this.generation)
			writeWorkflowRecord(inspectedFile, {version:1, files:Object.fromEntries(this.inspected)});
		candidates.sort((a, b) => a.iteration - b.iteration || a.zip.localeCompare(b.zip));
		for (const candidate of candidates) {
			if (this.closed || generation !== this.generation) return;
			const target = cloudReturnLocation(project).destination;
			const key = bindingId(candidate.binding) + ":" + candidate.sha256;
			if (attempted(candidate.binding, candidate.sha256, target)) continue;
			let status: Attempt["status"] = "succeeded";
			try { await this.callback(project, candidate.binding, candidate.zip, candidate.sha256); }
			catch { status = "failed"; /* Host owns the user-visible import error. */ }
			// Pending work remains retryable after shutdown; only settled live callbacks become durable attempts.
			if (this.closed || generation !== this.generation) return;
			const attempt = {fingerprint:candidate.fingerprint, sha256:candidate.sha256, iteration:candidate.iteration, status};
			if (status === "succeeded") attempts[key] = attempt;
			else attempts[key + ":" + hash(target)] = {...attempt, destination:target};
			writeWorkflowRecord(attemptsFile, {version:2, attempts});
		}
	}
}
