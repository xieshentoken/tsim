import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { estimateCloudJobMemoryGiB } from "../../shared/cloud-capacity.ts";
import { PlanStore } from "../../../workflow/analysis-plan.ts";
import { stable } from "../../../engine/export/snapshot.ts";
import { CLOUD_MPI_TRIAL_RECEIPT } from "../../shared/cloud-mpi.ts";
import { checkCloudMpiRequest, CloudMpiUnsupported, loadMpiTrialReceipt, mpiCapacitySchema, mpiMeshSchema, publishMpiTrialReceipt, recommendCloudMpi } from "./cloud-mpi.ts";
import type { CloudJobRequest, CloudJobTarget, CloudJobView } from "../../shared/cloud-job.ts";
import { cloudDigest } from "./cloud-files.ts";
import { CloudJobBackendIssue, CloudJobReturnIssue, mpiDiagnostics, type CloudJobBackend, type CloudJobBinding, type CloudJobRemote } from "./cloud-job-backend.ts";
import { loadCloudJobPreview, publishCloudJobPreview, readCloudPreviewArtifact } from "./cloud-job-preview.ts";
import { CloudJobStore, accountUsageSchema, approvalSchema, cloudJobView, jobApprovalDigest, jobIdSchema, progressSchema, readCloudTargetIdentity,
	remoteSchema, requestSchema, targetSchema, type CloudJobRecord } from "./cloud-job-store.ts";
import type { TaskSimulationExecution } from "./execution.ts";
import type { ExpectedResidentMesh } from "./cloud-mesh.ts";
import { sha256 as digestText, writeWorkflowRecord } from "./execution-store.ts";

export type CloudBackendFactory = (targetId?: string) => CloudJobBackend | undefined;
type Evidence = Pick<TaskSimulationExecution, "cloudJobPackage" | "checkCloudJobSource" | "importCloudJob"> & Partial<
	Pick<TaskSimulationExecution, "cloudMpiMesh" | "cloudMeshJobPackage" | "checkCloudMeshJobSource" | "cloudResidentJobPackage" |
		"checkCloudResidentSource" | "checkCloudResidentReceipt" | "importCloudResidentJob"> & {
		importCloudMeshJob(source: string, fingerprint: string, expected: import("./cloud-mesh.ts").ExpectedCloudMesh, signal: AbortSignal): Promise<string>;
	}>;
type ScopeCheck = () => void;

const terminal = ["cancelled", "failed", "timed-out", "imported"];
const beforeSubmit = ["preparing", "awaiting-approval", "uploading"];
const invalidPreview = "The saved temperature preview could not be verified. Reconnect to the same cloud job to recover it.";
const messages: Record<CloudJobRemote["status"], string> = {
	queued: "The cloud job is queued.",
	running: "The cloud solver is running.",
	succeeded: "The cloud result is ready to retrieve and verify in this task.",
	cancelled: "The destination confirmed cancellation of this job.",
	failed: "The cloud job failed. The destination retained its job evidence.",
	"timed-out": "The cloud job reached its approved time limit.",
};

function backendMessage(error: unknown, fallback: string): string {
	return error instanceof CloudJobBackendIssue ? error.message : fallback;
}

function binding(record: CloudJobRecord): CloudJobBinding {
	const { id, exportId, inputFingerprint, destinationIdentity, request, residentMesh, trial } = record;
	if (!exportId || !inputFingerprint || !destinationIdentity) throw new Error("The reviewed cloud package identity is unavailable.");
	if (request.kind === "resident-solve") {
		if (!residentMesh) throw new Error("The reviewed resident mesh identity is unavailable.");
		return { jobId: id, exportId, inputFingerprint, destinationIdentity, request, mode: "resident-solve",
			residentSource: { meshJobId: residentMesh.jobId, receiptSha256: residentMesh.receiptSha256 } };
	}
	if (request.kind === "mpi-trial") {
		if (!trial) throw new Error("The approved MPI comparison is unavailable.");
		return { jobId: id, exportId, inputFingerprint, destinationIdentity, request, mode: "mpi-trial", trial };
	}
	return { jobId: id, exportId, inputFingerprint, destinationIdentity, request,
		...(request.kind === "mesh" && { mode: request.retainOnTarget ? "resident-mesh" : "mesh" }) };
}

function meshReference(record: CloudJobRecord): ExpectedResidentMesh {
	const job = binding(record);
	if (record.request.kind !== "mesh" || !record.request.retainOnTarget)
		throw new Error("The original job is not a retained cloud mesh.");
	return { jobId: job.jobId, exportId: job.exportId, inputFingerprint: job.inputFingerprint, destinationIdentity: job.destinationIdentity,
		revision: record.request.revision, receiptSha256: record.residentMesh?.receiptSha256 };
}

function isProjectPathPresent(path: string): Promise<boolean> {
	return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return false;
	});
}

/** Local authority for one task's approved transfer, remote submission and verified return. */
export class TaskCloudJobs {
	private readonly store: CloudJobStore;
	private readonly taskId: string;
	private readonly planStore: PlanStore;
	private readonly evidence: Evidence;
	private readonly getBackend?: CloudBackendFactory;
	private pending?: { key: string; controller: AbortController; promise: Promise<CloudJobView> };
	private previewLoading?: string;
	private mpiObservation?: AbortController;
	private readonly slot: "job" | "mpi-trial";

