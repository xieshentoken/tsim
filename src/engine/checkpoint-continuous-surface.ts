import { spawn } from "node:child_process";
import { existsSync, type Stats } from "node:fs";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sectionRuntime } from "./foam/historical-section.ts";
import type { SurfaceBundle, SurfacePatch } from "./surfaces.ts";

export interface ContinuousCheckpointSurfaceOptions {
	gridArchivePath: string;
	checkpointArchivePath: string;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
	/** Parent for a private workspace, always removed after the child exits. */
	outputDir?: string;
}

export interface ContinuousCheckpointSurfaceResult {
	bundle: SurfaceBundle;
	nativeFaces: number;
	triangles: number;
	inputFingerprint: string;
	archiveSha256: { grid: string; checkpoint: string };
}

interface Slice { offset: number; length: number }
interface RawPatch {
	region: string; regionKind: "solid" | "fluid"; patch: string;
	role: "boundary" | "interface"; neighbour?: string;
	positionsMm: Slice; temperatureC: Slice; triangles: Slice;
}
interface RawSurface {
	schemaVersion: number; time: string; rangeC: [number, number]; patches: RawPatch[];
	nativeFaces: number; triangles: number; inputFingerprint: string;
	archiveSha256: { grid: string; checkpoint: string }; warnings: string[];
}

const maximumBytes = 160 * 1024 ** 2;
const maximumPoints = 5_000_000;
const maximumTriangles = 8_000_000;
const maximumNativeFaces = 10_000_000;
const maximumMetadataBytes = 2 * 1024 ** 2;
const digest = /^[a-f0-9]{64}$/;
const word = /^[A-Za-z0-9_-]{1,128}$/;
const maximumTemperatureC = 1e7 - 273.15;
const tolerance = (value: number) => Math.max(1e-4, Math.abs(value) * 2e-7);
const isWord = (value: unknown): value is string => typeof value === "string" && word.test(value);
const isDigest = (value: unknown): value is string => typeof value === "string" && digest.test(value);

function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function physical(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > -273.15 && value <= maximumTemperatureC + tolerance(maximumTemperatureC);
}

