import { analysisPlanSchema } from "../../../workflow/analysis-plan.ts";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { projectGeometryDirectory } from "../../../engine/cad/project-diagnostics.ts";
import { stable } from "../../../engine/export/snapshot.ts";
import { readNativeJson, sha256, writeWorkflowRecord } from "./execution-store.ts";
import { CLOUD_MPI_TRIAL_MAX_ITERATIONS, CLOUD_MPI_TRIAL_MAX_MINUTES } from "../../shared/cloud-mpi.ts";
import { diagnosticCodes } from "./cloud-job-backend.ts";
import { mpiRecommendationSchema, mpiTrialPlanSchema, mpiTrialRanksSchema } from "./cloud-mpi.ts";
import { CLOUD_JOB_MIN_MEMORY_GIB, type CloudJobView } from "../../shared/cloud-job.ts";

export const jobIdSchema = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const task = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const cores = z.number().int().min(1).max(4096);
const memory = z.number().min(CLOUD_JOB_MIN_MEMORY_GIB).max(65536);
const wall = z.number().int().min(1).max(24 * 60 * 7);
const bytes = z.number().int().nonnegative();
const currency = z.string().regex(/^[A-Z]{3}$/);
const timestamp = z.iso.datetime();

export const targetSchema = z.object({
	id: identifier, label: z.string().trim().min(1).max(180), maxCores: cores, maxMemoryGiB: memory, maxWallMinutes: wall,
	price: z.object({ currency, ratePerHour: z.number().nonnegative().max(1000000) }).optional(),
});
const resources = { targetId: identifier, cores, memoryGiB: memory, wallMinutes: wall };
export const requestSchema = z.union([
	z.strictObject({ ...resources, kind: z.literal("solve").optional(), attemptId: jobIdSchema }),
	z.strictObject({ ...resources, cores: z.literal(1), kind: z.literal("mesh"), revision: z.number().int().nonnegative(), specHash: digest,
		meshOption: z.strictObject({ identity: digest, optionId: identifier }).optional(), retainOnTarget: z.boolean().optional() }),
	z.strictObject({ ...resources, kind: z.literal("resident-solve"), meshJobId: jobIdSchema }),
	z.strictObject({ ...resources, kind: z.literal("mpi-trial"), attemptId: jobIdSchema, ranks: mpiTrialRanksSchema,
		wallMinutes: wall.max(CLOUD_MPI_TRIAL_MAX_MINUTES), iterations: z.number().int().min(1).max(CLOUD_MPI_TRIAL_MAX_ITERATIONS),
	}).refine(request => request.ranks.at(-1) === request.cores),
]);
export const approvalSchema = z.strictObject({ jobId: jobIdSchema, approvalDigest: digest });
export const accountUsageSchema = z.object({
	computeUnitsPerHour: z.number().nonnegative(), activeAssignments: z.number().int().nonnegative(), observedAt: timestamp,
});
export const progressSchema = z.object({ bytes, totalBytes: bytes }).refine(({ bytes, totalBytes }) => bytes <= totalBytes);
export const remoteSchema = z.object({
	id: identifier, status: z.enum(["queued", "running", "succeeded", "cancelled", "failed", "timed-out"]),
	elapsedSeconds: z.number().nonnegative().optional(),
	diagnostic: z.enum(diagnosticCodes).optional(),
});