	constructor(projectDir: string, taskId: string, evidence: Evidence, getBackend?: CloudBackendFactory, slot: "job" | "mpi-trial" = "job") {
		this.store = new CloudJobStore(projectDir, taskId, slot);
		this.slot = slot;
		this.taskId = taskId;
		this.planStore = new PlanStore(projectDir, taskId);
		this.evidence = evidence;
		this.getBackend = getBackend;
	}

	target(): CloudJobTarget | undefined {
		const backend = this.getBackend?.();
		return backend && targetSchema.parse(backend.target);
	}

	supportsMpi(): boolean { return !!this.getBackend?.()?.mpiCapacity; }

	async mpiRecommendation(targetId: string, attemptId: string, fingerprint: string, signal?: AbortSignal) {
		const backend = this.getBackend?.();
		if (!backend || backend.target.id !== targetId || !jobIdSchema.safeParse(attemptId).success)
			throw new Error("Choose the current Colab runtime and accepted mesh.");
		this.mpiObservation?.abort();
		const controller = this.mpiObservation = new AbortController();
		const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
		try {
			const recommendation = await this.observeMpi(backend, attemptId, fingerprint, active);
			if (!recommendation) throw new Error("The selected runtime does not provide MPI capacity observations.");
			active.throwIfAborted();
			return recommendation;
		} finally {
			if (this.mpiObservation === controller) this.mpiObservation = undefined;
		}
	}

	private async mpiMesh(backend: CloudJobBackend, attemptId: string, fingerprint: string, signal: AbortSignal, optional = false) {
		if (!backend.mpiCapacity || !this.evidence.cloudMpiMesh) return undefined;
		try {
			const evidence = await this.evidence.cloudMpiMesh(fingerprint, attemptId, signal);
			const checked = mpiMeshSchema.safeParse(evidence);
			if (!checked.success) throw new Error("The local checked mesh lacks valid MPI evidence.");
			return checked.data;
		} catch (error) {
			if (optional && error instanceof CloudMpiUnsupported) return undefined;
			throw error;
		}
	}

	private async mpiCapacity(backend: CloudJobBackend, signal: AbortSignal) {
		try { return mpiCapacitySchema.parse(await backend.mpiCapacity!(signal)); }
		catch (error) {
			signal.throwIfAborted();
			throw new CloudJobBackendIssue(backendMessage(error, "Could not read MPI capacity from the configured Colab runtime. Reconnect and check its readiness."), { cause: error });
		}
	}

	private async observeMpi(backend: CloudJobBackend, attemptId: string, fingerprint: string, signal: AbortSignal) {
		const mesh = await this.mpiMesh(backend, attemptId, fingerprint, signal);
		if (!mesh) return undefined;
		return recommendCloudMpi(backend.target, attemptId, fingerprint, mesh, await this.mpiCapacity(backend, signal));
	}

	private completed(record: CloudJobRecord): boolean {
		return terminal.includes(record.status) || record.request.kind === "mpi-trial" && record.status === "succeeded";
	}

	private trialPath(record: CloudJobRecord): string {
		return join(this.store.directory(record.id), CLOUD_MPI_TRIAL_RECEIPT);
	}

	private view(record: CloudJobRecord): CloudJobView {
		let canResumeSubmission = false;
		if (record.status === "submission-unknown" && !record.cancelRequestedAt) {
			try { canResumeSubmission = !!this.backend(record).resumeSubmission; }
			catch { /* The original configured destination is unavailable. */ }
		}
		const view = { ...cloudJobView(record), blocksLocalStart: this.blocks(record), canResumeSubmission };
		if (record.request.kind === "mpi-trial") {
			const receipt = record.trialReceiptSha256 && loadMpiTrialReceipt(this.trialPath(record), record, record.trialReceiptSha256);
			if (receipt) return { ...view, mpiTrialReceipt: receipt };
			if (record.trialReceiptSha256) return { ...view, message: "The saved MPI trial metrics could not be verified. Refresh the same trial to recover its receipt." };
			return view;
		}
		if (record.request.kind === "mesh" || !["succeeded", "downloading", "imported"].includes(record.status)) return view;
		const resultPreview = this.cachedPreview(record);
		if (resultPreview) return { ...view, resultPreview, previewStatus: "ready" };
		if (this.previewLoading === record.id) return { ...view, previewStatus: "loading" };
		const previewMessage = record.previewMessage ?? (record.preview ? invalidPreview : undefined);
		return previewMessage ? { ...view, previewStatus: "unavailable", previewMessage } : view;
	}

	private previewPath(record: CloudJobRecord): string {
		return join(this.store.directory(record.id), "temperature-preview.json");
	}

	private cachedPreview(record: CloudJobRecord) {
		return record.preview && loadCloudJobPreview(this.previewPath(record), record);
	}

	owns(id: string) { return !!id && this.store.read()?.id === id; }

	status(): CloudJobView | undefined {
		const record = this.current();
		return record && this.view(record);
	}

	active(): boolean {
		const status = this.current()?.status;
		return status !== undefined && ["preparing", "uploading", "queued", "running", "cancelling", "downloading", "submission-unknown"].includes(status);
	}

	pendingResidentOutcome(fingerprint: string | undefined): boolean {
		const record = this.current();
		if (!record || record.fingerprint !== fingerprint) return false;
		if (record.request.kind === "resident-solve") return record.status !== "imported";
		return record.request.kind === "mesh" && !!record.request.retainOnTarget &&
			!["failed", "cancelled", "timed-out"].includes(record.status);
	}

	blocksLocalStart(attemptId: string): boolean {
		const record = this.current();
		return !!record && (record.request.kind === "mesh" || record.request.kind === "resident-solve" || record.request.attemptId === attemptId)
			&& this.blocks(record);
	}

