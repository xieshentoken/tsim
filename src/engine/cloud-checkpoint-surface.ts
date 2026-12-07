/** Read-only independent review checkpoint → bounded native T surface. No solver or result adoption. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SurfaceBundle, SurfacePatch } from "./surfaces.ts";

export interface CheckpointConsumedFile { path: string; bytes: number; sha256: string; }
export interface CheckpointSurfaceProvenance {
	inputFingerprint: string;
	inputManifestSha256: string;
	archiveSha256: { grid: string; checkpoint: string };
	consumedFiles: { grid: CheckpointConsumedFile[]; checkpoint: CheckpointConsumedFile[] };
	formalResultAdoption: false;
	meshSha256: string;
	specSha256: string;
	sourceSha256: string;
	/** The v1 checkpoint contract does not supply independently verified convergence evidence. */
	converged: false;
	validationStatus: "independent-checkpoint";
	checkpointOrigin: {
		format: "thermal-review-checkpoint-v1";
		latestTime: string;
		absoluteEndTime?: string;
		deltaT?: string;
		fieldHistoryPolicy?: string;
		maxClosedComponentRelativeMassError?: number;
		declaredConverged?: boolean;
	};
	/** Actual timezone-qualified manifest timestamp, omitted when absent. */
	createdAt?: string;
}
export interface CheckpointSurfaceRegion {
	name: string;
	kind: "solid" | "fluid";
	cells: number;
	temperatureRangeC: [number, number];
	sampledFaces: number;
	patches: Array<{ name: string; nativeFaces: number; displayed: boolean; temperatureSource: "boundary-value" | "owner-cell" }>;
}
export interface CheckpointSurfaceResult {
	bundle: SurfaceBundle;
	provenance: CheckpointSurfaceProvenance;
	regions: CheckpointSurfaceRegion[];
	sampledFaces: number;
	totalFaces: number;
	warnings: string[];
	metrics: { wallTimeMs: number; peakRssBytes: number };
}
export interface CheckpointSurfaceOptions {
	gridArchivePath: string;
	checkpointArchivePath: string;
	/** Parent for a private temporary workspace, removed on success, cancellation and failure. */
	outputDir?: string;
	pythonExecutable?: string;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}
type Slice = { offset: number; length: number };
type RawPatch = Omit<SurfacePatch, "positionsMm" | "triangles" | "temperatureC"> & { positionsMm: Slice; triangles: Slice; temperatureC: Slice };
type RawResult = Omit<CheckpointSurfaceResult, "bundle"> & { schemaVersion: number; time: string; rangeC: [number, number]; patches: RawPatch[] };
const hash = /^[a-f0-9]{64}$/;
const word = /^[\w-]{1,128}$/;
const maximumBytes = 64 * 1024 ** 2;
function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function range(value: unknown): value is [number, number] {
	return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && value[0] <= value[1];
}

