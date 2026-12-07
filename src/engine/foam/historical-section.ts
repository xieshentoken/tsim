import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { HistoricalSectionMeasurement, HistoricalSectionRegion } from "../../app/shared/historical-section.ts";
import type { ViewBounds } from "../../app/shared/model-window.ts";
import type { MeshReport } from "../types.ts";

type SectionRegion = Pick<MeshReport["regions"][number], "name" | "kind" | "cells">;
type SectionRequest = Omit<import("../../app/shared/historical-section.ts").HistoricalSectionRequest, "identity">;
type WorkerRegion = Pick<HistoricalSectionRegion, "region" | "kind" | "areaMm2" | "planeOnNativePoints" | "ownership"> & { lengths: number[] };
type WorkerReply = { ready?: boolean; error?: string; bounds?: ViewBounds; regions?: WorkerRegion[]; measurement?: HistoricalSectionMeasurement };
type Pending = { resolve: (value: WorkerReply) => void; reject: (reason: unknown) => void };

const nativeFiles = ["points", "faces", "owner", "neighbour", "boundary"];
const inputMaxBytes = 1024 ** 3;
const outputMaxBytes = 64 * 1024 ** 2;
const controlMaxBytes = 4 * 1024 ** 2;
const maxCells = 4_000_000;
const maxRegions = 16;
const workerStartupMs = 90_000;
const workerRequestMs = 30_000;
const workerIdleMs = 120_000;

async function executable(path: string) {
	try { await access(path, constants.X_OK); return (await lstat(await realpath(path))).isFile(); }
	catch { return false; }
}

export async function sectionRuntime(purpose = "Mesh sections") {
	const override = process.env.THERMAL_SECTION_PVPYTHON;
	if (override) {
		if (isAbsolute(override) && await executable(override)) return override;
		throw new Error("THERMAL_SECTION_PVPYTHON must be the absolute path to an executable ParaView pvpython.");
	}
	const bundle = (directory: string) => join("/Applications", directory, "Contents/bin/pvpython");
	const installations = process.platform === "darwin" ? await readdir("/Applications").catch(() => []) : [];
	const candidates = [
		...installations.filter(name => /^ParaView(?:-[\d.]+)?\.app$/.test(name))
			.sort((a, b) => b.localeCompare(a, "en", { numeric: true })).map(bundle),
		...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(path => join(path, process.platform === "win32" ? "pvpython.exe" : "pvpython")),
	];
	for (const candidate of candidates) if (await executable(candidate)) return candidate;
	throw new Error(`${purpose} require ParaView with pvpython. Install ParaView or set THERMAL_SECTION_PVPYTHON to its executable.`);
}

function validateRegions(regions: readonly SectionRegion[]) {
	const seen = new Set<string>();
	let cells = 0;
	for (const region of regions) {
		if (!/^[\w-]{1,128}$/.test(region.name) || seen.has(region.name) || !["solid", "fluid"].includes(region.kind) ||
			!Number.isSafeInteger(region.cells) || region.cells <= 0) throw new Error("Invalid saved native mesh region inventory.");
		seen.add(region.name);
		cells += region.cells;
	}
	if (!regions.length || regions.length > maxRegions || cells > maxCells)
		throw new Error("The saved mesh exceeds the section capacity of four million native cells and sixteen regions.");
}

async function stageNativeFiles(caseDir: string, workspace: string, regions: readonly SectionRegion[], signal: AbortSignal) {
	const files = new Map<string, string>();
	let remaining = inputMaxBytes;
	for (const [index, region] of regions.entries()) {
		const folder = join(workspace, String(index), "constant", "polyMesh");
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "..", "..", "mesh.foam"), "");
		for (const name of nativeFiles) {
			signal.throwIfAborted();
			const path = join("constant", region.name, "polyMesh", name);
			const source = join(caseDir, path);
			const target = join(folder, name);
			if (await realpath(source) !== source || !(await lstat(source)).isFile())
				throw new Error(`The mesh input ${path} is linked or not a regular file.`);
			const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.size <= 0 || stat.size > remaining ||
					(name === "boundary" && stat.size > 2 * 1024 ** 2))
					throw new Error(`The mesh input ${path} exceeds the native section input budget or is empty.`);
				const stream = handle.createReadStream({ end: stat.size - 1, autoClose: false, highWaterMark: 256 * 1024 });
				const digest = createHash("sha256");
				let bytes = 0;
				const hashSnapshot = new Transform({
					transform(chunk: Buffer, _encoding, done) {
						bytes += chunk.length;
						digest.update(chunk);
						done(null, chunk);
					},
				});
				await pipeline(stream, hashSnapshot, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
				if (bytes !== stat.size) throw new Error(`The mesh input ${path} changed while preparing the section.`);
				files.set(path, digest.digest("hex"));
				remaining -= stat.size;
			} finally {
				await handle.close();
			}
		}
	}
	await writeFile(join(workspace, "manifest.json"), JSON.stringify(regions));
	return files;
}

