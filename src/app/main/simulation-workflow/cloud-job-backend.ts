import type { CloudJobMode, ResidentSource } from "../../../engine/cloud-handoff/resident-contract.ts";
import type { CloudMpiCapacity, CloudMpiTrialPlan } from "../../shared/cloud-mpi.ts";

import type { CloudJobAccountUsage, CloudJobRemoteStatus, CloudJobRequest, CloudJobTarget, CloudJobTransfer } from "../../shared/cloud-job.ts";

export const mpiDiagnostics = {
	"mpi-trial-control": "The trial could not establish bounded OpenFOAM controls.",
	"mpi-trial-decomposition": "OpenFOAM could not decompose the checked mesh for the selected MPI ranks.",
	"mpi-trial-solver": "OpenFOAM reported a solver failure during the short trial.",
	"mpi-trial-iterations": "The solver did not complete the exact approved iteration count. No comparable trial metrics were published.",
	"mpi-trial-runtime": "The runtime stopped the MPI trial before publishing complete metrics.",
	"insufficient-cores": "The runtime now has fewer CPU ranks available than approved.",
	"insufficient-memory": "The runtime now has less available RAM than approved.",
	"insufficient-disk": "The runtime has insufficient free disk for the independent trial work directories.",
	"wrong-package": "The runtime could not verify the checked mesh and frozen inputs for the trial.",
};
type CloudMpiDiagnostic = keyof typeof mpiDiagnostics;
export const diagnosticCodes = ["retained-mesh-changed", ...Object.keys(mpiDiagnostics) as CloudMpiDiagnostic[]] as const;

/** Backend-authored public diagnostics. Never construct this from raw CLI output or remote text. */
export class CloudJobBackendIssue extends Error {}

/** A reachable runtime or local cache could not provide a verified full result. */
export class CloudJobReturnIssue extends CloudJobBackendIssue {}

export interface CloudJobBinding {
	jobId: string;
	exportId: string;
	inputFingerprint: string;
	destinationIdentity: string;
	request: CloudJobRequest;
	mode?: CloudJobMode;
	residentSource?: ResidentSource;
	trial?: CloudMpiTrialPlan;
}

export interface CloudJobRemote {
	id: string;
	status: CloudJobRemoteStatus;
	elapsedSeconds?: number;
	diagnostic?: "retained-mesh-changed" | CloudMpiDiagnostic;
}

/** All observations are read-only. Transport and cancellation are resumable for the same binding. */
export interface CloudJobBackend {
	target: CloudJobTarget & { identity: string };
	/** Identify an existing destination without creating a session or allocating resources. */
	identify(signal: AbortSignal): Promise<string>;
	mpiCapacity?(signal: AbortSignal): Promise<CloudMpiCapacity>;
	accountUsage?(signal: AbortSignal): Promise<CloudJobAccountUsage | undefined>;
	upload(job: CloudJobBinding, packageDir: string, signal: AbortSignal, onProgress: (p: CloudJobTransfer) => void): Promise<void>;
	submit(job: CloudJobBinding, signal: AbortSignal): Promise<CloudJobRemote>;
	/** Same-job recovery requires the original destination, verified ready inputs and a locked submission claim. */
	resumeSubmission?(job: CloudJobBinding, signal: AbortSignal): Promise<CloudJobRemote | undefined>;
	/** An unknown submission must be looked up by job.jobId even when the scheduler ID was lost. */
	query(job: CloudJobBinding, remoteJobId: string | undefined, signal: AbortSignal): Promise<CloudJobRemote | undefined>;
	/** Requires the same destination and job lock, with a durable tombstone for verified ready inputs. */
	cancelUnconfirmed?(job: CloudJobBinding, signal: AbortSignal): Promise<CloudJobRemote | undefined>;
	cancel(job: CloudJobBinding, remoteJobId: string, signal: AbortSignal): Promise<CloudJobRemote>;
	/** Fetch the bounded acceptance receipt from the original runtime. */
	downloadMpiTrial?(job: CloudJobBinding, remoteJobId: string, signal: AbortSignal): Promise<string>;
	downloadMeshReceipt?(job: CloudJobBinding, remoteJobId: string, signal: AbortSignal): Promise<unknown>;
	/** Retrieve only the bounded preview. The task authority verifies its result binding before publication. */
	downloadPreview?(job: CloudJobBinding, remoteJobId: string, signal: AbortSignal): Promise<unknown>;
	/** Reuse an intact cached return offline. Archive corrupt local bytes before fetching the same result again. */
	download(job: CloudJobBinding, remoteJobId: string, returnDir: string, signal: AbortSignal, onProgress: (p: CloudJobTransfer) => void,
		expectedResultManifest?: string): Promise<void>;
}