function readSurface(raw: RawResult, bytes: Buffer): CheckpointSurfaceResult {
	check(raw.schemaVersion === 1 && typeof raw.time === "string" && Number(raw.time) > 0 && Number.isFinite(Number(raw.time)) && range(raw.rangeC), "Invalid checkpoint surface identity or temperature range.");
	check(Number.isSafeInteger(raw.sampledFaces) && raw.sampledFaces > 0 && raw.sampledFaces <= 60_000 && Number.isSafeInteger(raw.totalFaces) && raw.totalFaces >= raw.sampledFaces, "Invalid native checkpoint sampling inventory.");
	check(Array.isArray(raw.regions) && raw.regions.length > 0 && raw.regions.length <= 64, "Invalid checkpoint regions.");
	const names = new Set<string>();
	for (const region of raw.regions) {
		check(word.test(region.name) && !names.has(region.name) && ["solid", "fluid"].includes(region.kind) && Number.isSafeInteger(region.cells) && region.cells > 0 && range(region.temperatureRangeC), "Invalid checkpoint native region summary.");
		check(Array.isArray(region.patches) && region.patches.length <= 1024 && region.patches.every(patch => word.test(patch.name) && Number.isSafeInteger(patch.nativeFaces) && patch.nativeFaces >= 0 && typeof patch.displayed === "boolean" && ["boundary-value", "owner-cell"].includes(patch.temperatureSource)), "Invalid checkpoint patch summary.");
		names.add(region.name);
	}
	const provenance = raw.provenance;
	check(provenance?.formalResultAdoption === false && hash.test(provenance.inputFingerprint) && hash.test(provenance.inputManifestSha256) && hash.test(provenance.archiveSha256?.grid) && hash.test(provenance.archiveSha256?.checkpoint), "Invalid checkpoint provenance.");
	check(hash.test(provenance.meshSha256) && hash.test(provenance.specSha256) && hash.test(provenance.sourceSha256) && provenance.converged === false && provenance.validationStatus === "independent-checkpoint" && provenance.checkpointOrigin?.format === "thermal-review-checkpoint-v1" && provenance.checkpointOrigin.latestTime === raw.time && (provenance.createdAt === undefined || Number.isFinite(Date.parse(provenance.createdAt))), "Invalid checkpoint project basis or origin.");
	for (const group of [provenance.consumedFiles?.grid, provenance.consumedFiles?.checkpoint]) {
		check(Array.isArray(group) && group.length > 0 && group.length <= 10000 && group.every(file => typeof file.path === "string" && !/[\\\0\r\n]/.test(file.path) && file.path.split("/").every(part => part && part !== "." && part !== "..") && Number.isSafeInteger(file.bytes) && file.bytes > 0 && hash.test(file.sha256)), "Invalid consumed checkpoint file provenance.");
	}
	check(Array.isArray(raw.warnings) && raw.warnings.length <= 16 && raw.warnings.every(note => typeof note === "string" && note.length < 2048), "Invalid checkpoint display warnings.");
	check(Number.isSafeInteger(raw.metrics?.wallTimeMs) && raw.metrics.wallTimeMs >= 0 && Number.isSafeInteger(raw.metrics.peakRssBytes) && raw.metrics.peakRssBytes > 0, "Invalid checkpoint worker resource measurements.");
	check(Array.isArray(raw.patches) && raw.patches.length > 0 && raw.patches.length <= 2048, "Invalid checkpoint surface patches.");
	const floats = (slice: Slice) => {
		check(Number.isSafeInteger(slice?.offset) && slice.offset >= 0 && slice.offset % 4 === 0 && Number.isSafeInteger(slice.length) && slice.length > 0 && slice.offset + slice.length * 4 <= bytes.length, "Invalid checkpoint surface array.");
		const result = new Float32Array(slice.length);
		for (let i = 0; i < result.length; i++) { result[i] = bytes.readFloatLE(slice.offset + i * 4); check(Number.isFinite(result[i]), "Nonfinite checkpoint surface value."); }
		return result;
	};
	const patches: SurfacePatch[] = raw.patches.map(patch => {
		check(names.has(patch.region) && word.test(patch.patch) && ["solid", "fluid"].includes(patch.regionKind) && ["boundary", "interface"].includes(patch.role), "Invalid native checkpoint surface patch.");
		const positionsMm = floats(patch.positionsMm), temperatureC = floats(patch.temperatureC);
		check(positionsMm.length === 3 * temperatureC.length && patch.triangles.length % 3 === 0, "Checkpoint coordinate and temperature coverage disagree.");
		// Validate the same slice bounds before reading unsigned triangle labels.
		floats(patch.triangles);
		const triangles = new Uint32Array(patch.triangles.length);
		for (let i = 0; i < triangles.length; i++) { triangles[i] = bytes.readUInt32LE(patch.triangles.offset + 4 * i); check(triangles[i] < temperatureC.length, "Checkpoint triangle references a missing temperature point."); }
		return { region: patch.region, regionKind: patch.regionKind, patch: patch.patch, role: patch.role,
			...(patch.neighbour && { neighbour: patch.neighbour }), positionsMm, triangles, temperatureC };
	});
	return { bundle: { time: raw.time, twoD: false, patches, rangeC: raw.rangeC, previewWarnings: raw.warnings }, provenance, regions: raw.regions,
		sampledFaces: raw.sampledFaces, totalFaces: raw.totalFaces, warnings: raw.warnings, metrics: raw.metrics };
}