class SectionWorker {
	private pending?: Pending;
	private buffer = Buffer.alloc(0);
	private stderr = "";
	private failed?: Error;
	private idle?: ReturnType<typeof setTimeout>;

	private readonly process: ChildProcessWithoutNullStreams;
	readonly workspace: string;
	readonly finished: Promise<void>;

	constructor(process: ChildProcessWithoutNullStreams, workspace: string) {
		this.process = process;
		this.workspace = workspace;
		process.stdout.on("data", (data: Buffer) => {
			if (!this.pending) return;
			if (this.buffer.length + data.length > controlMaxBytes) {
				this.stop(new Error("The native section worker exceeded its response budget."));
				return;
			}
			this.buffer = Buffer.concat([this.buffer, data]);
			const newline = this.buffer.indexOf(10);
			if (newline < 0) return;
			try {
				const reply = JSON.parse(this.buffer.subarray(0, newline).toString()) as WorkerReply;
				if (!reply || typeof reply !== "object" || Array.isArray(reply)) throw new Error("Invalid reply.");
				const pending = this.pending;
				this.buffer = Buffer.alloc(0);
				this.pending = undefined;
				if (reply.error) pending.reject(new Error(reply.error));
				else pending.resolve(reply);
			} catch {
				this.stop(new Error("The native section worker sent an invalid response."));
			}
		});
		process.stderr.on("data", (data: Buffer) => { this.stderr = (this.stderr + data.toString()).slice(-1600); });
		process.on("error", error => this.stop(new Error(`Could not launch ParaView pvpython: ${error.message}`)));
		process.stdin.on("error", () => this.stop(new Error("Could not send the section request to ParaView pvpython.")));
		this.finished = new Promise(resolve => process.once("close", code => {
			this.stop(new Error(`The ParaView section worker exited (${code ?? "signal"}).${this.stderr ? ` ${this.stderr.trim()}` : ""}`));
			void rm(workspace, { recursive: true, force: true }).catch(() => {}).finally(resolve);
		}));
	}

	stop(error = new Error("The cached native section worker was released.")) {
		if (this.failed) return;
		this.failed = error;
		clearTimeout(this.idle);
		this.pending?.reject(error);
		this.pending = undefined;
		this.process.kill("SIGKILL");
	}

	get available() { return !this.failed; }

	private async exchange(signal: AbortSignal, command?: SectionRequest) {
		signal.throwIfAborted();
		if (this.failed) throw this.failed;
		if (this.pending) throw new Error("The native section worker already has a request.");
		clearTimeout(this.idle);
		const stop = () => this.stop(new Error("The native section request was superseded."));
		const timeout = setTimeout(() => this.stop(new Error("The ParaView section worker timed out.")), command ? workerRequestMs : workerStartupMs);
		signal.addEventListener("abort", stop, { once: true });
		try {
			return await new Promise<WorkerReply>((resolve, reject) => {
				this.pending = { resolve, reject };
				if (command) this.process.stdin.write(`${JSON.stringify(command)}\n`);
			});
		} finally {
			clearTimeout(timeout);
			signal.removeEventListener("abort", stop);
			if (this.available) {
				this.idle = setTimeout(() => this.stop(), workerIdleMs);
				this.idle.unref();
			}
		}
	}

	async ready(signal: AbortSignal) {
		if (!(await this.exchange(signal)).ready) throw new Error("ParaView pvpython could not initialize a native mesh view.");
	}

