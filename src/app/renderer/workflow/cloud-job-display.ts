import type { CloudJobStatus, CloudJobView, CloudResidentMesh } from "../../shared/cloud-job.ts";
import { residentMeshStage, residentSolveStage, type StageId, type StageState } from "../../../workflow/stages.ts";

const statusLabels: Record<CloudJobStatus, string> = {
	preparing: "Preparing package",
	"awaiting-approval": "Awaiting submission approval",
	uploading: "Uploading approved package",
	"submission-unknown": "Submission status unknown",
	queued: "Queued",
	running: "Running",
	succeeded: "Remote solve completed",
	cancelling: "Cancellation pending",
	cancelled: "Cancelled",
	failed: "Remote job failed",
	"timed-out": "Job timed out",
	downloading: "Retrieving and checking results",
	imported: "Results returned",
};

export function cloudJobStatusLabel(job: CloudJobView): string {
	if (job.request.kind === "mpi-trial") {
		if (job.status === "awaiting-approval") return "Awaiting MPI trial approval";
		if (job.status === "running") return "MPI trial running";
		if (job.status === "succeeded") return job.mpiTrialReceipt ? "MPI trial recorded" : "MPI trial finished";
	}
	if (job.request.kind === "mesh") {
		if (job.request.retainOnTarget && job.status === "downloading") return "Checking remote mesh acceptance";
		if (job.residentMesh && job.status === "imported") return "Cloud mesh accepted on runtime";
		if (job.status === "running") return "Cloud mesh running";
		if (job.status === "succeeded") return "Remote mesh completed";
		if (job.status === "downloading") return "Retrieving and checking mesh";
		if (job.status === "imported") return "Cloud mesh accepted in this task";
	}
	return statusLabels[job.status];
}

type SetupIdentity = { hash: string; revision: number };

export function cloudMeshMatchesSetup(mesh: CloudResidentMesh | undefined, setup: SetupIdentity | undefined): boolean {
	return !!mesh && !!setup && mesh.specHash === setup.hash && mesh.revision === setup.revision;
}

interface CloudJobGate {
	label: string;
	jobId: string;
	stage: "mesh" | "solve";
	detail: string;
	awaitingVerification: boolean;
	remoteSolve?: StageState;
	residentMesh?: CloudResidentMesh;
}

/** An approved job occupies only the stage of the exact setup or mesh it uses. */
export function cloudJobGate(job: CloudJobView | undefined, attemptId: string | undefined, setup?: SetupIdentity): CloudJobGate | undefined {
	if (!job || job.request.kind === "mpi-trial") return;
	const residentMesh = job.residentMesh;
	if (residentMesh && cloudMeshMatchesSetup(residentMesh, setup) &&
		(job.request.kind === "mesh" || job.request.kind === "resident-solve" && job.status !== "imported")) {
		const remoteSolve = residentSolveStage({ mesh: residentMesh, solve: job.request.kind === "resident-solve" ? job : undefined });
		const awaitingVerification = remoteSolve.status === "done";
		const label = awaitingVerification ? job.status === "downloading" ? "Cloud results pending verification" : "Cloud results awaiting retrieval"
			: job.disconnected ? "Cloud job connection interrupted"
				: remoteSolve.status === "open" ? "In-place solver approval required" : cloudJobStatusLabel(job);
		return { label, jobId: job.id, stage: "solve", residentMesh, remoteSolve, awaitingVerification, detail: remoteSolve.detail };
	}
	if (!job.blocksLocalStart) return;
	if (job.request.kind === "mesh") {
		if (!setup || job.request.specHash !== setup.hash || job.request.revision !== setup.revision) return;
		return { label: job.disconnected ? "Cloud mesh connection interrupted" : cloudJobStatusLabel(job), jobId: job.id,
			stage: "mesh", awaitingVerification: false, detail: job.status === "succeeded" || job.status === "downloading"
				? job.request.retainOnTarget ? "Check and save the mesh acceptance receipt. The mesh stays on this runtime."
					: "Download the mesh and run this task’s strict mesh checks. Solver approval follows mesh acceptance."
				: "Follow the approved mesh job in Cloud computation (Colab CLI)." };
	}
	if (job.request.kind === "resident-solve" || !attemptId || job.request.attemptId !== attemptId) return;
	const gate = { stage: "solve" as const, jobId: job.id };
	if (job.status === "succeeded" || job.status === "downloading") return { ...gate, label: job.status === "downloading"
		? "Cloud results pending verification" : "Cloud results awaiting retrieval", awaitingVerification: true,
			detail: "Download and verify the full result to finish the run and unlock reporting." };
	if (job.disconnected) return { ...gate, label: "Cloud job connection interrupted", awaitingVerification: false,
		detail: "Open Cloud computation (Colab CLI) and check the same job before proceeding." };
	return { ...gate, label: job.status === "queued" ? "Cloud job queued" : job.status === "running" ? "Cloud job running" : cloudJobStatusLabel(job),
		awaitingVerification: false, detail: "Follow the approved job in Cloud computation (Colab CLI)." };
}

export function cloudJobStages(stages: { stages: StageState[]; current?: StageId }, gate: CloudJobGate) {
	const current: StageId = gate.awaitingVerification ? "verify" : gate.stage;
	return { current, stages: stages.stages.map((stage): StageState => {
		if (gate.residentMesh && stage.id === "mesh") return residentMeshStage(gate.residentMesh);
		if (stage.id === gate.stage && gate.remoteSolve) return gate.remoteSolve;
		if (stage.id === gate.stage) return { ...stage, status: gate.awaitingVerification ? "done" : "active",
			detail: gate.awaitingVerification ? "The remote solve finished. Download the full result for local checks." : gate.detail, evidence: [gate.jobId] };
		if (stage.id === "verify" && gate.awaitingVerification) return { ...stage, status: "open", detail: gate.detail, evidence: [gate.jobId] };
		return stage;
	}) };
}
