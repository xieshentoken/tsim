import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { RESIDENT_MESH_RECEIPT_MAX_BYTES, RESIDENT_MESH_RECEIPT_NAME } from "../../../engine/cloud-handoff/resident-contract.ts";
import { colabCpuLabel, type ColabCpuShape } from "../../shared/colab-runtime.ts";
import { CLOUD_MPI_TRIAL_MAX_BYTES, CLOUD_MPI_TRIAL_RECEIPT } from "../../shared/cloud-mpi.ts";
import { inspectColabMpiCapacity } from "./colab-runtime.ts";
import { CLOUD_JOB_PREVIEW_MAX_BYTES, type CloudJobTransfer } from "../../shared/cloud-job.ts";
import { CloudJobBackendIssue, CloudJobReturnIssue, diagnosticCodes, type CloudJobBackend, type CloudJobBinding, type CloudJobRemote } from "../simulation-workflow/cloud-job-backend.ts";
import { readCloudPreviewArtifact } from "../simulation-workflow/cloud-job-preview.ts";
import { ColabCli, checkedColabSelector, colabExecutable, type ColabSelector } from "./colab-cli.ts";
import type { ColabDownloadExperiment } from "./colab-download-stream.ts";
import { rpc, type WireJob } from "./colab-supervisor.ts";
import { cachedChunk, checkedLayout, digestBuffer, existingReturn, inputFiles, partName, publishReturn, safeDirectory, sourceChunks, totalBytes, type TransferLayout } from "./transfer.ts";

export interface ColabCloudConfig extends ColabSelector {
	shape?: ColabCpuShape;
	limits: { maxCores: number; maxMemoryGiB: number };
}

type Progress = (value: CloudJobTransfer) => void;
interface Probe { boot: string; cores: number; memoryGiB: number }
const MAX_LAYOUT_BYTES = 8 * 1024 ** 2;
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_WALL_MINUTES = 120;
const MAX_CORES = 32;
const statuses = new Set(["queued", "running", "succeeded", "cancelled", "failed", "timed-out"]);
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

async function probe(cli: ColabCli, signal: AbortSignal, shape: ColabCpuShape = "standard"): Promise<Probe> {
	await cli.cpuRuntime(signal, shape);
	const value = await rpc(cli, "probe", signal) as Partial<Probe> | undefined;
	if (!value || (typeof value.boot !== "string" || !SHA.test(value.boot)) || !Number.isSafeInteger(value.cores) || value.cores! < 1 ||
		typeof value.memoryGiB !== "number" || !Number.isFinite(value.memoryGiB) || value.memoryGiB < 0.1 || value.memoryGiB > 1024) {
		throw new Error("The Colab runtime did not provide valid CPU, memory and boot identity.");
	}
	return { boot: value.boot!, cores: value.cores!, memoryGiB: value.memoryGiB };
}

function remoteStatus(value: unknown, id: string): CloudJobRemote {
	const row = value as Partial<CloudJobRemote> | undefined;
	if (!row || row.id !== id || !statuses.has(row.status ?? "") ||
		(row.elapsedSeconds !== undefined && (!Number.isSafeInteger(row.elapsedSeconds) || row.elapsedSeconds < 0))) {
		throw new Error("Colab returned a mismatched or invalid job status.");
	}
	return { id, status: row.status!, elapsedSeconds: row.elapsedSeconds,
		...(row.status === "failed" && row.diagnostic && diagnosticCodes.includes(row.diagnostic) && { diagnostic: row.diagnostic }) };
}

function remotePart(job: WireJob, direction: "upload" | "download", index: number): string {
	return remoteFile(job, `${direction}/${partName(index)}`);
}

function remoteFile(job: WireJob, path: string): string {
	return `/content/thermal-sim-cloud-v1-${job.destinationIdentity}/${job.id}/${path}`;
}