	async run(request: SectionRequest, regions: readonly SectionRegion[], signal: AbortSignal) {
		const reply = await this.exchange(signal, request);
		if (!Array.isArray(reply.bounds) || reply.bounds.length !== 6 || reply.bounds.some(value => !Number.isFinite(value)))
			throw new Error("Invalid native section bounds.");
		if (request.measure && reply.measurement) return { bounds: reply.bounds, measurement: reply.measurement };
		if (request.measure || !Array.isArray(reply.regions) || reply.regions.length !== regions.length)
			throw new Error("The native section response is incomplete.");
		let remaining = outputMaxBytes;
		const loaded: HistoricalSectionRegion[] = [];
		for (const [index, row] of reply.regions.entries()) {
			const { lengths, ...metadata } = row;
			const expected = regions[index];
			if (metadata.region !== expected.name || metadata.kind !== expected.kind || !Number.isFinite(metadata.areaMm2) || metadata.areaMm2 < 0 ||
				!Array.isArray(lengths) || lengths.length !== 6 || lengths.some(n => !Number.isSafeInteger(n) || n < 0) ||
				lengths[0] % 3 || lengths[2] !== lengths[1] + 1 || lengths[4] % 3 || lengths[5] % 3)
				throw new Error("The native section response contains invalid region data.");
			const expectedBytes = 4 * lengths.reduce((sum, length) => sum + length, 0);
			const path = join(this.workspace, `section-${index}.bin`);
			if (expectedBytes > remaining || (await lstat(path)).size !== expectedBytes)
				throw new Error("The native section exceeded its display data budget.");
			remaining -= expectedBytes;
			const bytes = await readFile(path, { signal });
			if (bytes.byteLength !== expectedBytes) throw new Error("The native section output changed during reading.");
			let offset = bytes.byteOffset;
			const regionArrays = lengths.map((length, slot) => {
				const array = slot === 0 ? new Float32Array(bytes.buffer, offset, length) : new Uint32Array(bytes.buffer, offset, length);
				offset += 4 * length;
				return array;
			});
			const [positionsMm, cellIds, polygonOffsets, polygonIndices, triangles, lines] = regionArrays;
			loaded.push({ ...metadata, positionsMm: positionsMm as Float32Array, cellIds: cellIds as Uint32Array,
				polygonOffsets: polygonOffsets as Uint32Array, polygonIndices: polygonIndices as Uint32Array,
				triangles: triangles as Uint32Array, lines: lines as Uint32Array });
		}
		return { bounds: reply.bounds, regions: loaded };
	}
}

interface Source {
	caseDir: string;
	identity: string;
	report: MeshReport;
}

/** One worker holds one sealed Case and one current cut. Supersession cancels work in progress. */
export class HistoricalSectionReader {
	private active?: { caseDir: string; identity: string; worker: SectionWorker; files: ReadonlyMap<string, string> };

	close() {
		const current = this.active?.worker;
		this.active = undefined;
		current?.stop();
		return current?.finished;
	}

	async read(source: Source, request: SectionRequest, signal: AbortSignal,
		verify: (files: ReadonlyMap<string, string>) => Promise<void>) {
		validateRegions(source.report.regions);
		const existing = this.active;
		if (existing?.worker.available && existing.caseDir === source.caseDir && existing.identity === source.identity) {
			const response = await existing.worker.run(request, source.report.regions, signal);
			try { await verify(existing.files); }
			catch (error) { if (!signal.aborted) existing.worker.stop(); throw error; }
			return response;
		}
		await this.close();
		signal.throwIfAborted();
		const runtime = await sectionRuntime();
		const workspace = await realpath(await mkdtemp(join(tmpdir(), "thermal-mesh-section-")));
		let worker: SectionWorker | undefined;
		try {
			const files = await stageNativeFiles(source.caseDir, workspace, source.report.regions, signal);
			await verify(files);
			signal.throwIfAborted();
			const script = join(import.meta.dirname, "historical_section.py");
			const process = spawn(runtime, ["--disable-registry", "-B", script, workspace], {
				cwd: workspace,
				env: { PATH: globalThis.process.env.PATH, PYTHONNOUSERSITE: "1", VTK_SMP_MAX_THREADS: "4", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" },
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
			worker = new SectionWorker(process, workspace);
			await worker.ready(signal);
			signal.throwIfAborted();
			this.active = { caseDir: source.caseDir, identity: source.identity, worker, files };
			const response = await worker.run(request, source.report.regions, signal);
			try { await verify(files); }
			catch (error) { if (!signal.aborted) worker.stop(); throw error; }
			return response;
		} catch (error) {
			if (!worker) await rm(workspace, { recursive: true, force: true });
			else if (this.active?.worker !== worker) { worker.stop(); await worker.finished; }
			throw error;
		}
	}
}