	blocksLocalPreparation(): boolean {
		const record = this.current();
		return !!record && (record.request.kind === "mesh" || record.request.kind === "resident-solve") && this.blocks(record);
	}

	private checkSource(request: CloudJobRequest, fingerprint: string, signal: AbortSignal, record?: CloudJobRecord) {
		if (request.kind === "resident-solve") {
			if (!this.evidence.checkCloudResidentSource) throw new Error("Retained cloud meshes are unavailable on this host.");
			const source = this.residentMeshJob(request.meshJobId, request.targetId, fingerprint);
			if (record && stable(source.residentMesh) !== stable(record.residentMesh)) throw new Error("The retained cloud mesh receipt changed.");
			return this.evidence.checkCloudResidentSource(fingerprint, meshReference(source), signal);
		}
		if (request.kind !== "mesh") return this.evidence.checkCloudJobSource(fingerprint, request.attemptId, signal);
		if (!this.evidence.checkCloudMeshJobSource) throw new Error("Cloud mesh preparation is unavailable on this host.");
		return this.evidence.checkCloudMeshJobSource(fingerprint, signal, record?.id, request.retainOnTarget ? request.revision : undefined);
	}

	private packageFor(record: CloudJobRecord, signal: AbortSignal, create: boolean) {
		const { id, request, fingerprint } = record;
		if (request.kind === "resident-solve") {
			if (!this.evidence.cloudResidentJobPackage) throw new Error("Retained cloud meshes are unavailable on this host.");
			const source = this.residentMeshJob(request.meshJobId, request.targetId, fingerprint);
			if (stable(source.residentMesh) !== stable(record.residentMesh)) throw new Error("The retained cloud mesh receipt changed.");
			return this.evidence.cloudResidentJobPackage(id, fingerprint, meshReference(source), signal, create);
		}
		if (request.kind !== "mesh") return this.evidence.cloudJobPackage(id, fingerprint, request.attemptId, signal, create, request.kind === "mpi-trial" ? request.kind : undefined);
		if (!this.evidence.cloudMeshJobPackage) throw new Error("Cloud mesh preparation is unavailable on this host.");
		return this.evidence.cloudMeshJobPackage(id, fingerprint, signal, create, request.retainOnTarget);
	}

	private residentMeshJob(id: string, targetId: string, fingerprint: string) {
		const source = this.store.readJob(id);
		if (source.request.kind !== "mesh" || !source.request.retainOnTarget || source.status !== "imported" || !source.residentMesh ||
			source.request.targetId !== targetId || source.fingerprint !== fingerprint)
			throw new Error("Review the accepted mesh on its original target and setup before preparing a resident solve.");
		return source;
	}

	private blocks(record: CloudJobRecord): boolean {
		return record.request.kind !== "mpi-trial" && !!record.approvedAt && !terminal.includes(record.status);
	}

	private current(id?: string): CloudJobRecord | undefined {
		const record = this.store.read();
		if (id !== undefined && (!jobIdSchema.safeParse(id).success || record?.id !== id))
			throw new Error("The cloud job no longer belongs to this task's current request.");
		if (record?.status === "uploading" && this.store.claimed(record.id))
			return { ...record, progress: undefined, status: "submission-unknown",
				message: "The cloud submission may have reached the destination. Reconnect to check the same job." };
		return record;
	}

	private required(id: string): CloudJobRecord {
		const record = this.current(id);
		if (!record) throw new Error("No cloud job is available for this task.");
		return record;
	}

	private backend(record: CloudJobRecord): CloudJobBackend {
		const backend = this.getBackend?.(record.request.targetId);
		if (!backend || backend.target.id !== record.request.targetId || backend.target.identity !== record.targetIdentity)
			throw new Error("Reconnect the same configured destination for this job.");
		return backend;
	}

	private update(record: CloudJobRecord, patch: Partial<CloudJobRecord>): CloudJobRecord {
		const next = { ...record, ...patch };
		if (stable(next) === stable(record)) return record;
		return this.store.write({ ...next, updatedAt: new Date().toISOString() });
	}

	private operate(key: string, work: (signal: AbortSignal) => Promise<CloudJobView>): Promise<CloudJobView> {
		const pending = this.pending;
		if (pending?.key === key) return pending.promise;
		if (pending?.key.startsWith("reconnect:")) {
			pending.controller.abort();
			return pending.promise.catch(() => undefined).then(() => this.operate(key, work));
		}
		if (this.pending) return Promise.reject(new Error("Wait for the current cloud job operation."));
		const controller = new AbortController();
		const promise = Promise.resolve().then(() => work(controller.signal)).finally(() => { this.pending = undefined; });
		this.pending = { key, controller, promise };
		return promise;
	}

	async stopActive(): Promise<void> {
		this.mpiObservation?.abort();
		const pending = this.pending;
		pending?.controller.abort();
		await pending?.promise.catch(() => undefined);
	}