const recordSchema = z.object({
	version: z.literal(1), taskId: task, id: jobIdSchema, request: requestSchema, fingerprint: digest, targetIdentity: identifier,
	status: z.enum(["preparing", "awaiting-approval", "uploading", "submission-unknown", "queued", "running", "succeeded", "cancelling",
		"failed", "cancelled", "timed-out", "downloading", "imported"]),
	offer: z.object({ target: targetSchema, cells: z.number().int().positive(), inputBytes: bytes, estimatedMemoryGiB: memory,
		estimatedCost: z.object({ currency, amount: z.number().nonnegative() }).optional(), accountUsage: accountUsageSchema.optional(), mpi: mpiRecommendationSchema.optional() }).optional(),
	approvalDigest: digest.optional(), approvedAt: timestamp.optional(), analysisPlan: analysisPlanSchema.nullable().optional(), exportId: jobIdSchema.optional(), inputFingerprint: digest.optional(),
	destinationIdentity: identifier.optional(), remoteJobId: identifier.optional(), cancelRequestedAt: timestamp.optional(),
	progress: progressSchema.optional(), elapsedSeconds: z.number().nonnegative().optional(), disconnected: z.boolean().optional(),
	returnNeedsRecheck: z.boolean().optional(),
	preview: z.object({ receiptHash: digest, resultManifestSha256: digest }).optional(),
	previewMessage: z.string().max(500).optional(),
	trial: mpiTrialPlanSchema.optional(),
	trialReceiptSha256: digest.optional(),
	meshAttemptId: jobIdSchema.optional(),
	residentMesh: z.strictObject({
		jobId: jobIdSchema, targetId: identifier, targetLabel: z.string().min(1).max(180), cells: z.number().int().positive(),
		receiptSha256: digest, specHash: digest, revision: z.number().int().nonnegative(),
		regions: z.array(z.strictObject({ name: identifier, cells: z.number().int().positive() })).min(1).max(256),
		meshFiles: z.number().int().positive().max(10000),
	}).optional(),
	runId: z.string().regex(/^[a-z0-9-]{1,100}@[0-9]{1,16}$/).optional(), updatedAt: timestamp, message: z.string().max(500),
});

export type CloudJobRecord = z.infer<typeof recordSchema>;

export function readCloudTargetIdentity(value: unknown): string {
	const result = identifier.safeParse(value);
	if (!result.success) throw new Error("The configured cloud destination has an invalid identity.");
	return result.data;
}

export function jobApprovalDigest(record: CloudJobRecord): string {
	const { taskId, id, request, offer, fingerprint, targetIdentity, destinationIdentity, exportId, inputFingerprint, residentMesh, trial } = record;
	return sha256(stable({ version: 1, taskId, id, request, offer, fingerprint, targetIdentity, destinationIdentity, exportId, inputFingerprint,
		residentMesh: request.kind === "resident-solve" ? residentMesh : undefined, trial }));
}

export function cloudJobView(record: CloudJobRecord): CloudJobView {
	const { id, request, status, offer, approvalDigest, remoteJobId, progress, elapsedSeconds, runId, meshAttemptId, residentMesh, disconnected, updatedAt, message } = record;
	return { id, request, status, offer, approvalDigest, remoteJobId, progress, elapsedSeconds, runId, meshAttemptId, residentMesh, disconnected, updatedAt, message };
}

