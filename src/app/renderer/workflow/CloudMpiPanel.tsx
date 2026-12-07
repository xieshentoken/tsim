import { useEffect, useState } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { CloudJobTarget, CloudJobView } from "../../shared/cloud-job.ts";
import { estimateCloudJobMemoryGiB } from "../../shared/cloud-capacity.ts";
import { CLOUD_MPI_TRIAL_MAX_ITERATIONS, CLOUD_MPI_TRIAL_MAX_MINUTES, type CloudMpiRecommendation } from "../../shared/cloud-mpi.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { cloudJobStatusLabel } from "./cloud-job-display.ts";
import { cloudNumber } from "./CloudJobResourcesForm.tsx";
import { observeCloudJob } from "./cloud-job-observation.ts";

const observable = new Set(["queued", "running", "submission-unknown", "cancelling"]);
const cancellable = new Set(["preparing", "awaiting-approval", "uploading", "submission-unknown", "queued", "running", "cancelling"]);
const replaceable = new Set(["cancelled", "failed", "timed-out", "succeeded"]);
const mib = (bytes: number | null) => bytes === null ? "Unavailable" : `${cloudNumber(bytes / 1048576)} MiB`;
const canObserve = (job: CloudJobView) => !job.disconnected &&
	(observable.has(job.status) || job.status === "succeeded" && !job.mpiTrialReceipt);

type Ranking = { ranks: number; memoryGiB: number };

