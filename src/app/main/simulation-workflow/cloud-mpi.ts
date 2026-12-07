import { z } from "zod";
import { recommendedCores } from "../../../engine/estimate.ts";
import { stable } from "../../../engine/export/snapshot.ts";
import { estimateCloudJobMemoryGiB } from "../../shared/cloud-capacity.ts";
import { CLOUD_MPI_TRIAL_MAX_BYTES, CLOUD_MPI_TRIAL_MAX_ITERATIONS, CLOUD_MPI_TRIAL_MAX_MINUTES,
	type CloudMpiCapacity, type CloudMpiMesh, type CloudMpiRecommendation } from "../../shared/cloud-mpi.ts";
import { readCloudPreviewArtifact } from "./cloud-job-preview.ts";
import { sha256 as sha256Trial, writeWorkflowRecord } from "./execution-store.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const integer = z.number().int().nonnegative();
const ranks = integer.min(1).max(32);
const memory = z.number().nonnegative().max(1024);
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/);
const measuredRegion = z.strictObject({ name, cells: integer.positive() });
const measuredRegions = z.array(measuredRegion).min(1).max(256).refine(rows => new Set(rows.map(row => row.name)).size === rows.length);
export const mpiMeshSchema = z.strictObject({
	meshSha256: digest, inputsSha256: digest, cells: integer.positive(), regions: measuredRegions.optional(),
}).refine(row => !row.regions || row.regions.reduce((total, region) => total + region.cells, 0) === row.cells);

export const mpiCapacitySchema = z.strictObject({
	destinationIdentity: digest, cores: integer.positive(), cpuQuotaCores: z.number().positive(),
	memoryAvailableGiB: memory, diskFreeBytes: integer,
}).refine(({ cores, cpuQuotaCores }) => cores === Math.max(1, Math.floor(cpuQuotaCores)));

export const mpiRecommendationSchema = z.strictObject({
	targetId: z.string(), attemptId: id, setupFingerprint: digest, mesh: mpiMeshSchema, capacity: mpiCapacitySchema,
	maxRanks: integer.max(32), recommendedRanks: ranks.optional(), memoryEstimateGiB: memory.optional(),
	reasons: z.array(z.string().min(1).max(240)).min(1).max(8),
});

export const mpiTrialRanksSchema = z.array(ranks).min(1).max(2).refine(list => list.every((rank, i) => !i || rank > list[i - 1]));
export const mpiTrialPlanSchema = z.strictObject({
	taskId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), attemptId: id, setupFingerprint: digest,
	meshSha256: digest, inputsSha256: digest, cells: integer.positive(),
	ranks: mpiTrialRanksSchema, iterations: integer.min(1).max(CLOUD_MPI_TRIAL_MAX_ITERATIONS),
});

const trialGroup = z.strictObject({
	ranks, iterations: integer.min(1).max(CLOUD_MPI_TRIAL_MAX_ITERATIONS), elapsedMs: integer.positive(),
	decompositionMs: integer, msPerIteration: z.number().positive(),
	peakSampledSolverTreeRssBytes: integer.positive().nullable(), rssSamples: integer, workCaseAllocatedBytes: integer.nullable(),
	solverLogSha256: digest,
}).refine(group => (group.ranks === 1) === (group.decompositionMs === 0) &&
	(group.rssSamples === 0) === (group.peakSampledSolverTreeRssBytes === null) &&
	Math.abs(group.msPerIteration - group.elapsedMs / group.iterations) < 1e-6);

const receiptSchema = z.strictObject({
	format: z.literal("thermal-cloud-mpi-trial-v1"), openfoam: z.literal("OpenCFD-v2512"),
	jobId: id, exportId: id, inputFingerprint: digest, trial: mpiTrialPlanSchema, capacity: mpiCapacitySchema,
	wallSeconds: integer.min(60).max(CLOUD_MPI_TRIAL_MAX_MINUTES * 60), memoryGiB: memory,
	groups: z.array(trialGroup).min(1).max(2),
});

export class CloudMpiUnsupported extends Error {}

export function acceptedMpiMesh(mesh: CloudMpiMesh, strict: unknown): CloudMpiMesh {
	const valid = mpiMeshSchema.safeParse(mesh);
	if (!valid.success) throw new Error("The local checked mesh has invalid regional cell counts.");
	// Older accepted meshes can lack measured counts. An inconsistent measured count is damaged evidence.
	if (strict === undefined || (Array.isArray(strict) && strict.some(row => row?.cells === undefined))) {
		return { ...valid.data, regions: undefined };
	}
	const actual = measuredRegions.safeParse(strict);
	const reported = valid.data.regions;
	if (!actual.success || !reported || actual.data.length !== reported.length ||
		!actual.data.every(row => reported.some(region => region.name === row.name && region.cells === row.cells)))
		throw new Error("The local strict mesh measurements disagree with the checked regional cell counts.");
	return { ...valid.data, regions: actual.data };
}

