const target = { id: "colab-fixture", label: "Google Colab standard CPU · desktop-fixture", maxCores: 2, maxMemoryGiB: 32, maxWallMinutes: 120 };
const otherTarget = { ...target, id: "colab-other", label: "Google Colab standard CPU · desktop-other" };
const approvalDigest = "f".repeat(64);
const localCapacity = { availableRamBytes: 256 * 2 ** 20, freeDiskBytes: 16 * 2 ** 30, observedAt: "2026-11-26T08:00:00Z" };
const resultPreview = {
	finalTime: "120", cells: 4200, fullResultBytes: 2097152,
	temperatureK: { min: 293.15, max: 309.11, mean: 300.65 },
	samples: [
		{ region: "plate", x: 0.001, y: 0.001, z: 0, temperatureK: 293.15 },
		{ region: "plate", x: 0.002, y: 0.002, z: 0.003, temperatureK: 309.11 },
		{ region: "air", x: 0.002, y: 0.001, z: 0.004, temperatureK: 300.65 },
	],
};

function createCloudJobFixture({ activeScope, readWorkflow, acceptMesh, acceptResult }) {
	let selected;
	let sequence = 0;
	const jobs = new Map();
	return async (action, scope, input, failure) => {
		const active = activeScope();
		if (scope?.project !== active.project || scope?.taskId !== active.taskId) throw new Error("Workflow scope changed");
		const key = JSON.stringify([scope.project, scope.taskId]);
		const job = jobs.get(key);
		const view = readWorkflow(key);
		const meshOptions = view?.guidedMesh?.report?.options?.filter(option => option.scheme === "rectilinear" && option.available) ?? [];
		const meshEligibility = meshOptions.length ? { eligible: true } : { eligible: false, reason: "No supported rectilinear mesh recipe is available for this setup." };
		const panelStatus = () => ({ target: selected, job, localCapacity, meshEligibility });
		const meshJob = job?.request.kind === "mesh";
		const update = (status, message, changes = {}) => {
			Object.assign(job, { status, message, updatedAt: new Date().toISOString(), ...changes });
			return job;
		};
		if (action === "cloudJobStatus") return panelStatus();
		if (action === "connectCloudJobTarget") {
			if (failure === "cloud-job:picker-cancel") return undefined;
			if (input !== "desktop-fixture" && input !== "desktop-other") throw new Error("Fixture runtime unavailable");
			selected = input === "desktop-fixture" ? target : otherTarget;
			return panelStatus();
		}
		if (action === "prepareCloudJob") {
			const mesh = input?.kind === "mesh";
			const resident = input?.kind === "resident-solve";
			const retained = job?.residentMesh;
			const option = mesh && input.meshOption?.identity === view?.guidedMesh?.identity && meshOptions.find(entry => entry.id === input.meshOption?.optionId);
			const matching = mesh ? option && input.specHash === view.setup?.hash && input.revision === view.draft?.revision && input.cores === 1
				: resident ? retained && input.meshJobId === retained.jobId && input.targetId === retained.targetId &&
					retained.specHash === view.setup?.hash && retained.revision === view.draft?.revision
					: input?.attemptId === view?.execution?.attemptId && view?.setup?.hash === view?.execution?.fingerprint && view?.execution?.stage === "mesh_ready";
			if (input?.targetId !== selected?.id || !matching) throw new Error("Stale fixture job request");
			if (job && !["failed", "timed-out", "cancelled", "imported"].includes(job.status)) throw new Error("The fixture job is still active");
			const accountUsage = failure === "cloud-job:one-assignment" || failure === "cloud-job:multiple-assignments" ? {
				computeUnitsPerHour: failure === "cloud-job:one-assignment" ? 1.5 : 2.5,
				activeAssignments: failure === "cloud-job:one-assignment" ? 1 : 3,
				observedAt: "2026-11-26T08:00:00.000Z",
			} : undefined;
			let request = input;
			if (mesh) {
				const { meshOption, ...limits } = input;
				const hash = "e".repeat(64);
				view.setup = { hash, spec: { ...view.setup.spec, mesh: { ...view.setup.spec.mesh, mesher: "rectilinear" } } };
				view.guidedMesh = { ...view.guidedMesh, specHash: hash, selected: option };
				request = { ...limits, specHash: hash };
			}
			const created = { id: "cloud-fixture-" + ++sequence, status: "awaiting-approval", request, approvalDigest,
				...(resident && { residentMesh: retained }),
				offer: { target: selected, cells: option?.cells ?? retained?.cells ?? 4200, inputBytes: resident ? 10240 : 2097152,
					estimatedMemoryGiB: option?.cells > 10_000_000 ? 22.82 : 0.5, accountUsage },
				updatedAt: new Date().toISOString(), message: mesh ? "The frozen mesh recipe is ready for review." : "The accepted package is ready for review." };
			jobs.set(key, created);
			return created;
		}
		if (job?.id !== (action === "approveCloudJob" ? input?.jobId : input)) throw new Error("The job belongs to a different task");
		const acceptRetainedMesh = () => {
			if (job.status === "imported") return job;
			const residentMesh = { jobId: job.id, targetId: job.request.targetId, targetLabel: job.offer.target.label,
				cells: 4200, receiptSha256: "a".repeat(64), specHash: job.request.specHash, revision: job.request.revision,
				regions: [{ name: "plate", cells: 2100 }, { name: "air", cells: 2100 }], meshFiles: 15 };
			acceptMesh(scope, residentMesh);
			return update("imported", "The mesh stays on the original runtime.", { residentMesh, disconnected: false, blocksLocalStart: false });
		};
		switch (action) {
			case "approveCloudJob":
				if (job.status !== "awaiting-approval" || input.approvalDigest !== job.approvalDigest) throw new Error("Stale fixture approval");
				if (job.residentMesh && (job.residentMesh.specHash !== view.setup?.hash || job.residentMesh.revision !== view.draft?.revision))
					throw new Error("The frozen setup changed.");
				update("uploading", "Uploading the approved Case.", { blocksLocalStart: true });
				await new Promise(resolve => setTimeout(resolve, 300));
				if (failure === "cloud-job:submission-unknown")
					return update("submission-unknown", "Submission acknowledgement was lost.", { disconnected: true, canResumeSubmission: true });
				return update("queued", "Waiting on this runtime.", { remoteJobId: "remote-" + job.id });
			case "resumeCloudJob":
				if (job.status !== "submission-unknown" || !job.canResumeSubmission) throw new Error("The fixture job cannot resume");
				return update("queued", "Waiting on this runtime.", { disconnected: false, canResumeSubmission: false, remoteJobId: "remote-" + job.id });
			case "reconnectCloudJob":
				if (failure === "cloud-job:submission-unknown") return job;
				if (failure === "cloud-job:disconnect") return update(job.status, "Remote connection interrupted.", { disconnected: true });
				if (failure === "cloud-job:preview-waits") {
					if (job.status !== "succeeded") return update("succeeded", "The preview is being retrieved.", { disconnected: false, previewStatus: "loading" });
					await new Promise(resolve => setTimeout(resolve, 1200));
					return update("succeeded", "Ready to retrieve.", { disconnected: false, previewStatus: "ready", resultPreview });
				}
				if (failure === "cloud-job:vm-released") throw new Error("Fixture runtime has been released.");
				if (failure === "cloud-job:completed") return meshJob && job.request.retainOnTarget ? acceptRetainedMesh()
					: update("succeeded", "Ready to retrieve.", meshJob ? { disconnected: false } : { disconnected: false, previewStatus: "ready", resultPreview });
				if (failure === "cloud-job:retained-mesh-changed" && job.request.kind === "resident-solve")
					return update("failed", "The runtime could not verify the retained mesh.", { disconnected: false, blocksLocalStart: false });
				if (failure === "cloud-job:timed-out") return update("timed-out", "The approved time limit ended.", { disconnected: false, blocksLocalStart: false });
				return update("running", meshJob ? "Generating the requested mesh." : "OpenFOAM is running.", { disconnected: false, elapsedSeconds: 42 });
			case "cancelCloudJob": return update("cancelled", "Only this job was cancelled.", { blocksLocalStart: false });
			case "retrieveCloudJob":
				if (failure === "cloud-job:interrupt-download") return {
					job: update("downloading", "Resume the same return package.", { disconnected: true, progress: { bytes: 1048576, totalBytes: 2097152 } }), view,
				};
				if (meshJob && job.request.retainOnTarget) return { job: acceptRetainedMesh(), view };
				if (meshJob) {
					view.execution = {
						stage: "mesh_ready", fingerprint: view.setup.hash, attemptId: "remote-mesh-attempt",
						message: "The cloud mesh passed local quality and boundary checks. Select Start Solver to proceed.",
						mesh: { cells: job.offer.cells, checkMeshPassed: true, regions: ["plate", "air"] },
					};
					view.analysis.stage = "awaiting_solver";
					view.stages.current = "solve";
					view.stages.stages.find(stage => stage.id === "mesh").status = "done";
					return { job: update("imported", "The mesh passed this task’s acceptance checks.", { meshAttemptId: view.execution.attemptId,
						disconnected: false, blocksLocalStart: false }), view };
				}
				const runId = acceptResult(scope, job, view);
				return { job: update("imported", "The returned results passed local verification.",
					{ runId, disconnected: false, blocksLocalStart: false, progress: undefined }), view };
			default: throw new Error("Unexpected cloud job fixture action " + action);
		}
	};
}

module.exports = { createCloudJobFixture };