function checkedJob(job: CloudJobBinding, target: CloudJobBackend["target"], remoteId = job.jobId): WireJob {
	const req = job.request, resident = job.residentSource, trial = job.trial;
	if ((job.mode === "mpi-trial") !== (req.kind === "mpi-trial") ||
		(req.kind === "mpi-trial" ? !trial || trial.iterations !== req.iterations ||
			trial.attemptId !== req.attemptId || trial.ranks.join(",") !== req.ranks.join(",") : trial !== undefined))
		throw new Error("The Colab MPI trial differs from its approved comparison.");
	if (job.mode === "resident-solve"
		? !resident || !UUID.test(resident.meshJobId) || resident.meshJobId === job.jobId || !SHA.test(resident.receiptSha256)
		: resident !== undefined) throw new Error("The retained mesh reference is invalid.");
	if (!UUID.test(job.jobId) || job.jobId !== remoteId || !UUID.test(job.exportId) ||
		!SHA.test(job.inputFingerprint) || !SHA.test(job.destinationIdentity) || req.targetId !== target.id ||
		!Number.isSafeInteger(req.cores) || req.cores < 1 || req.cores > MAX_CORES ||
		!Number.isFinite(req.memoryGiB) || req.memoryGiB < 0.1 || req.memoryGiB > 1024 ||
		!Number.isSafeInteger(req.wallMinutes) || req.wallMinutes < 1 || req.wallMinutes > target.maxWallMinutes) {
		throw new Error("The Colab job identity or approved resource limits are invalid.");
	}
	return { id: job.jobId, exportId: job.exportId, inputFingerprint: job.inputFingerprint, destinationIdentity: job.destinationIdentity,
		cores: req.cores, memoryGiB: req.memoryGiB, wallSeconds: req.wallMinutes * 60, ...(job.mode && { mode: job.mode }), ...(resident && { residentSource: resident }), ...(trial && { trial }) };
}

async function transferUp(cli: ColabCli, job: WireJob, root: string, signal: AbortSignal, progress: Progress): Promise<void> {
	const files = await inputFiles(root, job.exportId, job.inputFingerprint, job.mode);
	const layout: TransferLayout = { files, chunks: [] };
	for await (const chunk of sourceChunks(root, files, signal)) layout.chunks.push({ bytes: chunk.length, sha256: digestBuffer(chunk) });
	const raw = await rpc(cli, "plan", signal, job, layout);
	if (!Array.isArray(raw) || raw.some(index => !Number.isSafeInteger(index) || index < 0 || index >= layout.chunks.length) ||
		new Set(raw).size !== raw.length) throw new Error("Colab returned an invalid upload checkpoint.");
	const missing = new Set<number>(raw), size = totalBytes(layout.chunks);
	let transferred = size - [...missing].reduce((bytes, index) => bytes + layout.chunks[index].bytes, 0);
	progress({ bytes: transferred, totalBytes: size });
	if (missing.size) {
		const dir = await mkdtemp(join(tmpdir(), "thermal-colab-upload-"));
		try {
			const local = join(dir, "chunk.bin");
			let index = 0;
			for await (const chunk of sourceChunks(root, files, signal)) {
				const number = index++;
				if (!missing.has(number)) continue;
				const expected = layout.chunks[number];
				if (chunk.length !== expected.bytes || digestBuffer(chunk) !== expected.sha256) throw new Error("The frozen cloud input changed during upload.");
				await writeFile(local, chunk, { mode: 0o600, signal });
				await cli.run(["upload", "-s", cli.selector.session, local, remotePart(job, "upload", number)], signal);
				transferred += chunk.length;
				progress({ bytes: transferred, totalBytes: size });
			}
		} finally { await rm(dir, { recursive: true, force: true }); }
	}
	await rpc(cli, "assemble", signal, job, layout);
}

function parseJson(text: string): unknown {
	try { return JSON.parse(text); } catch { throw new Error("Invalid Colab job data."); }
}