export function recommendCloudMpi(target: { id: string; maxCores: number; maxMemoryGiB: number }, attemptId: string,
	setupFingerprint: string, mesh: CloudMpiMesh, capacity: CloudMpiCapacity): CloudMpiRecommendation {
	const cpu = Math.min(target.maxCores, capacity.cores, 32);
	const ram = Math.min(target.maxMemoryGiB, capacity.memoryAvailableGiB);
	const smallest = mesh.regions?.reduce((min, region) => region.cells < min.cells ? region : min);
	const partitions = Math.min(cpu, smallest?.cells ?? cpu);
	let maxRanks = 0;
	for (let n = 1; n <= partitions && estimateCloudJobMemoryGiB("solve", mesh.cells, n) <= ram; n++) maxRanks = n;
	const reasons = [`Effective CPU entitlement is ${capacity.cpuQuotaCores.toFixed(2)} cores, with up to ${cpu} integer MPI ranks.`,
		`Available memory for this request is ${ram.toFixed(2)} GiB. The solver working set is estimated from accepted cells and rank count.`];
	if (!smallest) reasons.push("Measured per-region cell counts are unavailable. Use one rank as a conservative starting point.");
	else reasons.push(`Smallest checked region: ${smallest.name}, ${smallest.cells.toLocaleString("en")} cells. Recommendations aim for 1,000 cells per rank in the smallest region and 30,000 cells per rank overall.`);
	if (!maxRanks) reasons.push("The estimated working set for one rank exceeds available memory.");
	else if (maxRanks < partitions) reasons.push(`Available memory limits this request to ${maxRanks} ranks.`);
	if (partitions < cpu) reasons.push(`A region has only ${partitions} cells, which limits the maximum selectable ranks.`);
	const recommendedRanks = maxRanks > 0 ? smallest
		? Math.min(recommendedCores(mesh.cells, maxRanks), Math.max(1, Math.floor(smallest.cells / 1000))) : 1
		: undefined;
	return { targetId: target.id, attemptId, setupFingerprint, mesh, capacity, maxRanks, recommendedRanks,
		memoryEstimateGiB: recommendedRanks ? estimateCloudJobMemoryGiB("solve", mesh.cells, recommendedRanks) : undefined, reasons };
}

export function checkCloudMpiRequest(recommendation: CloudMpiRecommendation, cores: number, memoryGiB: number): void {
	if (cores > recommendation.maxRanks) throw new Error(`The selected runtime and checked mesh currently support at most ${recommendation.maxRanks} MPI ranks. Review the CPU, memory and per-region limits.`);
	const estimated = estimateCloudJobMemoryGiB("solve", recommendation.mesh.cells, cores);
	if (memoryGiB < estimated || memoryGiB > recommendation.capacity.memoryAvailableGiB)
		throw new Error(`Choose at least ${estimated.toFixed(2)} GiB and at most ${recommendation.capacity.memoryAvailableGiB.toFixed(2)} GiB of currently available Colab memory.`);
}

function checkedReceipt(value: unknown, expected: { id: string; exportId?: string; destinationIdentity?: string; inputFingerprint?: string;
	trial?: z.infer<typeof mpiTrialPlanSchema>; request: { wallMinutes: number; cores: number; memoryGiB: number } }) {
	const receipt = receiptSchema.parse(value);
	const { request } = expected;
	if (receipt.jobId !== expected.id || receipt.exportId !== expected.exportId ||
		receipt.inputFingerprint !== expected.inputFingerprint || receipt.capacity.destinationIdentity !== expected.destinationIdentity ||
		stable(receipt.trial) !== stable(expected.trial) || receipt.wallSeconds !== request.wallMinutes * 60 ||
		receipt.memoryGiB !== request.memoryGiB || receipt.capacity.cores < request.cores ||
		receipt.groups.length !== receipt.trial.ranks.length ||
		receipt.groups.some((group, i) => group.ranks !== receipt.trial.ranks[i] || group.iterations !== receipt.trial.iterations) ||
		receipt.groups.reduce((ms, group) => ms + group.elapsedMs + group.decompositionMs, 0) > receipt.wallSeconds * 1000)
		throw new Error("The trial metrics differ from the approved job, input, runtime, ranks or time limit.");
	return receipt;
}

type ReceiptBinding = Parameters<typeof checkedReceipt>[1];

export function loadMpiTrialReceipt(path: string, binding: ReceiptBinding, expectedSha256: string) {
	try {
		const artifact = readCloudPreviewArtifact(path, CLOUD_MPI_TRIAL_MAX_BYTES);
		if (artifact.hash === expectedSha256) return checkedReceipt(artifact.value, binding);
	} catch { /* Reconnect to re-verify the original remote job receipt. */ }
	return undefined;
}

export function publishMpiTrialReceipt(path: string, raw: unknown, binding: ReceiptBinding, expectedSha256?: string) {
	if (typeof raw !== "string" || !raw.length || Buffer.byteLength(raw) > CLOUD_MPI_TRIAL_MAX_BYTES)
		throw new Error("The MPI trial receipt exceeds the allowed size or is unavailable.");
	checkedReceipt(JSON.parse(raw), binding);
	const hash = sha256Trial(raw);
	if (expectedSha256 && expectedSha256 !== hash) throw new Error("The MPI trial receipt changed after verification.");
	writeWorkflowRecord(path, raw);
	return hash;
}