function readSurface(raw: RawSurface, bytes: Buffer): ContinuousCheckpointSurfaceResult {
	check(raw && raw.schemaVersion === 1 && typeof raw.time === "string" && raw.time.length <= 128 && /^[0-9]+(?:\.[0-9]+)?$/.test(raw.time) && Number(raw.time) > 0 && Number.isFinite(Number(raw.time)), "Invalid continuous checkpoint surface time.");
	check(Array.isArray(raw.rangeC) && raw.rangeC.length === 2 && raw.rangeC.every(physical) && raw.rangeC[0] <= raw.rangeC[1], "Invalid continuous checkpoint temperature range.");
	check(isDigest(raw.inputFingerprint) && isDigest(raw.archiveSha256?.grid) && isDigest(raw.archiveSha256?.checkpoint), "Invalid continuous checkpoint archive identity.");
	check(Number.isSafeInteger(raw.nativeFaces) && raw.nativeFaces > 0 && raw.nativeFaces <= maximumNativeFaces && Number.isSafeInteger(raw.triangles) && raw.triangles > 0 && raw.triangles <= maximumTriangles, "Continuous checkpoint surface exceeds its face or triangle budget.");
	check(Array.isArray(raw.warnings) && raw.warnings.length <= 32 && raw.warnings.every(note => typeof note === "string" && note.length <= 2048), "Invalid continuous checkpoint display warnings.");
	check(Array.isArray(raw.patches) && raw.patches.length > 0 && raw.patches.length <= 2048, "Invalid continuous checkpoint patch inventory.");
	const slices: Array<{start:number; end:number}> = [];
	const validateSlice = (slice: Slice) => {
		check(slice && Number.isSafeInteger(slice.offset) && slice.offset >= 0 && slice.offset % 4 === 0 && Number.isSafeInteger(slice.length) && slice.length > 0 &&
			slice.length <= maximumBytes / 4 && slice.offset <= bytes.length - slice.length * 4, "Invalid continuous checkpoint binary array bounds.");
		slices.push({start:slice.offset, end:slice.offset + slice.length * 4});
	};
	const seen = new Set<string>(), regions = new Map<string, string>();
	let points = 0, triangleCount = 0;
	for (const patch of raw.patches) {
		check(patch && isWord(patch.region) && isWord(patch.patch) && ["solid", "fluid"].includes(patch.regionKind) && ["boundary", "interface"].includes(patch.role) &&
			(patch.neighbour === undefined || isWord(patch.neighbour) && patch.neighbour !== patch.region), "Invalid continuous checkpoint patch identity.");
		const key = patch.region + "/" + patch.patch;
		check(!seen.has(key) && (!regions.has(patch.region) || regions.get(patch.region) === patch.regionKind), "Duplicate or conflicting continuous checkpoint patches.");
		seen.add(key); regions.set(patch.region, patch.regionKind);
		for (const slice of [patch.positionsMm, patch.temperatureC, patch.triangles]) validateSlice(slice);
		check(patch.positionsMm.length === patch.temperatureC.length * 3 && patch.triangles.length % 3 === 0, "Continuous checkpoint coordinates, temperatures and triangle coverage disagree.");
		points += patch.temperatureC.length; triangleCount += patch.triangles.length / 3;
		check(points <= maximumPoints && triangleCount <= maximumTriangles, "Continuous checkpoint surface exceeds its point or triangle budget.");
	}
	check(regions.size <= 64, "Continuous checkpoint surface exceeds its region budget.");
	check(triangleCount === raw.triangles, "Continuous checkpoint triangle inventory disagrees with its binary data.");
	slices.sort((a, b) => a.start - b.start);
	let end = 0;
	for (const slice of slices) { check(slice.start === end, "Continuous checkpoint arrays overlap or leave unlisted binary data."); end = slice.end; }
	check(end === bytes.length, "Continuous checkpoint binary data has unlisted trailing bytes.");
	let low = Infinity, high = -Infinity;
	const patches: SurfacePatch[] = raw.patches.map(patch => {
		const positionsMm = new Float32Array(patch.positionsMm.length), temperatureC = new Float32Array(patch.temperatureC.length), triangles = new Uint32Array(patch.triangles.length);
		for (let i = 0; i < positionsMm.length; i++) {
			positionsMm[i] = bytes.readFloatLE(patch.positionsMm.offset + i * 4);
			check(Number.isFinite(positionsMm[i]), "Nonfinite continuous checkpoint surface coordinate.");
		}
		for (let i = 0; i < temperatureC.length; i++) {
			temperatureC[i] = bytes.readFloatLE(patch.temperatureC.offset + i * 4);
			check(physical(temperatureC[i]), "Nonfinite or nonphysical continuous checkpoint surface temperature.");
			low = Math.min(low, temperatureC[i]); high = Math.max(high, temperatureC[i]);
		}
		for (let i = 0; i < triangles.length; i += 3) {
			for (let j = 0; j < 3; j++) { triangles[i+j] = bytes.readUInt32LE(patch.triangles.offset + (i+j) * 4); check(triangles[i+j] < temperatureC.length, "Continuous checkpoint triangle references a missing temperature point."); }
			check(triangles[i] !== triangles[i+1] && triangles[i] !== triangles[i+2] && triangles[i+1] !== triangles[i+2], "Continuous checkpoint triangle repeats a point index.");
		}
		return {region:patch.region, regionKind:patch.regionKind, patch:patch.patch, role:patch.role, ...(patch.neighbour && {neighbour:patch.neighbour}), positionsMm, temperatureC, triangles};
	});
	check(Math.abs(low - raw.rangeC[0]) <= tolerance(low) && Math.abs(high - raw.rangeC[1]) <= tolerance(high), "Continuous checkpoint colour range disagrees with its rendered temperatures.");
	return {bundle:{time:raw.time, twoD:false, patches, rangeC:raw.rangeC, previewWarnings:raw.warnings}, nativeFaces:raw.nativeFaces, triangles:raw.triangles,
		inputFingerprint:raw.inputFingerprint, archiveSha256:raw.archiveSha256};
}

async function archive(path: string, label: string) {
	check(isAbsolute(path), "Continuous checkpoint inputs must be absolute archive paths.");
	try {
		const info = await lstat(path);
		check(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 32 * 1024 ** 3, `The ${label} ZIP must be a nonempty regular archive of at most 32 GiB, without links.`);
		return {path:await realpath(path), info};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code) throw new Error(`The ${label} ZIP is missing or unreadable.`, {cause:error});
		throw error;
	}
}