interface LocalCheckpoint { job?: unknown; layout?: unknown }

async function readCheckpoint(file: string): Promise<LocalCheckpoint | undefined> {
	try {
		const info = await lstat(file);
		if (!info.isFile() || info.nlink !== 1 || info.size > MAX_LAYOUT_BYTES) return {};
		const text = await readFile(file, "utf8");
		try {
			const saved = parseJson(text);
			return saved && typeof saved === "object" ? saved as LocalCheckpoint : {};
		} catch { return {}; }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function checkpointLayout(saved: LocalCheckpoint | undefined, job: WireJob): TransferLayout | undefined {
	if (!saved || !Object.hasOwn(saved, "job")) return undefined;
	if (JSON.stringify(saved.job) !== JSON.stringify(job)) throw new Error("The local Colab transfer cache belongs to a different job.");
	try { return checkedLayout(saved.layout); } catch { return undefined; }
}

async function localReturnState(path: string, layout: TransferLayout, signal: AbortSignal): Promise<"complete" | "missing" | "corrupt"> {
	try {
		return await existingReturn(path, layout, signal) ? "complete" : "missing";
	} catch (error) {
		signal.throwIfAborted();
		const code = (error as NodeJS.ErrnoException).code;
		if (code && !["ENOENT", "ENOTDIR", "ELOOP"].includes(code)) throw error;
		return "corrupt";
	}
}

async function saveCheckpoint(path: string, cache: string, job: WireJob, layout: TransferLayout, previous: LocalCheckpoint | undefined): Promise<void> {
	const stage = join(cache, ".layout-" + randomUUID());
	try {
		await writeFile(stage, JSON.stringify({ job, layout }), { flag: "wx", mode: 0o600, flush: true });
		if (previous) await rename(path, path + ".rejected-" + randomUUID());
		await rename(stage, path);
	} finally { await rm(stage, { force: true }); }
}

async function transferPreview(cli: ColabCli, job: WireJob, signal: AbortSignal): Promise<unknown> {
	const descriptor = await rpc(cli, "preview", signal, job) as { bytes?: unknown; sha256?: unknown } | null;
	if (descriptor === null) throw new CloudJobBackendIssue("This cloud job did not publish a temperature preview. Its full result can still be retrieved.");
	if (!descriptor || typeof descriptor.bytes !== "number" || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 1 ||
		descriptor.bytes > CLOUD_JOB_PREVIEW_MAX_BYTES || typeof descriptor.sha256 !== "string" || !SHA.test(descriptor.sha256))
		throw new Error("Colab returned an invalid temperature preview descriptor.");
	const directory = await realpath(await mkdtemp(join(tmpdir(), "thermal-colab-preview-")));
	const local = join(directory, "temperature-preview.json");
	try {
		await cli.run(["download", "-s", cli.selector.session, remoteFile(job, "temperature-preview.json"), local], signal);
		signal.throwIfAborted();
		const artifact = readCloudPreviewArtifact(local);
		if (artifact.size !== descriptor.bytes || artifact.hash !== descriptor.sha256)
			throw new Error("The Colab temperature preview failed its size or SHA-256 check.");
		return artifact.value;
	} finally { await rm(directory, { recursive: true, force: true }); }
}

async function transferMeshReceipt(cli: ColabCli, job: WireJob, signal: AbortSignal): Promise<string> {
	const descriptor = await rpc(cli, "mesh-receipt", signal, job) as { bytes?: number; sha256?: string } | null;
	if (job.mode !== "resident-mesh" || !descriptor || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes! < 1 ||
		descriptor.bytes! > RESIDENT_MESH_RECEIPT_MAX_BYTES || typeof descriptor.sha256 !== "string" || !SHA.test(descriptor.sha256)) {
		throw new Error("Colab returned an invalid retained mesh receipt descriptor.");
	}
	const directory = await realpath(await mkdtemp(join(tmpdir(), "thermal-colab-mesh-receipt-")));
	const local = join(directory, RESIDENT_MESH_RECEIPT_NAME);
	try {
		await cli.run(["download", "-s", cli.selector.session, remoteFile(job, RESIDENT_MESH_RECEIPT_NAME), local], signal);
		const raw = await cachedChunk(directory, RESIDENT_MESH_RECEIPT_NAME, { bytes: descriptor.bytes!, sha256: descriptor.sha256 });
		if (!raw) throw new Error("The retained mesh receipt failed the size or SHA-256 check.");
		return new TextDecoder("utf-8", { fatal: true }).decode(raw);
	} finally { await rm(directory, { recursive: true }); }
}

async function transferMpiTrial(cli: ColabCli, job: WireJob, signal: AbortSignal): Promise<string> {
	const descriptor = await rpc(cli, "mpi-receipt", signal, job) as { bytes?: number; sha256?: string } | null;
	if (job.mode !== "mpi-trial" || !descriptor || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes! < 1 ||
		descriptor.bytes! > CLOUD_MPI_TRIAL_MAX_BYTES || typeof descriptor.sha256 !== "string" || !SHA.test(descriptor.sha256))
		throw new Error("Colab returned an invalid MPI trial receipt descriptor.");
	const directory = await realpath(await mkdtemp(join(tmpdir(), "thermal-colab-mpi-receipt-")));
	try {
		const local = join(directory, CLOUD_MPI_TRIAL_RECEIPT);
		await cli.run(["download", "-s", cli.selector.session, remoteFile(job, CLOUD_MPI_TRIAL_RECEIPT), local], signal);
		signal.throwIfAborted();
		const bytes = await cachedChunk(directory, CLOUD_MPI_TRIAL_RECEIPT, { bytes: descriptor.bytes!, sha256: descriptor.sha256 });
		if (!bytes) throw new Error("The Colab MPI trial receipt failed its size or SHA-256 check.");
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} finally { await rm(directory, { recursive: true, force: true }); }
}

function checkResultManifest(layout: TransferLayout, expectedHash: string | undefined): void {
	const manifest = layout.files.find(file => file.path === "result-manifest.json");
	if (!manifest) throw new CloudJobReturnIssue("The Colab return has no result manifest.");
	if (expectedHash && manifest.sha256 !== expectedHash)
		throw new CloudJobReturnIssue("The full result differs from this job's temperature preview. Check the original result before retrying.");
}

async function resultLayout(cli: ColabCli, job: WireJob, signal: AbortSignal): Promise<TransferLayout> {
	const deadline = performance.now() + 60 * 60_000;
	for (;;) {
		const value = await rpc(cli, "result", signal, job);
		if (!(value && typeof value === "object" && (value as { preparing?: unknown }).preparing === true)) {
			try { return checkedLayout(value); }
			catch (error) { throw new CloudJobReturnIssue("The Colab result has an invalid transfer layout.", { cause: error }); }
		}
		if (performance.now() >= deadline)
			throw new CloudJobReturnIssue("Colab is still preparing this job’s full result for download. Retrieve the same job again later.");
		await setTimeout(2_000, undefined, { signal });
	}
}

async function transferDown(cli: ColabCli, job: WireJob, returnDir: string, signal: AbortSignal, progress: Progress,
	expectedResultManifest?: string, experiment?: ColabDownloadExperiment): Promise<void> {
	const parent = await realpath(dirname(returnDir));
	const path = join(parent, basename(returnDir)), cache = path + ".chunks-" + job.id;
	await mkdir(cache, { mode: 0o700, recursive: true });
	await safeDirectory(cache);
	const cacheManifest = join(cache, "layout.json");
	const checkpoint = await readCheckpoint(cacheManifest);
	const savedLayout = checkpointLayout(checkpoint, job);
	if (savedLayout) checkResultManifest(savedLayout, expectedResultManifest);
	// A complete local copy is recoverable even when the temporary Colab VM has been released.
	if (savedLayout && await localReturnState(path, savedLayout, signal) === "complete") {
		const bytes = totalBytes(savedLayout.chunks);
		progress({ bytes, totalBytes: bytes });
		return;
	}
	const layout = await resultLayout(cli, job, signal);
	checkResultManifest(layout, expectedResultManifest);
	if (savedLayout && JSON.stringify(savedLayout) !== JSON.stringify(layout)) {
		throw new CloudJobReturnIssue("The Colab return changed after this job's first download attempt.");
	}
	const state = await localReturnState(path, layout, signal);
	signal.throwIfAborted();
	if (!savedLayout) await saveCheckpoint(cacheManifest, cache, job, layout, checkpoint);
	const size = totalBytes(layout.chunks);
	if (state !== "complete") {
		const verified = new Set<number>();
		let transferred = 0;
		for (const [index, expected] of layout.chunks.entries()) {
			signal.throwIfAborted();
			if (!(await cachedChunk(cache, partName(index), expected))) continue;
			verified.add(index);
			transferred += expected.bytes;
		}
		const capacity = await statfs(cache, { bigint: true });
		if (capacity.bavail * capacity.bsize < BigInt(size * 2 - transferred))
			throw new CloudJobReturnIssue("There is not enough local disk space for the missing chunks and complete result. Free space and retrieve this job again.");
		// Preserve damaged local evidence before replacing it with the bound remote result.
		if (state === "corrupt") await rename(path, path + ".rejected-" + randomUUID());
		progress({ bytes: transferred, totalBytes: size });
		if (experiment === "ssh-stream" && verified.size < layout.chunks.length) {
			const missing = [...layout.chunks.keys()].filter(index => !verified.has(index));
			const streamed = await cli.downloadResultStream({ job, layout, missing, cache }, signal, index => {
				verified.add(index);
				transferred += layout.chunks[index].bytes;
				progress({ bytes: transferred, totalBytes: size });
			});
			if (!streamed) {
				// SSH may be unavailable because the named session changed between commands.
				const fallbackLayout = await resultLayout(cli, job, signal);
				if (JSON.stringify(fallbackLayout) !== JSON.stringify(layout)) {
					throw new CloudJobReturnIssue("The Colab return changed before the fallback download.");
				}
			}
		}
		for (const [index, expected] of layout.chunks.entries()) {
			if (verified.has(index)) continue;
			const name = partName(index), partial = name + ".partial";
			const local = join(cache, partial);
			await rm(local, { force: true });
			try {
				await cli.run(["download", "-s", cli.selector.session, remotePart(job, "download", index), local], signal);
				if (!(await cachedChunk(cache, partial, expected))) throw new CloudJobReturnIssue("A downloaded Colab chunk failed the size or SHA-256 check.");
				await rename(local, join(cache, name));
			} finally { await rm(local, { force: true }); }
			transferred += expected.bytes;
			progress({ bytes: transferred, totalBytes: size });
		}
		await publishReturn(path, cache, layout, signal);
	}
	// Keep the small job-bound layout so a completed directory can be reused locally after a restart.
	for (const index of layout.chunks.keys()) await rm(join(cache, partName(index)), { force: true });
	progress({ bytes: size, totalBytes: size });
}

async function cancelRemote(cli: ColabCli, job: WireJob, signal: AbortSignal, op: "cancel" | "cancel-unconfirmed"): Promise<CloudJobRemote | undefined> {
	const reply = await rpc(cli, op, signal, job);
	if (reply === null) return undefined;
	let row = remoteStatus(reply, job.id);
	for (let attempt = 0; attempt < 4 && (row.status === "queued" || row.status === "running"); attempt++) {
		await setTimeout(600, undefined, { signal });
		row = remoteStatus(await rpc(cli, "query", signal, job), job.id);
	}
	return row;
}

export function colabLimits(cores: number, memoryGiB: number): ColabCloudConfig["limits"] {
	return { maxCores: Math.min(cores, MAX_CORES), maxMemoryGiB: Math.floor(memoryGiB * 10) / 10 };
}

/** Restore manually configured CLI metadata after restart without contacting Colab. */
export function createColabCloudBackend(config: ColabCloudConfig, experiment?: ColabDownloadExperiment): CloudJobBackend {
	const selector = checkedColabSelector(config);
	try { selector.cliPath = realpathSync(selector.cliPath); } catch { /* The saved canonical path still identifies an offline configuration. */ }
	const { maxCores, maxMemoryGiB } = config.limits;
	if (!Number.isSafeInteger(maxCores) || maxCores < 1 || maxCores > MAX_CORES ||
		!Number.isFinite(maxMemoryGiB) || maxMemoryGiB < 0.1 || maxMemoryGiB > 1024) throw new Error("Invalid saved Colab runtime limits.");
	const shape = config.shape ?? "standard";
	const provider = shape === "high-ram" ? "colab-high-ram-cpu" : "colab-standard-cpu";
	const identity = hash(JSON.stringify({ provider, ...selector }));
	const target = { id: "colab-" + identity.slice(0, 32), label: "Google Colab " + colabCpuLabel(shape) + " · " + selector.session, maxCores, maxMemoryGiB, maxWallMinutes: MAX_WALL_MINUTES, identity };
	const cli = new ColabCli(selector);
	return {
		target,
		identify: async signal => (await probe(cli, signal, shape)).boot,
		mpiCapacity: signal => inspectColabMpiCapacity(cli, signal, shape),
		downloadMpiTrial: (job, remoteId, signal) => transferMpiTrial(cli, checkedJob(job, target, remoteId), signal),
		accountUsage: signal => cli.accountUsage(signal),
		upload: (job, root, signal, progress) => transferUp(cli, checkedJob(job, target), root, signal, progress),
		submit: async (job, signal) => remoteStatus(await rpc(cli, "submit", signal, checkedJob(job, target)), job.jobId),
		resumeSubmission: async (job, signal) => {
			const reply = await rpc(cli, "resume", signal, checkedJob(job, target));
			return reply === null ? undefined : remoteStatus(reply, job.jobId);
		},
		query: async (job, remoteId, signal) => {
			const reply = await rpc(cli, "query", signal, checkedJob(job, target, remoteId ?? job.jobId));
			return reply === null ? undefined : remoteStatus(reply, job.jobId);
		},
		cancel: async (job, remoteId, signal) => {
			const row = await cancelRemote(cli, checkedJob(job, target, remoteId), signal, "cancel");
			if (!row) throw new Error("The bound job is missing on the Colab runtime.");
			return row;
		},
		cancelUnconfirmed: (job, signal) => cancelRemote(cli, checkedJob(job, target), signal, "cancel-unconfirmed"),
		downloadMeshReceipt: (job, remoteId, signal) => transferMeshReceipt(cli, checkedJob(job, target, remoteId), signal),
		downloadPreview: (job, remoteId, signal) => transferPreview(cli, checkedJob(job, target, remoteId), signal),
		download: (job, remoteId, returnDir, signal, progress, expectedResultManifest) =>
			transferDown(cli, checkedJob(job, target, remoteId), returnDir, signal, progress, expectedResultManifest, experiment),
	};
}

export async function connectColabCloudBackend(config: ColabSelector, signal = new AbortController().signal): Promise<CloudJobBackend> {
	const selector = checkedColabSelector(config);
	selector.cliPath = await colabExecutable(selector.cliPath);
	const cli = new ColabCli(selector);
	await cli.checkVersion(signal);
	const { cores, memoryGiB } = await probe(cli, signal);
	return createColabCloudBackend({ ...selector, limits: colabLimits(cores, memoryGiB) });
}
