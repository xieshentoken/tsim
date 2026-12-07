import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, renameSync } from "node:fs";
import { z } from "zod";
import { CLOUD_JOB_PREVIEW_MAX_BYTES, CLOUD_JOB_PREVIEW_MAX_POINTS, type CloudJobResultPreview } from "../../shared/cloud-job.ts";
import type { CloudJobRecord } from "./cloud-job-store.ts";
import { sha256, writeWorkflowRecord } from "./execution-store.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const kelvin = z.number().positive().max(1e7);
const coordinate = z.number().min(-1e9).max(1e9);
const previewSchema = z.strictObject({
	format: z.literal("thermal-cloud-temperature-preview-v1"),
	jobId: identifier,
	remoteJobId: identifier,
	taskId: identifier,
	attemptId: identifier,
	exportId: identifier,
	inputFingerprint: digest,
	destinationIdentity: identifier,
	resultManifestSha256: digest,
	data: z.strictObject({
		finalTime: z.string().regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/).max(32)
			.refine(value => Number.isFinite(Number(value)) && Number(value) > 0),
		cells: z.number().int().min(1).max(100_000_000),
		fullResultBytes: z.number().int().min(1).max(20 * 1024 ** 3),
		temperatureK: z.strictObject({ min: kelvin, max: kelvin, mean: kelvin }),
		samples: z.array(z.strictObject({
			region: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/),
			x: coordinate, y: coordinate, z: coordinate, temperatureK: kelvin,
		})).min(1).max(CLOUD_JOB_PREVIEW_MAX_POINTS),
	}),
});

/** Read a cache or downloaded artifact through a fixed-size buffer and reject any linked path. */
export function readCloudPreviewArtifact(path: string, maxBytes = CLOUD_JOB_PREVIEW_MAX_BYTES): { value: unknown; raw: string; hash: string; size: number } {
	if (realpathSync(path) !== path) throw new Error("The cloud result artifact is linked.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxBytes)
			throw new Error("The cloud result artifact exceeds the allowed size or is not a regular file.");
		const bytes = Buffer.alloc(info.size + 1);
		let end = 0;
		while (end < bytes.length) {
			const count = readSync(fd, bytes, end, bytes.length - end, null);
			if (!count) break;
			end += count;
		}
		if (end !== info.size) throw new Error("The cloud result artifact changed while reading it.");
		const body = bytes.subarray(0, end);
		const raw = body.toString("utf8");
		return { value: JSON.parse(raw), raw, hash: sha256(body), size: body.length };
	} finally { closeSync(fd); }
}

function checkedPreview(value: unknown, job: CloudJobRecord) {
	const preview = previewSchema.parse(value);
	const { data } = preview;
	const { min, max, mean } = data.temperatureK;
	if (job.request.kind === "mesh" || job.request.kind === "mpi-trial" || preview.jobId !== job.id || preview.remoteJobId !== job.remoteJobId || preview.taskId !== job.taskId ||
		preview.attemptId !== (job.request.kind === "resident-solve" ? job.request.meshJobId : job.request.attemptId) || preview.exportId !== job.exportId ||
		preview.destinationIdentity !== job.destinationIdentity || preview.inputFingerprint !== job.inputFingerprint ||
		data.cells !== job.offer?.cells || data.samples.length > data.cells || min > mean || mean > max ||
		data.samples.some(point => point.temperatureK < min || point.temperatureK > max) ||
		!data.samples.some(point => point.temperatureK === min) || !data.samples.some(point => point.temperatureK === max)) {
		throw new Error("The cloud temperature preview differs from the task, job, checked mesh or temperature bounds.");
	}
	return preview;
}

export function loadCloudJobPreview(path: string, job: CloudJobRecord): CloudJobResultPreview | undefined {
	if (!job.preview) return undefined;
	try {
		const { value, hash } = readCloudPreviewArtifact(path);
		if (hash !== job.preview.receiptHash) return undefined;
		const preview = checkedPreview(value, job);
		return preview.resultManifestSha256 === job.preview.resultManifestSha256 ? preview.data : undefined;
	} catch { return undefined; }
}

export function publishCloudJobPreview(path: string, value: unknown, job: CloudJobRecord): NonNullable<CloudJobRecord["preview"]> {
	const preview = checkedPreview(value, job);
	const serialized = JSON.stringify(preview);
	if (Buffer.byteLength(serialized) > CLOUD_JOB_PREVIEW_MAX_BYTES) throw new Error("The cloud temperature preview exceeds the allowed size.");
	const receiptHash = sha256(serialized);
	if (job.preview && (receiptHash !== job.preview.receiptHash || preview.resultManifestSha256 !== job.preview.resultManifestSha256))
		throw new Error("The cloud temperature preview changed after publication.");
	try { renameSync(path, path + ".rejected-" + randomUUID()); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	writeWorkflowRecord(path, preview);
	return { receiptHash, resultManifestSha256: preview.resultManifestSha256 };
}