	prepare(input: unknown, fingerprint: string): Promise<CloudJobView> {
		const parsed = requestSchema.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("Choose a checked mesh and valid cloud resource limits."));
		const request = parsed.data;
		if ((request.kind === "mpi-trial") !== (this.slot === "mpi-trial"))
			return Promise.reject(new Error("Use the separate MPI trial approval."));
		if (request.kind === "mesh" && request.specHash !== fingerprint)
			return Promise.reject(new Error("Review the current setup before preparing cloud meshing."));
		return this.operate("prepare:" + stable([request, fingerprint]), async signal => {
			const existing = this.current();
			if (request.kind === "resident-solve" && existing?.request.kind === "resident-solve" &&
				existing.status === "imported" && stable(existing.request) === stable(request) && existing.fingerprint === fingerprint) return this.view(existing);
			if (existing && !this.completed(existing)) {
				if (stable(existing.request) !== stable(request) || existing.fingerprint !== fingerprint)
					throw new Error("Finish or cancel this task's existing cloud job before preparing another.");
				return existing.status === "preparing" ? this.finishPreparation(existing, signal) : this.view(existing);
			}
			const backend = this.getBackend?.();
			if (!backend || request.targetId !== backend.target.id) throw new Error("Review the current configured cloud destination.");
			const target = targetSchema.parse(backend.target);
			if (request.cores > target.maxCores || request.memoryGiB > target.maxMemoryGiB || request.wallMinutes > target.maxWallMinutes)
				throw new Error("The request exceeds the configured cloud destination's limits.");
			const targetIdentity = readCloudTargetIdentity(backend.target.identity);
			const source = request.kind === "resident-solve" ? this.residentMeshJob(request.meshJobId, request.targetId, fingerprint) : undefined;
			if (source && (source.targetIdentity !== targetIdentity || existing?.residentMesh?.jobId !== source.id || existing.status === "imported" && existing.request.kind !== "mesh"))
				throw new Error("Use the current task's accepted mesh on its original target.");
			if (request.kind === "mpi-trial" && (!backend.mpiCapacity || !backend.downloadMpiTrial || !this.evidence.cloudMpiMesh))
				throw new Error("The selected runtime cannot run and verify an MPI trial.");
			if (request.kind === "mesh" && request.retainOnTarget && !backend.downloadMeshReceipt)
				throw new Error("This target cannot retain an independently verified cloud mesh.");
			await this.checkSource(request, fingerprint, signal);
			const record = this.store.create({
				version: 1, id: randomUUID(), taskId: this.taskId, request, fingerprint, targetIdentity,
				residentMesh: source?.residentMesh,
				status: "preparing", updatedAt: new Date().toISOString(), message: request.kind === "mesh" ? "Preparing the native box-grid recipe for cloud mesh approval." :
					request.kind === "mpi-trial" ? "Preparing the checked mesh for a separate MPI trial approval." :
						"Preparing the accepted mesh for a separate cloud submission approval.",
			});
			return this.finishPreparation(record, signal);
		});
	}

	private async finishPreparation(record: CloudJobRecord, signal: AbortSignal): Promise<CloudJobView> {
		const paused = (message: string, disconnected = false) => this.view(this.update(record, { message, disconnected }));
		let backend: CloudJobBackend;
		try { backend = this.backend(record); }
		catch { return paused("Reconnect the same configured destination, then resume preparation.", true); }
		try { return await this.prepareOffer(record, backend, signal, paused); }
		catch (error) {
			if (signal.aborted) return paused("Preparation paused. Resume or cancel this request.");
			const reason = error instanceof Error && error.message.length <= 320 && !/[\/\\]/.test(error.message)
				? error.message : "Check the local Case files and requested resources.";
			return paused(`Preparation could not finish. ${reason} Resume or cancel this request.`);
		}
	}

	private async prepareOffer(record: CloudJobRecord, backend: CloudJobBackend, signal: AbortSignal,
		paused: (message: string, disconnected?: boolean) => CloudJobView): Promise<CloudJobView> {
		const request = record.request;
		const target = targetSchema.parse(backend.target);
		if (request.cores > target.maxCores || request.memoryGiB > target.maxMemoryGiB || request.wallMinutes > target.maxWallMinutes)
			throw new Error("The request exceeds the configured cloud destination's limits.");
		const mesh = request.kind !== "mesh" && request.kind !== "resident-solve"
			? await this.mpiMesh(backend, request.attemptId, record.fingerprint, signal, request.kind !== "mpi-trial") : undefined;
		if (request.kind === "mpi-trial" && !mesh?.regions)
			throw new Error("A short MPI trial needs measured cell counts for every checked region.");
		let destinationIdentity: string;
		let mpi: Awaited<ReturnType<TaskCloudJobs["observeMpi"]>>;
		try {
			if (mesh && request.kind !== "mesh" && request.kind !== "resident-solve")
				mpi = recommendCloudMpi(backend.target, request.attemptId, record.fingerprint, mesh, await this.mpiCapacity(backend, signal));
			destinationIdentity = readCloudTargetIdentity(mpi?.capacity.destinationIdentity ?? await backend.identify(signal));
		} catch (error) {
			signal.throwIfAborted();
			return paused(backendMessage(error, "Could not identify the configured cloud destination. Resume preparation after reconnecting."), true);
		}
		if (request.kind === "resident-solve" &&
			destinationIdentity !== meshReference(this.residentMeshJob(request.meshJobId, request.targetId, record.fingerprint)).destinationIdentity)
			return this.view(this.update(record, { disconnected: true, message: "Reconnect the original runtime that holds the accepted mesh." }));
		if (mpi) checkCloudMpiRequest(mpi, request.cores, request.memoryGiB);
		let trial;
		if (request.kind === "mpi-trial") {
			if (!mpi?.mesh.regions) throw new Error("A short MPI trial needs measured cell counts for every checked region.");
			const { meshSha256, inputsSha256, cells } = mpi.mesh;
			trial = { taskId: record.taskId, attemptId: request.attemptId, setupFingerprint: record.fingerprint, meshSha256,
				inputsSha256, cells, ranks: request.ranks, iterations: request.iterations };
		}
		const pkg = await this.packageFor(record, signal, true);
		if (mpi && pkg.cells !== mpi.mesh.cells) throw new Error("The accepted cell count changed during cloud review.");
		// Planning allowance for construction and region splitting before measured remote peak usage is available.
		const estimatedMemoryGiB = estimateCloudJobMemoryGiB(request.kind === "mesh" ? "mesh" : "solve", pkg.cells, request.cores);
		if (!Number.isSafeInteger(pkg.cells) || pkg.cells < 1 || estimatedMemoryGiB > request.memoryGiB)
			throw new Error("The checked mesh exceeds the requested cloud memory capacity. Cancel this review and choose a larger memory value.");
		const estimatedCost = target.price && { currency: target.price.currency, amount: Number((target.price.ratePerHour * request.wallMinutes / 60).toFixed(2)) };
		const accountUsage = await this.observeAccountUsage(backend, signal);
		const next = { ...record, trial, destinationIdentity, exportId: pkg.exportId, inputFingerprint: pkg.inputFingerprint,
			offer: { target, cells: pkg.cells, inputBytes: pkg.bytes, estimatedMemoryGiB, estimatedCost, accountUsage, mpi } };
		signal.throwIfAborted();
		return this.view(this.update(record, { ...next, approvalDigest: jobApprovalDigest(next), disconnected: false, status: "awaiting-approval",
			message: request.kind === "mesh" ? "Review the mesh recipe, destination and requested resources. Approval uploads the recipe and submits meshing."
				: request.kind === "resident-solve" ? "Review the retained mesh and resources. Approval uploads solver inputs and starts a separate solve on the original runtime."
				: request.kind === "mpi-trial" ? "Review the frozen inputs, ranks, iterations and time limit for this MPI trial."
					: "Review the destination, mesh and requested resources. Approval uploads the case and submits this cloud job." }));
	}

	private async observeAccountUsage(backend: CloudJobBackend, signal: AbortSignal) {
		if (!backend.accountUsage) return undefined;
		try { return accountUsageSchema.safeParse(await backend.accountUsage(signal)).data; }
		catch { return undefined; }
	}

	approve(input: unknown, checkScope?: ScopeCheck): Promise<CloudJobView> {
		const parsed = approvalSchema.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("Review the current cloud submission approval."));
		const { jobId, approvalDigest } = parsed.data;
		return this.operate("approve:" + jobId + ":" + approvalDigest, async signal => {
			const record = this.required(jobId);
			if (record.approvalDigest !== approvalDigest || jobApprovalDigest(record) !== approvalDigest)
				throw new Error("The cloud job or its reviewed resources changed. Review the current approval.");
			if (record.status !== "awaiting-approval") return this.view(record);
			const backend = this.backend(record);
			const { request, offer } = record;
			if (offer?.mpi && request.kind !== "mesh" && request.kind !== "resident-solve") {
				if (this.getBackend?.()?.target.id !== request.targetId)
					throw new Error("Select the reviewed Colab runtime before approving this job.");
				const current = await this.observeMpi(backend, request.attemptId, record.fingerprint, signal);
				if (!current || current.capacity.destinationIdentity !== record.destinationIdentity)
					throw new Error("The reviewed Colab runtime changed. Prepare a new review for its current instance.");
				if (stable(current.mesh) !== stable(offer.mpi.mesh))
					throw new Error("The checked mesh or frozen solver inputs changed. Prepare a new review.");
				checkCloudMpiRequest(current, request.cores, request.memoryGiB);
			} else {
				await this.checkSource(request, record.fingerprint, signal, record);
			}
			checkScope?.();
			signal.throwIfAborted();
			const analysisPlan = request.kind === "mesh" || request.kind === "mpi-trial" ? undefined : this.planStore.latest() ?? null;
			const approved = this.update(record, { status: "uploading", approvedAt: new Date().toISOString(), analysisPlan,
				message: record.request.kind === "mesh" ? "Approval recorded. Uploading the frozen mesh recipe." :
					record.request.kind === "resident-solve" ? "Approval recorded. Uploading the frozen solver configuration." :
					record.request.kind === "mpi-trial" ? "Trial approval recorded. Uploading the frozen checked mesh and initial inputs." :
						"Approval recorded. Uploading the frozen checked mesh for this job." });
			return this.uploadAndSubmit(approved, signal, checkScope);
		});
	}

	resume(id: string, checkScope?: ScopeCheck): Promise<CloudJobView> {
		return this.operate("resume:" + id, async signal => {
			const record = this.required(id);
			if (record.status === "preparing") return this.finishPreparation(record, signal);
			if (record.status === "uploading") return this.uploadAndSubmit(record, signal, checkScope);
			if (record.status === "submission-unknown" && !record.cancelRequestedAt) return this.resumeSubmission(record, signal, checkScope);
			return this.view(record);
		});
	}

	private async resumeSubmission(record: CloudJobRecord, signal: AbortSignal, checkScope?: ScopeCheck): Promise<CloudJobView> {
		if (!this.store.claimed(record.id)) return this.view(record);
		try {
			const backend = this.backend(record);
			if (!backend.resumeSubmission) return this.view(record);
			await this.checkSource(record.request, record.fingerprint, signal, record);
			checkScope?.();
			signal.throwIfAborted();
			const remote = await backend.resumeSubmission(binding(record), signal);
			if (remote) return this.view(this.receiveRemote(record, remote));
		} catch (error) {
			return this.view(this.update(record, { disconnected: !signal.aborted,
				message: backendMessage(error, "Could not safely resume the same submission. Reconnect with its original runtime to check the job.") }));
		}
		return this.view(this.update(record, { message: "The original destination could not confirm that the same approved submission can resume." }));
	}

	private progress(record: CloudJobRecord, write: (next: CloudJobRecord) => void) {
		let lastWrite = 0;
		return (value: unknown) => {
			const parsed = progressSchema.safeParse(value);
			if (!parsed.success) return;
			const stamp = Date.now();
			if (stamp - lastWrite < 750 && parsed.data.bytes !== parsed.data.totalBytes) return;
			lastWrite = stamp;
			record = this.update(record, { progress: parsed.data, disconnected: false });
			write(record);
		};
	}

	private async uploadAndSubmit(record: CloudJobRecord, signal: AbortSignal, checkScope?: ScopeCheck): Promise<CloudJobView> {
		if (!record.approvedAt || !record.offer || this.store.claimed(record.id)) return this.view(this.required(record.id));
		const job = binding(record);
		let packageDir: string;
		try {
			const pkg = await this.packageFor(record, signal, false);
			if (pkg.exportId !== job.exportId || pkg.inputFingerprint !== job.inputFingerprint || pkg.bytes !== record.offer.inputBytes)
				throw new Error("The approved cloud package changed.");
			packageDir = pkg.directory;
			checkScope?.();
		} catch {
			return this.view(this.update(record, { message: "The approved package or original checked mesh is unavailable. Review the current task before resuming." }));
		}
		let backend: CloudJobBackend;
		try {
			backend = this.backend(record);
			signal.throwIfAborted();
			await backend.upload(job, packageDir, signal, this.progress(record, next => { record = next; }));
		} catch (error) {
			return this.view(this.update(record, { disconnected: !signal.aborted,
				message: backendMessage(error, "Upload paused. Resume the already approved transfer for this job.") }));
		}
		try {
			await this.checkSource(record.request, record.fingerprint, signal, record);
			checkScope?.();
		} catch {
			return this.view(this.update(record, { message: "Submission paused because the original checked mesh or task scope could not be confirmed." }));
		}
		signal.throwIfAborted();
		if (!this.store.claim(record.id)) return this.view(this.required(record.id));
		// This durable commit fsyncs the claim's parent before any submit can leave the process.
		record = this.update(record, { status: "submission-unknown", progress: undefined, disconnected: false,
			message: "Submission is recorded locally. Checking the destination's acknowledgement." });
		try {
			const remote = await backend.submit(job, signal);
			return this.view(this.receiveRemote(record, remote));
		} catch (error) {
			return this.view(this.update(record, { disconnected: true,
				message: backendMessage(error, "The destination did not confirm submission. Reconnect to check the same job.") }));
		}
	}

	private receiveRemote(record: CloudJobRecord, value: unknown): CloudJobRecord {
		const remote = remoteSchema.parse(value);
		if (record.remoteJobId && record.remoteJobId !== remote.id) throw new Error("The destination returned a different cloud job identifier.");
		const active = remote.status === "queued" || remote.status === "running";
		const cancelling = !!record.cancelRequestedAt && active;
		const trialMessage = record.request.kind === "mpi-trial" && (remote.status === "running" ? "The approved MPI trial is running."
			: remote.status === "succeeded" ? "The MPI trial finished. Verifying its compact metrics receipt."
			: remote.diagnostic && remote.diagnostic !== "retained-mesh-changed" ? mpiDiagnostics[remote.diagnostic] : undefined);
		return this.update(record, { status: cancelling ? "cancelling" : remote.status, remoteJobId: remote.id,
			elapsedSeconds: remote.elapsedSeconds ?? record.elapsedSeconds, disconnected: false, progress: undefined,
			message: cancelling ? "Cancellation is pending for this cloud job." : trialMessage || (record.request.kind === "mesh" && remote.status === "running" ? "The cloud mesh is being generated."
				: remote.diagnostic === "retained-mesh-changed" && record.request.kind === "resident-solve" ? "The destination could not verify the retained mesh before solving. Its original mesh job and evidence remain available."
				: record.request.kind === "mesh" && remote.status === "succeeded" ? record.request.retainOnTarget
					? "The original runtime retained the mesh. Retrieving its strict acceptance receipt."
					: "The cloud mesh is ready to retrieve and strictly check in this task." : messages[remote.status]) });
	}

	private async query(record: CloudJobRecord, signal: AbortSignal): Promise<CloudJobRecord> {
		try {
			const remote = await this.backend(record).query(binding(record), record.remoteJobId, signal);
			if (signal.aborted) return record;
			if (remote) return this.receiveRemote(record, remote);
			return this.update(record, { disconnected: true, message: "The destination could not confirm this job's current state. Reconnect with its original runtime." });
		} catch (error) {
			if (signal.aborted) return record;
			return this.update(record, { disconnected: true,
				message: backendMessage(error, "Could not check this job. Reconnect with its original runtime.") });
		}
	}

	reconnect(id: string): Promise<CloudJobView> {
		const key = "reconnect:" + id;
		if (this.pending && this.pending.key !== key) return Promise.resolve(this.view(this.required(id)));
		return this.operate(key, async signal => {
			let record = this.required(id);
			if (!this.store.claimed(id) || terminal.includes(record.status) || record.status === "downloading")
				return this.view(record);
			if (record.status !== "succeeded") record = await this.query(record, signal);
			if (record.status === "succeeded" && !signal.aborted) {
				if (record.request.kind === "mpi-trial") record = await this.retrieveMpiTrial(record, signal);
				else if (record.request.kind !== "mesh") record = await this.retrievePreview(record, signal);
				else if (record.request.retainOnTarget) record = await this.retrieveMeshReceipt(record, signal);
			}
			return this.view(record);
		});
	}

	private async retrieveMpiTrial(record: CloudJobRecord, signal: AbortSignal): Promise<CloudJobRecord> {
		const { remoteJobId, trialReceiptSha256 } = record;
		if (!remoteJobId || trialReceiptSha256 && loadMpiTrialReceipt(this.trialPath(record), record, trialReceiptSha256))
			return record;
		try {
			const backend = this.backend(record);
			if (!backend.downloadMpiTrial) throw new Error("This destination cannot provide an MPI trial receipt.");
			const raw = await backend.downloadMpiTrial(binding(record), remoteJobId, signal);
			signal.throwIfAborted();
			const verified = publishMpiTrialReceipt(this.trialPath(record), raw, record, trialReceiptSha256);
			return this.update(record, { trialReceiptSha256: verified, disconnected: false,
				message: "Verified MPI trial metrics are saved in this task." });
		} catch (error) {
			if (signal.aborted) return record;
			return this.update(record, { disconnected: true, message: backendMessage(error,
				"The MPI trial metrics could not be verified for this job. Reconnect to retrieve the same receipt.") });
		}
	}

	private async retrieveMeshReceipt(record: CloudJobRecord, signal: AbortSignal): Promise<CloudJobRecord> {
		const { request, remoteJobId, offer } = record;
		if (request.kind !== "mesh" || !request.retainOnTarget || !remoteJobId || !offer) throw new Error("The retained mesh is not ready.");
		try {
			const backend = this.backend(record);
			if (!backend.downloadMeshReceipt || !this.evidence.checkCloudResidentReceipt)
				throw new Error("Cloud mesh receipt verification is unavailable.");
			const value = await backend.downloadMeshReceipt(binding(record), remoteJobId, signal);
			const { receipt, sha256 } = await this.evidence.checkCloudResidentReceipt(value, record.fingerprint, meshReference(record), signal);
			signal.throwIfAborted();
			const path = join(this.store.directory(record.id), "resident-mesh-receipt.json");
			if (typeof value !== "string" || sha256 !== digestText(value)) throw new Error("The mesh acceptance receipt changed before publication.");
			try {
				if (readCloudPreviewArtifact(path).hash !== sha256) throw new Error("The original retained mesh acceptance receipt changed.");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				writeWorkflowRecord(path, value);
			}
			return this.update(record, { status: "imported", disconnected: false,
				residentMesh: { jobId: record.id, targetId: request.targetId, targetLabel: offer.target.label, cells: receipt.cells, receiptSha256: sha256,
					specHash: request.specHash, revision: request.revision, regions: receipt.regions.map(({ name, cells }) => ({ name, cells })), meshFiles: receipt.files.length },
				message: "Cloud mesh passed strict verification and is retained on the original runtime. Review it before separately approving a solver." });
		} catch (error) {
			if (signal.aborted) return record;
			return this.update(record, { message: backendMessage(error, "The mesh acceptance receipt could not be verified for this setup. Reconnect to retrieve the same receipt.") });
		}
	}

	private async retrievePreview(record: CloudJobRecord, signal: AbortSignal): Promise<CloudJobRecord> {
		if (!record.remoteJobId || this.cachedPreview(record)) return record;
		this.previewLoading = record.id;
		try {
			const backend = this.backend(record);
			if (!backend.downloadPreview)
				return this.update(record, { previewMessage: "This destination does not provide a temperature preview. Retrieve the full result to view temperatures." });
			const value = await backend.downloadPreview(binding(record), record.remoteJobId, signal);
			signal.throwIfAborted();
			const preview = publishCloudJobPreview(this.previewPath(record), value, record);
			return this.update(record, { preview, previewMessage: undefined, disconnected: false });
		} catch (error) {
			if (signal.aborted) return record;
			return this.update(record, { previewMessage: backendMessage(error,
				"The temperature preview is unavailable. Reconnect to check the same job or retrieve the full result.") });
		} finally {
			this.previewLoading = undefined;
		}
	}

	async cancel(id: string): Promise<CloudJobView> {
		const current = this.required(id);
		const pending = this.pending;
		if (pending && pending.key !== "cancel:" + id) {
			if (pending.key.startsWith("reconnect:") || (beforeSubmit.includes(current.status) && !this.store.claimed(id))) pending.controller.abort();
			await pending.promise.catch(() => undefined);
		}
		return this.operate("cancel:" + id, async signal => {
			let record = this.required(id);
			if (record.request.kind === "mesh" && record.status === "succeeded")
				return this.view(this.update(record, { status: "cancelled", progress: undefined, disconnected: false,
					message: "The cloud mesh return was discarded locally. The current task Case remains available." }));
			if (terminal.includes(record.status) || record.status === "succeeded" || record.status === "downloading") return this.view(record);
			if (!this.store.claimed(id)) return this.view(this.update(record, { status: "cancelled", progress: undefined, disconnected: false,
				message: "Cancelled locally before submitting the job." }));
			record = this.update(record, { status: "cancelling", cancelRequestedAt: record.cancelRequestedAt ?? new Date().toISOString(),
				message: "Cancelling only this cloud job on its original destination." });
			try {
				const backend = this.backend(record);
				const job = binding(record);
				if (!record.remoteJobId) {
					const cancelled = await backend.cancelUnconfirmed?.(job, signal);
					if (cancelled) return this.view(this.receiveRemote(record, cancelled));
					record = await this.query(record, signal);
				}
				if (!record.remoteJobId || terminal.includes(record.status) || record.status === "succeeded") return this.view(record);
				const remote = await backend.cancel(job, record.remoteJobId, signal);
				return this.view(this.receiveRemote(record, remote));
			} catch (error) {
				return this.view(this.update(record, { disconnected: true,
					message: backendMessage(error, "Cancellation could not be confirmed. Reconnect or retry cancellation for this job.") }));
			}
		});
	}

	private async ensureReturn(record: CloudJobRecord, remoteJobId: string, path: string, signal: AbortSignal, onProgress: ReturnType<TaskCloudJobs["progress"]>): Promise<void> {
		const present = await isProjectPathPresent(path);
		if (present && !record.returnNeedsRecheck) return;
		let backend: CloudJobBackend;
		try { backend = this.backend(record); }
		catch (error) {
			if (present) return; // A previously downloaded package can still be verified with the local evidence.
			throw error;
		}
		await backend.download(binding(record), remoteJobId, path, signal, onProgress, record.preview?.resultManifestSha256);
	}

	retrieve(id: string): Promise<CloudJobView> {
		return this.operate("retrieve:" + id, async signal => {
			let record = this.required(id);
			if (record.status === "imported") return this.view(record);
			if ((record.status !== "succeeded" && record.status !== "downloading") || !record.remoteJobId)
				throw new Error("Wait for this same cloud job to finish before retrieving its result.");
			if (record.request.kind === "mpi-trial") return this.view(await this.retrieveMpiTrial(record, signal));
			if (record.request.kind === "mesh" && record.request.retainOnTarget)
				return this.view(await this.retrieveMeshReceipt(record, signal));
			const remoteJobId = record.remoteJobId;
			const job = binding(record);
			const residentSource = record.request.kind === "resident-solve" ? this.residentMeshJob(record.request.meshJobId, record.request.targetId, record.fingerprint) : undefined;
			if (residentSource) {
				if (stable(residentSource.residentMesh) !== stable(record.residentMesh) || !this.evidence.checkCloudResidentSource)
					throw new Error("The retained cloud mesh receipt changed.");
				await this.evidence.checkCloudResidentSource(record.fingerprint, meshReference(residentSource), signal, job.exportId);
			}
			const path = join(this.store.directory(id), "return");
			record = this.update(record, { status: "downloading", message: "Retrieving and verifying the result for this cloud job." });
			try {
				await this.ensureReturn(record, remoteJobId, path, signal, this.progress(record, next => { record = next; }));
			} catch (error) {
				const verificationIssue = error instanceof CloudJobReturnIssue;
				return this.view(this.update(record, { status: verificationIssue ? "succeeded" : "downloading",
					disconnected: !verificationIssue && !signal.aborted,
					message: backendMessage(error, "Return transfer paused. Retrieve the same job again to resume.") }));
			}
			if (record.request.kind === "mesh") {
				try {
					if (!this.evidence.importCloudMeshJob) throw new Error("Cloud mesh re-acceptance is unavailable on this host.");
					const meshAttemptId = jobIdSchema.parse(await this.evidence.importCloudMeshJob(path, record.fingerprint,
						{ jobId: job.jobId, exportId: job.exportId, inputFingerprint: job.inputFingerprint }, signal));
					return this.view(this.update(record, { meshAttemptId, status: "imported", progress: undefined, disconnected: false, returnNeedsRecheck: undefined,
						message: "Cloud mesh passed strict local verification. Review the accepted mesh and separately approve a solver." }));
				} catch (error) {
					const detail = error instanceof Error && !/(?:[\\/]|ENOENT|EACCES|ENOTDIR)/.test(error.message) ? error.message.slice(0, 240) : "Check the job's local mesh evidence.";
					return this.view(this.update(record, { status: "succeeded", progress: undefined, disconnected: false,
						returnNeedsRecheck: !signal.aborted, message: signal.aborted ? "Mesh verification paused. Retrieve the same job to continue."
							: `The cloud mesh failed local acceptance. ${detail}` }));
				}
			}
			let runId: string;
			try {
				if (record.preview && (await cloudDigest(path, "result-manifest.json", signal)).sha256 !== record.preview.resultManifestSha256)
					throw new Error("The full result manifest differs from the job's published temperature preview.");
				const expected = { exportId: job.exportId, inputFingerprint: job.inputFingerprint, cores: job.request.cores, ...(record.analysisPlan !== undefined && { analysisPlan: record.analysisPlan }) };
				if (residentSource) {
					if (!this.evidence.importCloudResidentJob) throw new Error("Retained cloud result verification is unavailable on this host.");
					runId = await this.evidence.importCloudResidentJob(path, record.fingerprint, expected, meshReference(residentSource), signal);
				} else runId = await this.evidence.importCloudJob(path, record.fingerprint, expected, signal);
			} catch {
				return this.view(this.update(record, { status: "succeeded", progress: undefined, disconnected: false,
					returnNeedsRecheck: record.returnNeedsRecheck || !signal.aborted,
					message: signal.aborted ? "Result verification paused. Retrieve the same job to continue."
						: "The result failed local verification. Retrieve this job again to check the download and resume if needed." }));
			}
			return this.view(this.update(record, { runId, status: "imported", progress: undefined, disconnected: false, returnNeedsRecheck: undefined,
				message: "Cloud results passed local verification. View results or manually send /reportsim." }));
		});
	}
}