/** Streaming ZIP post-processing in an isolated Python process keeps multi-million-cell arrays out of Electron. */
export async function buildCheckpointSurface(options: CheckpointSurfaceOptions): Promise<CheckpointSurfaceResult> {
	options.signal?.throwIfAborted();
	check(isAbsolute(options.gridArchivePath) && isAbsolute(options.checkpointArchivePath), "Checkpoint inputs must be absolute archive paths.");
	const archivePaths = [options.gridArchivePath, options.checkpointArchivePath];
	const archiveStats = await Promise.all(archivePaths.map(path => lstat(path)));
	check(archiveStats.every(stat => stat.isFile() && !stat.isSymbolicLink()), "Checkpoint inputs must be regular archive files.");
	const [gridPath, checkpointPath] = await Promise.all(archivePaths.map(path => realpath(path)));
	const here = dirname(fileURLToPath(import.meta.url));
	const source = join(here, "foam", "checkpoint_surface.py");
	const worker = existsSync(source) ? source : join(here, "checkpoint_surface.py");
	const workspace = await mkdtemp(join(options.outputDir ?? tmpdir(), "thermal-checkpoint-surface-"));
	try {
		await new Promise<void>((resolve, reject) => {
			const child = spawn(options.pythonExecutable ?? "python3", ["-I", "-B", worker, gridPath, checkpointPath, workspace], { stdio: ["ignore", "pipe", "pipe"] });
			let pending = "", stderr = "", error = "", timeout = false, killed: ReturnType<typeof setTimeout> | undefined;
			const stop = () => { child.kill("SIGTERM"); killed ??= setTimeout(() => child.kill("SIGKILL"), 2000); };
			const timer = setTimeout(() => { timeout = true; stop(); }, 10 * 60_000);
			options.signal?.addEventListener("abort", stop, { once: true });
			if (options.signal?.aborted) stop();
			child.stdout.on("data", (chunk: Buffer) => {
				pending += chunk.toString("utf8");
				if (pending.length > 64 * 1024) { error = "Checkpoint worker response exceeds limit."; stop(); return; }
				let index: number;
				while ((index = pending.indexOf("\n")) >= 0) {
					const line = pending.slice(0, index); pending = pending.slice(index + 1);
					try { const update = JSON.parse(line); if (typeof update.error === "string") error = update.error.slice(0, 4096); if (typeof update.progress === "string") options.onProgress?.(update.progress.slice(0, 512)); }
					catch (failure) { error = failure instanceof Error ? failure.message : "Invalid checkpoint worker response."; stop(); }
				}
			});
			child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
			let settled = false;
			const done = (failure?: Error) => { if (settled) return; settled = true; clearTimeout(timer); if (killed) clearTimeout(killed); options.signal?.removeEventListener("abort", stop); failure ? reject(failure) : resolve(); };
			child.once("error", failure => done(failure));
			child.once("close", code => {
				if (options.signal?.aborted) { done(options.signal.reason instanceof Error ? options.signal.reason : new Error("Checkpoint display cancelled.")); return; }
				if (timeout || code !== 0 || error) done(new Error(error || (timeout ? "Checkpoint surface generation timed out." : stderr || `Checkpoint surface worker exited ${code}.`)));
				else done();
			});
		});
		options.signal?.throwIfAborted();
		const metadataPath = join(workspace, "surface.json"), binaryPath = join(workspace, "surface.bin");
		const [metaStat, dataStat] = await Promise.all([lstat(metadataPath), lstat(binaryPath)]);
		check(metaStat.isFile() && metaStat.size <= 2 * 1024 ** 2 && dataStat.isFile() && dataStat.size <= maximumBytes, "Checkpoint surface output exceeds limits.");
		const [metadata, bytes] = await Promise.all([readFile(metadataPath, "utf8"), readFile(binaryPath)]);
		options.signal?.throwIfAborted();
		return readSurface(JSON.parse(metadata) as RawResult, bytes);
	} finally { await rm(workspace, { recursive: true, force: true }); }
}