export function CloudMpiPanel({ api, scope: { project, taskId }, target, attemptId, setupFingerprint, runtimeReady, runtimeObservedAt, job, busy, pending, run, onJob, onApply }: {
	api: ThermalApi;
	scope: WorkflowScope;
	target?: CloudJobTarget;
	attemptId?: string;
	setupFingerprint?: string;
	runtimeReady: boolean;
	runtimeObservedAt?: string;
	job?: CloudJobView;
	busy: boolean;
	pending: boolean;
	run(operation: () => Promise<void>): Promise<void>;
	onJob(result: CloudJobView): void;
	onApply(selection: Ranking): void;
}) {
	const [recommendation, setRecommendation] = useState<CloudMpiRecommendation>();
	const [capacityError, setCapacityError] = useState("");
	const [checkingCapacity, setCheckingCapacity] = useState(false);
	const [capacityRefresh, setCapacityRefresh] = useState(0);
	const targetId = target?.id;
	const [trialError, setTrialError] = useState("");
	const [cancelling, setCancelling] = useState(false);
	const scope = { project, taskId };
	const readRecommendation = async () => {
		if (!target || !attemptId) throw new Error("Choose a Colab runtime and a checked local mesh.");
		const value = await api.cloudMpiRecommendation(scope, target.id, attemptId);
		setRecommendation(value);
		setTrialError("");
		return value;
	};
	useEffect(() => {
		if (!runtimeReady || !targetId || !attemptId) return;
		let active = true;
		setCapacityError("");
		setCheckingCapacity(true);
		void api.cloudMpiRecommendation({ project, taskId }, targetId, attemptId).then(value => {
			if (active) setRecommendation(value);
		}, error => {
			if (!active) return;
			setRecommendation(undefined);
			setCapacityError(error instanceof Error ? error.message.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:[\w-]+['"]?:\s*(?:Error:\s*)?/, "") : String(error));
		}).finally(() => { if (active) setCheckingCapacity(false); });
		return () => { active = false; };
	}, [api, project, taskId, targetId, attemptId, setupFingerprint, runtimeReady, runtimeObservedAt, capacityRefresh]);
	const reviewed = runtimeReady && !checkingCapacity && !capacityError && recommendation?.targetId === target?.id && recommendation?.attemptId === attemptId &&
		recommendation?.setupFingerprint === setupFingerprint ? recommendation : undefined;
	const jobId = job?.id;
	const monitoring = !!job && !busy && !trialError && canObserve(job);
	const needsReceipt = job?.status === "succeeded" && !job.mpiTrialReceipt;
	useEffect(() => {
		if (!monitoring || !jobId) return;
		return observeCloudJob(() => api.reconnectCloudJob({ project, taskId }, jobId), current => {
			if (current.id !== jobId || current.request.kind !== "mpi-trial") return false;
			onJob(current);
			return canObserve(current);
		}, error => setTrialError(error instanceof Error ? error.message : String(error)), needsReceipt);
	}, [api, project, taskId, jobId, monitoring, needsReceipt, onJob]);
	const trial = job?.request.kind === "mpi-trial" ? job.request : undefined;
	const receipt = job?.mpiTrialReceipt;
	const matches = !!reviewed && !!receipt && receipt.capacity.destinationIdentity === reviewed.capacity.destinationIdentity &&
		receipt.trial.attemptId === reviewed.attemptId && receipt.trial.setupFingerprint === reviewed.setupFingerprint &&
		receipt.trial.meshSha256 === reviewed.mesh.meshSha256 && receipt.trial.inputsSha256 === reviewed.mesh.inputsSha256;
	const winner = matches && receipt.groups.length === 2 && receipt.groups[0].msPerIteration !== receipt.groups[1].msPerIteration
		? [...receipt.groups].sort((a, b) => a.msPerIteration - b.msPerIteration)[0] : undefined;
	const apply = (ranks: number, measured: boolean) => void run(async () => {
		const fresh = await readRecommendation();
		const selected = measured ? ranks : fresh.recommendedRanks;
		if (!selected || selected > fresh.maxRanks || measured && (!receipt || receipt.capacity.destinationIdentity !== fresh.capacity.destinationIdentity ||
			receipt.trial.setupFingerprint !== fresh.setupFingerprint || receipt.trial.attemptId !== fresh.attemptId ||
			receipt.trial.meshSha256 !== fresh.mesh.meshSha256 || receipt.trial.inputsSha256 !== fresh.mesh.inputsSha256))
			throw new Error("The runtime, checked mesh or available resources changed. Review the current MPI recommendation.");
		onApply({ ranks: selected, memoryGiB: estimateCloudJobMemoryGiB("solve", fresh.mesh.cells, selected) });
	});
	const prepare = (fields: FormData) => {
		if (!reviewed || !target || !attemptId) return;
		const cores = Number(fields.get("trial-ranks"));
		void run(async () => onJob(await api.prepareCloudJob(scope, {
			kind: "mpi-trial", targetId: target.id, attemptId, ranks: [1, cores], cores,
			memoryGiB: estimateCloudJobMemoryGiB("solve", reviewed.mesh.cells, cores),
			iterations: Number(fields.get("trial-iterations")), wallMinutes: Number(fields.get("trial-limit")),
		})));
	};
	const refresh = () => {
		if (!jobId) return;
		void run(async () => {
			setTrialError("");
			onJob(await api.reconnectCloudJob(scope, jobId));
		});
	};
	const interruptible = pending && (job?.status === "preparing" || job?.status === "uploading");
	const cancel = async () => {
		if (!jobId || cancelling) return;
		if (!interruptible) return run(async () => onJob(await api.cancelCloudJob(scope, jobId)));
		setCancelling(true);
		try { onJob(await api.cancelCloudJob(scope, jobId)); }
		catch (error) { setTrialError(error instanceof Error ? error.message : String(error)); }
		finally { setCancelling(false); }
	};
	const approve = () => {
		if (!jobId || !job?.approvalDigest) return;
		const approvalDigest = job.approvalDigest;
		void run(async () => onJob(await api.approveCloudJob(scope, { jobId, approvalDigest })));
	};
	const approvalMatches = trial?.targetId === target?.id && trial?.attemptId === attemptId &&
		job?.offer?.mpi?.setupFingerprint === setupFingerprint;
	const canPrepare = !!reviewed?.mesh.regions && reviewed.maxRanks >= 2 && (!job || replaceable.has(job.status));
	const mayResume = job?.status === "preparing" || job?.status === "uploading" || job?.status === "submission-unknown" && job.canResumeSubmission;
	const trialsWall = Math.min(CLOUD_MPI_TRIAL_MAX_MINUTES, target?.maxWallMinutes ?? CLOUD_MPI_TRIAL_MAX_MINUTES);

	return <div className="cloud-job-receipt" aria-label="Colab MPI trial and recommendation">
		<h4>Colab MPI trial and recommendation</h4>
		{target && attemptId && runtimeReady && <button type="button" disabled={busy || checkingCapacity} onClick={() => setCapacityRefresh(value => value + 1)}>
			{capacityError ? "Retry MPI recommendation" : reviewed ? "Refresh MPI recommendation" : "Check MPI recommendation"}
		</button>}
		{checkingCapacity && runtimeReady && <p role="status">Checking MPI capacity for the accepted mesh</p>}
		{capacityError && runtimeReady && <p role="alert">{capacityError}</p>}
		{reviewed && <div>
			{reviewed.recommendedRanks
				? <p>Recommended MPI ranks · <strong>{reviewed.recommendedRanks}</strong> · Estimated memory {cloudNumber(reviewed.memoryEstimateGiB!)} GiB</p>
				: <p>Available resources are insufficient for this checked mesh.</p>}
			<ul>{reviewed.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
			{reviewed.recommendedRanks !== undefined && <button type="button" disabled={busy}
				onClick={() => apply(reviewed.recommendedRanks!, false)}>Apply recommendation to solve resources</button>}
		</div>}
		{reviewed && canPrepare && <form className="cloud-job-form" onSubmit={event => {
			event.preventDefault();
			if (!busy) prepare(new FormData(event.currentTarget));
		}}>
			<p>Compare one rank with a second rank count on the same checked mesh and initial fields.</p>
			<label>Compare 1 rank with
				<input type="number" name="trial-ranks" min={2} max={reviewed.maxRanks} step={1} required disabled={busy}
					defaultValue={Math.max(2, reviewed.recommendedRanks ?? 1)} />
			</label>
			<label>Iterations per comparison
				<input type="number" name="trial-iterations" min={1} max={CLOUD_MPI_TRIAL_MAX_ITERATIONS} step={1} required disabled={busy} defaultValue={20} />
			</label>
			<label>Total trial time limit (minutes)
				<input type="number" name="trial-limit" min={1} max={trialsWall} step={1} required disabled={busy} defaultValue={Math.min(5, trialsWall)} />
			</label>
			<button type="submit" disabled={busy}>Prepare MPI trial</button>
		</form>}
		{reviewed && (!reviewed.mesh.regions || reviewed.maxRanks < 2) &&
			<p>A comparison needs measured counts for all regions and capacity for at least two ranks.</p>}
		{trial && job && <div>
			<p role="status"><strong>{cloudJobStatusLabel(job)}</strong> · {job.message}</p>
			<p>Trial <code>{job.id}</code> · MPI ranks {trial.ranks.join(" and ")} · {trial.iterations} iterations per group · {trial.wallMinutes} minute total limit</p>
			{job.offer?.mpi && <dl>
				<dt>Colab runtime</dt><dd>{job.offer.target.label} · <code>{job.offer.mpi.capacity.destinationIdentity}</code></dd>
				<dt>Checked mesh</dt><dd>{cloudNumber(job.offer.cells)} cells · <code>{job.offer.mpi.mesh.meshSha256}</code></dd>
				<dt>Setup</dt><dd><code>{job.offer.mpi.setupFingerprint}</code></dd>
				<dt>Frozen Case inputs</dt><dd><code>{job.offer.mpi.mesh.inputsSha256}</code></dd>
				{job.status === "awaiting-approval" && <><dt>Transfer and memory</dt><dd>{mib(job.offer.inputBytes)} · {trial.memoryGiB} GiB estimated</dd></>}
			</dl>}
			{job.progress && job.progress.totalBytes > 0 && <label>Trial transfer · {mib(job.progress.bytes)} of {mib(job.progress.totalBytes)}
				<progress value={job.progress.bytes} max={job.progress.totalBytes} />
			</label>}
			{job.status === "awaiting-approval" && <>
				<p>Approval uploads these inputs and starts the bounded comparison. Both groups use the same write settings, capped iterations and disabled function objects.</p>
				{!approvalMatches && <p>Select the reviewed runtime and checked mesh to approve this trial.</p>}
				<button type="button" className="primary" disabled={busy || !approvalMatches} onClick={approve}>Approve and start MPI trial</button>
			</>}
			{!receipt && (job.disconnected || observable.has(job.status) || needsReceipt) &&
				<button type="button" disabled={busy} onClick={refresh}>Refresh MPI trial status</button>}
			{mayResume && <button type="button" disabled={busy} onClick={() => void run(async () => onJob(await api.resumeCloudJob(scope, job.id)))}>
				{job.status === "preparing" ? "Resume trial preparation" : "Resume approved trial"}
			</button>}
			{cancellable.has(job.status) && <button type="button" disabled={cancelling || busy && !interruptible} onClick={() => void cancel()}>Cancel MPI trial</button>}
		</div>}
		{receipt && <div>
			<h5>Verified MPI trial metrics</h5>
			<p>{cloudNumber(receipt.capacity.cpuQuotaCores)} effective CPU cores · {cloudNumber(receipt.capacity.memoryAvailableGiB)} GiB available RAM · {mib(receipt.capacity.diskFreeBytes)} free disk at trial start</p>
			<table>
				<thead><tr><th>Ranks</th><th>Iterations</th><th>Solver ms</th><th>ms/iteration</th><th>Decompose ms</th><th>Sampled peak RSS</th><th>Work Case on disk</th></tr></thead>
				<tbody>{receipt.groups.map(group => <tr key={group.ranks}>
					<td>{group.ranks}</td><td>{group.iterations}</td><td>{cloudNumber(group.elapsedMs)}</td><td>{cloudNumber(group.msPerIteration)}</td>
					<td>{cloudNumber(group.decompositionMs)}</td><td>{mib(group.peakSampledSolverTreeRssBytes)} ({group.rssSamples} samples)</td><td>{mib(group.workCaseAllocatedBytes)}</td>
				</tr>)}</tbody>
			</table>
			<p>Solver time includes process startup. Sampled RSS sums the solver process tree and can include shared pages more than once. Disk measures allocated blocks in each completed trial Case.</p>
			{winner && <button type="button" disabled={busy || winner.ranks > reviewed!.maxRanks} onClick={() => apply(winner.ranks, true)}>
				Apply faster trial rank count ({winner.ranks})
			</button>}
		</div>}
		{trialError && <p role="alert">{trialError}</p>}
	</div>;
}