const signature = (info: Stats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;

/** ParaView computes point temperatures in an isolated process; this function only validates and reads its bounded surface. */
export async function buildContinuousCheckpointSurface(options: ContinuousCheckpointSurfaceOptions): Promise<ContinuousCheckpointSurfaceResult> {
	options.signal?.throwIfAborted();
	const [grid, checkpoint] = await Promise.all([archive(options.gridArchivePath, "original grid"), archive(options.checkpointArchivePath, "checkpoint")]);
	const runtime = await sectionRuntime("Continuous checkpoint contours");
	options.signal?.throwIfAborted();
	const here = dirname(fileURLToPath(import.meta.url));
	const source = join(here, "foam", "checkpoint_continuous.py");
	const worker = existsSync(source) ? source : join(here, "checkpoint_continuous.py");
	check(existsSync(worker), "The continuous checkpoint worker is missing from this installation.");
	const workspace = await realpath(await mkdtemp(join(options.outputDir ?? tmpdir(), "thermal-checkpoint-continuous-")));
	try {
		await new Promise<void>((resolve, reject) => {
			const child = spawn(runtime, ["--disable-registry", "-B", worker, grid.path, checkpoint.path, workspace], {
				cwd:workspace, stdio:["ignore", "pipe", "pipe"], windowsHide:true,
				env:{PATH:process.env.PATH, PYTHONNOUSERSITE:"1", VTK_SMP_MAX_THREADS:"4", OPENBLAS_NUM_THREADS:"1", OMP_NUM_THREADS:"1"},
			});
			let pending = "", stderr = "", outputLength = 0, failure: Error | undefined;
			let escalation: ReturnType<typeof setTimeout> | undefined;
			const stop = () => { child.kill("SIGTERM"); escalation ??= setTimeout(() => child.kill("SIGKILL"), 2000); };
			const timeout = setTimeout(() => { failure = new Error("Continuous checkpoint surface generation timed out."); stop(); }, 10 * 60_000);
			const abort = () => { failure = options.signal?.reason instanceof Error ? options.signal.reason : new Error("Continuous checkpoint display cancelled."); stop(); };
			options.signal?.addEventListener("abort", abort, {once:true});
			if (options.signal?.aborted) abort();
			const line = (text: string) => {
				if (!text.trim() || failure) return;
				try {
					const update = JSON.parse(text);
					check(update && typeof update === "object" && !Array.isArray(update), "Invalid continuous checkpoint worker response.");
					if (typeof update.error === "string") throw new Error(update.error.slice(0,4096) || "The continuous checkpoint worker rejected these archives.");
					if (typeof update.progress === "string") options.onProgress?.(update.progress.slice(0,512));
				} catch (error) { failure = error instanceof Error ? error : new Error("Invalid continuous checkpoint worker response."); stop(); }
			};
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				if (failure) return;
				outputLength += chunk.length; pending += chunk;
				if (pending.length > 64 * 1024 || outputLength > 1024 ** 2) { failure = new Error("The continuous checkpoint worker exceeded its response budget."); stop(); return; }
				let index: number;
				while ((index = pending.indexOf("\n")) >= 0) { line(pending.slice(0,index)); pending = pending.slice(index+1); }
			});
			child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
			let settled = false;
			const done = (error?: Error) => {
				if (settled) return; settled = true;
				clearTimeout(timeout); if (escalation) clearTimeout(escalation);
				options.signal?.removeEventListener("abort", abort);
				error ? reject(error) : resolve();
			};
			child.once("error", error => done(new Error(`Could not launch ParaView for continuous checkpoint display: ${error.message}`, {cause:error})));
			child.once("close", code => {
				line(pending);
				if (options.signal?.aborted) { abort(); done(failure); }
				else if (failure) done(failure);
				else if (code !== 0) done(new Error(`Continuous checkpoint worker exited ${code ?? "after a signal"}.${stderr.trim() ? " " + stderr.trim() : ""}`));
				else done();
			});
		});
		options.signal?.throwIfAborted();
		for (const input of [grid, checkpoint]) check(signature(await lstat(input.path)) === signature(input.info), "A checkpoint archive changed while its continuous surface was being built.");
		const metadataPath = join(workspace, "surface.json"), binaryPath = join(workspace, "surface.bin");
		const [metadataInfo, binaryInfo] = await Promise.all([lstat(metadataPath), lstat(binaryPath)]).catch(error => {
			throw new Error("The continuous checkpoint worker did not publish complete surface metadata and binary data.", {cause:error});
		});
		check(metadataInfo.isFile() && metadataInfo.nlink === 1 && metadataInfo.size > 0 && metadataInfo.size <= maximumMetadataBytes && binaryInfo.isFile() && binaryInfo.nlink === 1 && binaryInfo.size > 0 && binaryInfo.size <= maximumBytes, "Continuous checkpoint output is linked, empty or exceeds its metadata/binary budget.");
		const [metadata, bytes] = await Promise.all([readFile(metadataPath, "utf8"), readFile(binaryPath)]);
		check(Buffer.byteLength(metadata) <= maximumMetadataBytes && bytes.length <= maximumBytes, "Continuous checkpoint output changed beyond its size budget.");
		options.signal?.throwIfAborted();
		let raw: RawSurface;
		try { raw = JSON.parse(metadata) as RawSurface; }
		catch (error) { throw new Error("The continuous checkpoint worker published invalid surface metadata.", {cause:error}); }
		return readSurface(raw, bytes);
	} finally { await rm(workspace, {recursive:true, force:true}); }
}