function optionalRecord(path: string): unknown {
	try { return readNativeJson(path).value; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

const statesWithRemoteId = ["queued", "running", "succeeded", "failed", "timed-out", "downloading", "imported"];
const claimedStates = ["submission-unknown", "cancelling", ...statesWithRemoteId];

/** Each job owns its files and an append-only submission claim. Only one job is current in a task. */
export class CloudJobStore {
	private readonly projectDir: string;
	private readonly taskId: string;
	private readonly relativeRoot: string;
	private readonly slot: "job" | "mpi-trial";

	constructor(projectDir: string, taskId: string, slot: "job" | "mpi-trial" = "job") {
		if (!task.safeParse(taskId).success) throw new Error("Invalid cloud job task.");
		this.projectDir = realpathSync(projectDir);
		this.taskId = taskId;
		this.slot = slot;
		this.relativeRoot = `.thermal/simulation-workflow/${taskId}/cloud/jobs`;
	}

	read(): CloudJobRecord | undefined {
		const root = join(this.projectDir, this.relativeRoot);
		const pointer = optionalRecord(join(root, this.pointerFile()));
		if (pointer === undefined) return undefined;
		const current = z.object({ version: z.literal(1), id: jobIdSchema }).safeParse(pointer);
		if (!current.success) throw new Error("The current cloud job pointer is invalid.");
		return this.readJob(current.data.id);
	}

	readJob(id: string): CloudJobRecord {
		if (!jobIdSchema.safeParse(id).success) throw new Error("Invalid cloud job identifier.");
		const parsed = recordSchema.safeParse(optionalRecord(join(this.projectDir, this.relativeRoot, id, "job.json")));
		if (!parsed.success) throw new Error("The saved cloud job record is invalid.");
		const record = parsed.data;
		const prepared = [record.offer, record.approvalDigest, record.destinationIdentity, record.inputFingerprint, record.exportId];
		const resident = record.residentMesh;
		const mesh = record.request.kind === "mesh" && record.request;
		const trial = record.request.kind === "mpi-trial" && record.request;
		const plan = record.trial;
		if (record.taskId !== this.taskId || record.id !== id ||
			(prepared.some(Boolean) && !prepared.every(Boolean)) ||
			(!!trial !== (this.slot === "mpi-trial")) ||
			(trial ? !!record.offer !== !!plan || !!record.runId || !!record.preview || !!record.previewMessage ||
				["downloading", "imported"].includes(record.status) || !!record.trialReceiptSha256 && record.status !== "succeeded" ||
				!!plan && (plan.taskId !== record.taskId || plan.attemptId !== trial.attemptId || plan.setupFingerprint !== record.fingerprint ||
					plan.iterations !== trial.iterations || stable(plan.ranks) !== stable(trial.ranks) || !record.offer?.mpi?.mesh.regions ||
					plan.cells !== record.offer.cells || plan.meshSha256 !== record.offer.mpi.mesh.meshSha256 ||
					plan.inputsSha256 !== record.offer.mpi.mesh.inputsSha256)
				: !!plan || !!record.trialReceiptSha256) ||
			(record.offer?.mpi && (record.request.kind === "mesh" || record.request.kind === "resident-solve" ||
				record.offer.mpi.attemptId !== record.request.attemptId || record.offer.mpi.setupFingerprint !== record.fingerprint ||
				record.offer.mpi.targetId !== record.request.targetId || record.offer.mpi.capacity.destinationIdentity !== record.destinationIdentity ||
				record.offer.mpi.mesh.cells !== record.offer.cells)) ||
			(record.offer && (record.offer.target.id !== record.request.targetId || jobApprovalDigest(record) !== record.approvalDigest)) ||
			(record.status !== "preparing" && record.status !== "cancelled" && !record.offer) ||
			(statesWithRemoteId.includes(record.status) && !record.remoteJobId) ||
			((claimedStates.includes(record.status) || record.remoteJobId) && (!record.approvedAt || !this.claimed(record.id))) ||
			(record.status === "uploading" && !record.approvedAt) ||
			((record.preview || record.previewMessage) && (record.request.kind === "mesh" ||
				!["succeeded", "downloading", "imported"].includes(record.status))) ||
			(mesh ? !!record.runId || (mesh.retainOnTarget
				? !!record.meshAttemptId || (record.status === "imported") !== !!resident || !!resident &&
					(resident.jobId !== record.id || resident.revision !== mesh.revision || resident.specHash !== mesh.specHash)
				: !!resident || (record.status === "imported") !== !!record.meshAttemptId)
				: !!record.meshAttemptId || record.status === "imported" && !record.runId) ||
			(record.request.kind === "resident-solve"
				? !resident || resident.jobId !== record.request.meshJobId || resident.specHash !== record.fingerprint
				: !mesh && !!resident) ||
			!!resident && resident.targetId !== record.request.targetId) throw new Error("The saved cloud job does not match its task or approval.");
		return record;
	}

	directory(id: string): string {
		if (!jobIdSchema.safeParse(id).success) throw new Error("Invalid cloud job identifier.");
		return projectGeometryDirectory(this.projectDir, `${this.relativeRoot}/${id}`);
	}

	create(record: CloudJobRecord): CloudJobRecord {
		this.write(record);
		writeWorkflowRecord(join(this.projectDir, this.relativeRoot, this.pointerFile()), { version: 1, id: record.id });
		return record;
	}

	private pointerFile() { return this.slot === "job" ? "current.json" : "current-mpi-trial.json"; }

	write(record: CloudJobRecord): CloudJobRecord {
		writeWorkflowRecord(join(this.directory(record.id), "job.json"), record);
		return record;
	}

	claimed(id: string): boolean {
		const path = join(this.projectDir, this.relativeRoot, id, "submit.claim");
		try {
			if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("The cloud submission claim is invalid.");
			return true;
		} catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
	}

	claim(id: string): boolean {
		try { mkdirSync(join(this.directory(id), "submit.claim"), { mode: 0o700 }); return true; }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST" && this.claimed(id)) return false; throw error; }
	}
}
