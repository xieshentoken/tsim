import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudJobPanelStatus, ThermalApi } from "../../shared/api.ts";
import type { CloudJobRequest, CloudJobStatus, CloudJobView } from "../../shared/cloud-job.ts";
import { assessCloudCapacity, estimateCloudJobMemoryGiB } from "../../shared/cloud-capacity.ts";
import type { GuidedMeshView } from "../../shared/guided-mesh.ts";
import type { WorkflowScope, WorkflowView } from "../../shared/simulation-workflow.ts";
import { cloudJobStatusLabel, cloudMeshMatchesSetup } from "./cloud-job-display.ts";
import { observeCloudJob } from "./cloud-job-observation.ts";
import { CloudMpiPanel } from "./CloudMpiPanel.tsx";
import { CloudCapacitySummary } from "./CloudCapacitySummary.tsx";
import { CloudJobResourcesForm, cloudNumber, defaultCloudMemoryGiB, type CloudFormLimits } from "./CloudJobResourcesForm.tsx";
import { CloudTemperaturePreview } from "./CloudTemperaturePreview.tsx";
import { CloudColabRuntimeSettings, CloudColabRuntimeStatus } from "./CloudColabRuntimeSettings.tsx";
import { CloudResidentMeshReceipt } from "./CloudResidentMeshReceipt.tsx";

const observable = new Set<CloudJobStatus>(["queued", "running", "submission-unknown", "cancelling"]);
const cancellable = new Set<CloudJobStatus>(["preparing", "awaiting-approval", "uploading", "submission-unknown", "queued", "running", "cancelling"]);
const replaceable = new Set<CloudJobStatus>(["cancelled", "failed", "timed-out", "imported"]);
const needingAcceptance = (job?: CloudJobView) => job?.status === "succeeded" && job.request.kind === "mesh" &&
	job.request.retainOnTarget === true && !job.residentMesh;
const needingPreview = (job?: CloudJobView) => job?.status === "succeeded" && job.request.kind !== "mesh" && !job.resultPreview &&
	(!job.previewStatus || job.previewStatus === "loading");
const canObserve = (job?: CloudJobView) => !!job && !job.disconnected &&
	(observable.has(job.status) || needingPreview(job) || needingAcceptance(job));
const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error))
	.replace(/^(?:Error:\s*)?Error invoking remote method ['"]?thermal:[\w-]+['"]?:\s*(?:Error:\s*)?/, "");
const usageText = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 });
const mib = (bytes: number) => `${cloudNumber(bytes / 1048576)} MiB`;
const errorStatus = (message: string) => <p role="alert" className="workflow-read-error">{message}</p>;

export function CloudJobPanel({ api, scope: { project, taskId }, setup, solve, acceptedCells, runId, guidedMesh, disabled, onPending, onJobChange, onSetupChanged, onReturned }: {
	api: ThermalApi;
	scope: WorkflowScope;
	setup?: { hash: string; revision: number };
	solve?: { attemptId: string; memoryEstimateGiB?: number };
	acceptedCells?: number;
	runId?: string;
	guidedMesh?: GuidedMeshView;
	disabled: boolean;
	onPending(pending: boolean): void;
	onJobChange(job: CloudJobView | undefined): void;
	onSetupChanged(): Promise<void>;
	onReturned(view: WorkflowView): void;
}) {
	const [snapshot, setSnapshot] = useState<CloudJobPanelStatus>();
	const [configuring, setConfiguring] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [reload, setReload] = useState(0);
	const [cancelling, setCancelling] = useState(false);
	const [formSizing, setFormSizing] = useState<{ key: string; limits: CloudFormLimits }>();
	const [retainMesh, setRetainMesh] = useState(true);
	const [replacingJobId, setReplacingJobId] = useState<string>();
	const [mpiSelection, setMpiSelection] = useState<{ key: string; ranks: number; memoryGiB: number }>();
	const updateTrial = useCallback((result: CloudJobView) => {
		setSnapshot(old => old?.mpiTrial?.id === result.id && old.mpiTrial.updatedAt > result.updatedAt
			? old : { ...old, mpiTrial: result });
	}, []);
	const [meshChoice, setMeshChoice] = useState<{ identity: string; optionId: string }>();
	const claimed = useRef(false);
	const cancelClaimed = useRef(false);
	const generation = useRef(0);
	const observation = useRef<{ key: string; version: number; reply: Promise<CloudJobView> } | undefined>(undefined);
	const job = snapshot?.job;
	const target = snapshot?.target;
	const meshJob = job?.request.kind === "mesh";
	const retainOnTarget = job?.request.kind === "mesh" && job.request.retainOnTarget === true;
	const residentSolve = job?.request.kind === "resident-solve";
	const residentMesh = job?.residentMesh;
	const residentMatches = cloudMeshMatchesSetup(residentMesh, setup);
	const needsAcceptance = needingAcceptance(job);
	const resultPreview = job?.resultPreview;
	const needsPreview = needingPreview(job);
	const setupHash = setup?.hash;
	const setupRevision = setup?.revision;
	const guidedMeshIdentity = guidedMesh?.identity;
	const hasMeshEstimate = !!guidedMesh?.report;
	useEffect(() => onJobChange(job), [job, onJobChange]);

	// Load the persisted receipt on open and surface byte progress during a transfer.
	useEffect(() => {
		let active = true;
		let reading = false;
		const read = async () => {
			if (reading) return;
			reading = true;
			const version = generation.current;
			try {
				const current = await api.cloudJobStatus({ project, taskId });
				if (active && version === generation.current) setSnapshot(old =>
					old?.job && current.job?.id === old.job.id && old.job.updatedAt > current.job.updatedAt
						? { ...current, job: old.job } : current);
			} catch (problem) {
				if (active && version === generation.current && !pending) setError(describeError(problem));
			} finally { reading = false; }
		};
		void read();
		const timer = pending ? window.setInterval(() => void read(), 800) : undefined;
		return () => { active = false; window.clearInterval(timer); };
	}, [api, project, taskId, disabled, pending, reload, setupHash, setupRevision, guidedMeshIdentity, hasMeshEstimate]);

	// Observation reconciles the saved job and gives the bounded result preview priority.
	const monitoring = canObserve(job) && !disabled && !pending && !error;
	const jobId = job?.id;
	useEffect(() => {
		if (!monitoring || !jobId) return;
		let version = generation.current;
		const key = JSON.stringify([project, taskId, jobId]);
		return observeCloudJob(async () => {
			if (claimed.current) return;
			let flight = observation.current;
			if (!flight || flight.key !== key) {
				flight = { key, version: generation.current, reply: api.reconnectCloudJob({ project, taskId }, jobId) };
				observation.current = flight;
			}
			version = flight.version;
			try {
				const current = await flight.reply;
				if (version !== generation.current) return;
				if (current.id !== jobId) throw new Error("The cloud status belongs to a different job.");
				return current;
			} catch (problem) {
				if (version === generation.current) throw problem;
			} finally {
				if (observation.current === flight) observation.current = undefined;
			}
		}, current => {
			if (version !== generation.current) return true;
			setSnapshot(old => old?.job?.id === jobId ? { ...old, job: current } : old);
			return canObserve(current);
		}, problem => {
			if (version === generation.current) setError(describeError(problem));
		}, needsPreview || needsAcceptance);
	}, [api, project, taskId, jobId, monitoring, needsPreview, needsAcceptance]);

	const run = async (operation: () => Promise<void>) => {
		if (claimed.current || disabled) return;
		claimed.current = true;
		generation.current++;
		setPending(true);
		onPending(true);
		setError("");
		try { await operation(); }
		catch (problem) { if (!cancelClaimed.current) setError(describeError(problem)); }
		finally {
			generation.current++;
			claimed.current = false;
			setPending(false);
			onPending(false);
		}
	};
	const scope = { project, taskId };
	const updateJob = async (next: Promise<CloudJobView>) => {
		const result = await next;
		setSnapshot(old => ({ ...old, job: result }));
	};
	const canInterrupt = pending && (job?.status === "preparing" || job?.status === "uploading");
	const cancel = async () => {
		if (!job || cancelClaimed.current) return;
		if (!canInterrupt) {
			await run(() => updateJob(api.cancelCloudJob(scope, job.id)));
			return;
		}
		cancelClaimed.current = true;
		setCancelling(true);
		try { await updateJob(api.cancelCloudJob(scope, job.id)); }
		catch (problem) { setError(describeError(problem)); }
		finally {
			cancelClaimed.current = false;
			setCancelling(false);
		}
	};
	const busy = disabled || pending || cancelling;
	const showConnection = configuring || (!!snapshot && !target);
	const runtimeReady = snapshot?.colabRuntime?.targetId !== target?.id ||
		snapshot?.colabRuntime?.openFoamReady !== false;
	const mayCreate = !job || replaceable.has(job.status);
	const isSameMesh = job?.request.kind === "mesh" && !!setup && job.request.specHash === setup.hash && job.request.revision === setup.revision;
	const isSameSolve = job?.request.kind === "resident-solve"
		? residentMatches && job.request.meshJobId === residentMesh?.jobId && job.request.targetId === residentMesh?.targetId
		: !!job && job.request.kind !== "mesh" && !!solve && job.request.attemptId === solve.attemptId;
	const residentForSolve = residentMatches && residentMesh && (meshJob || job?.status !== "imported") ? residentMesh : undefined;
	const localForSolve = residentForSolve ? undefined : solve;
	const originalAvailable = !!residentForSolve && target?.id === residentForSolve.targetId;
	const mayReplaceMesh = !!job && mayCreate && !!residentForSolve && !!snapshot?.meshEligibility?.eligible &&
		(residentSolve || !originalAvailable);
	const replacingMesh = mayReplaceMesh && replacingJobId === job.id;
	const maySolve = !replacingMesh && (!!localForSolve || originalAvailable);
	const mayMesh = !!setup && (!residentForSolve || replacingMesh) && !localForSolve && !acceptedCells && snapshot?.meshEligibility?.eligible;
	const meshOptions = guidedMesh?.report?.options.filter(option => option.scheme === "rectilinear" && option.available) ?? [];
	const meshOption = meshOptions.find(option => meshChoice && meshChoice.identity === guidedMeshIdentity && option.id === meshChoice.optionId)
		?? meshOptions.find(option => option.id === guidedMesh?.selected?.id);
	const guidedSelectionRequired = !!guidedMesh && !meshOptions.length && guidedMesh.selected?.scheme !== "rectilinear";
	const offer = job?.offer;
	const usage = offer?.accountUsage;
	const approvalDigest = job?.approvalDigest;
	const rectilinearChoice = meshOption ?? (guidedMesh?.selected?.scheme === "rectilinear" ? guidedMesh.selected : undefined);
	const estimatedCells = rectilinearChoice?.cells ?? guidedMesh?.selected?.cells ?? (meshJob && isSameMesh ? offer?.cells : undefined);
	const reviewedSolverJob = isSameSolve && !mayCreate ? job : undefined;
	const currentPreview = !mayCreate || (runId && job?.runId === runId) ? resultPreview : undefined;
	const mpiKey = `${target?.id}:${localForSolve?.attemptId}:${setupHash}`;
	const actualCells = replacingMesh ? undefined : residentForSolve?.cells ?? acceptedCells ?? reviewedSolverJob?.offer?.cells;
	const estimatedMeshMemoryGiB = mayMesh && rectilinearChoice ? estimateCloudJobMemoryGiB("mesh", rectilinearChoice.cells, 1) : undefined;
	const suggestedMemoryGiB = maySolve ? actualCells !== undefined ? estimateCloudJobMemoryGiB("solve", actualCells, 1)
		: localForSolve?.memoryEstimateGiB : estimatedMeshMemoryGiB;
	const formMode = maySolve ? residentForSolve ? "solve-resident" : "solve-local" : retainMesh ? "mesh-resident" : "mesh-local";
	const formKey = `${target?.id}:${replacingMesh ? "new-mesh" : residentForSolve?.jobId ?? localForSolve?.attemptId ?? setupHash}:${job?.id ?? ""}:${meshOption?.id ?? ""}`;
	const draftLimits = maySolve && target && mayCreate ? formSizing?.key === formKey ? formSizing.limits : {
		cores: 1, memoryGiB: defaultCloudMemoryGiB(target, suggestedMemoryGiB),
	} : undefined;
	if (!setup && !job && !error) return null;
	const assessment = assessCloudCapacity({
		cells: actualCells ?? estimatedCells,
		cellBasis: actualCells !== undefined ? "accepted" : estimatedCells !== undefined ? "estimated" : undefined,
		rectilinear: !!rectilinearChoice || (meshJob && isSameMesh),
		cores: draftLimits?.cores ?? reviewedSolverJob?.request.cores ?? 1,
		local: snapshot?.localCapacity,
		targetMemoryGiB: (reviewedSolverJob?.offer?.target ?? target)?.maxMemoryGiB,
		requestedMemoryGiB: draftLimits?.memoryGiB ?? reviewedSolverJob?.request.memoryGiB,
		inputBytes: reviewedSolverJob?.offer?.inputBytes,
		fullResultBytes: currentPreview?.fullResultBytes,
		previewPoints: currentPreview?.samples.length,
	});
	const prepare = (limits: CloudFormLimits) => {
		if (!target || !mayCreate) return;
		const resources = { targetId: target.id, ...limits };
		let request: CloudJobRequest;
		if (residentForSolve && !replacingMesh) {
			if (target.id !== residentForSolve.targetId) return;
			request = { ...resources, kind: "resident-solve", meshJobId: residentForSolve.jobId };
		} else if (localForSolve) request = { ...resources, attemptId: localForSolve.attemptId };
		else {
			if (!setup || !mayMesh || guidedSelectionRequired) return;
			if (meshOptions.length && (!meshOption || !guidedMeshIdentity)) return;
			request = { ...resources, cores: 1, kind: "mesh", revision: setup.revision, specHash: setup.hash,
				...(retainMesh ? { retainOnTarget: true } : {}),
				...(meshOption && guidedMeshIdentity ? { meshOption: { identity: guidedMeshIdentity, optionId: meshOption.id } } : {}) };
		}
		void run(async () => {
			try { await updateJob(api.prepareCloudJob(scope, request)); }
			finally { if (request.kind === "mesh") await onSetupChanged(); }
		});
	};
	const previewRetry = !meshJob && job?.status === "succeeded" && !resultPreview && (job.previewStatus === "unavailable" || job.disconnected);
	const staleReturn = (meshJob && !isSameMesh) || (residentSolve && !isSameSolve);
	const canApprove = meshJob ? isSameMesh : isSameSolve;
	const approvalText = meshJob ? "Approval sends the frozen mesh recipe and starts one mesh-only job on this runtime."
		: residentSolve ? "Approval sends the solver inputs and starts one solve using the accepted mesh on its original runtime."
			: "Approval sends the accepted mesh and starts one solver job on this runtime.";
	const approvalLabel = meshJob ? "Approve and submit cloud mesh" : residentSolve
		? "Approve and submit in-place cloud solve" : "Approve and submit cloud solve";
	return <section className="workflow-receipt cloud-job-panel" aria-label="Cloud computation (Colab CLI)">
		<h3>Cloud computation (Colab CLI)</h3>
		{mayReplaceMesh && !replacingMesh && <button type="button" disabled={busy}
			onClick={() => setReplacingJobId(job.id)}>Choose a new cloud mesh</button>}
		{replacingMesh && <div>
			<p>Prepare a new mesh for review and approval. The previous mesh receipt stays in this task.</p>
			<button type="button" disabled={busy} onClick={() => setReplacingJobId(undefined)}>Back to accepted mesh</button>
		</div>}
		{mayCreate && mayMesh && meshOptions.length > 0 && <label>Cloud mesh resolution
			<select aria-label="Cloud mesh resolution" value={meshOption?.id ?? ""} disabled={busy}
				onChange={event => guidedMeshIdentity && setMeshChoice({ identity: guidedMeshIdentity, optionId: event.currentTarget.value })}>
				<option value="" disabled>Choose a resolution</option>
				{meshOptions.map(option => <option key={option.id} value={option.id}>{option.label} · {cloudNumber(option.cells)} estimated cells</option>)}
			</select>
		</label>}
		{mayCreate && mayMesh && !guidedSelectionRequired && <label>Cloud mesh destination
			<select aria-label="Cloud mesh destination" value={retainMesh ? "runtime" : "local"} disabled={busy}
				onChange={event => setRetainMesh(event.currentTarget.value === "runtime")}>
				<option value="runtime">Keep mesh on runtime for in-place solving</option>
				<option value="local">Download mesh for local acceptance</option>
			</select>
		</label>}
		{residentMesh && <CloudResidentMeshReceipt mesh={residentMesh} matchesSetup={residentMatches} />}
		<CloudCapacitySummary assessment={assessment} />
		{target && target.id !== offer?.target.id && <p>Selected target <strong>{target.label}</strong></p>}
		{!showConnection && snapshot && <button type="button" disabled={busy} onClick={() => setConfiguring(true)}>Change Colab runtime</button>}
		{snapshot?.configurationMessage && errorStatus(snapshot.configurationMessage)}
		{!snapshot && error && <button type="button" disabled={busy} onClick={() => { setError(""); setReload(value => value + 1); }}>Reload saved cloud job</button>}
		{snapshot && <CloudColabRuntimeStatus api={api} scope={scope} busy={busy} run={run}
			onSnapshot={setSnapshot} status={snapshot} />}
		{showConnection && <CloudColabRuntimeSettings api={api} scope={scope} busy={busy} run={run}
			onSnapshot={setSnapshot} status={snapshot} onClose={() => setConfiguring(false)} />}
		{mayCreate && residentForSolve && !replacingMesh && !maySolve && <p>Connect the mesh’s original runtime to prepare an in-place solve.</p>}
		{(snapshot?.mpiAvailable && localForSolve && target || snapshot?.mpiTrial) && <CloudMpiPanel
			key={mpiKey} api={api} scope={scope} target={snapshot?.mpiAvailable ? target : undefined}
			attemptId={localForSolve?.attemptId} setupFingerprint={setupHash} runtimeReady={runtimeReady}
			runtimeObservedAt={snapshot?.colabRuntime?.observedAt} job={snapshot?.mpiTrial}
			busy={busy} pending={pending} run={run} onJob={updateTrial}
			onApply={selection => setMpiSelection({ key: mpiKey, ...selection })} />}
		{target && mayCreate && (maySolve || mayMesh && !guidedSelectionRequired) && <CloudJobResourcesForm
			key={formKey} target={target} memoryEstimateGiB={suggestedMemoryGiB} disabled={busy} onPrepare={prepare}
			mode={formMode} mpiSelection={formMode === "solve-local" && mpiSelection?.key === mpiKey ? mpiSelection : undefined}
			ready={runtimeReady && (maySolve || !meshOptions.length || !!meshOption)}
			onSizing={limits => setFormSizing({ key: formKey, limits })} />}
		{mayCreate && estimatedMeshMemoryGiB !== undefined && <p>Estimated cloud mesh memory · {cloudNumber(estimatedMeshMemoryGiB)} GiB (heuristic).
			{target && estimatedMeshMemoryGiB > target.maxMemoryGiB && ` Exceeds the selected runtime’s ${cloudNumber(target.maxMemoryGiB)} GiB capacity.`}
		</p>}
		{mayCreate && !residentForSolve && !localForSolve && !acceptedCells && setup && snapshot && (!mayMesh || guidedSelectionRequired) && <p>
			{snapshot.meshEligibility?.reason ?? "Estimate a supported rectilinear mesh resolution before preparing a cloud mesh."}
		</p>}
		{job && <div className="cloud-job-receipt">
			<p role="status"><strong>{cloudJobStatusLabel(job)}</strong>{job.disconnected && " · Connection interrupted"} · {job.message}</p>
			<p>Cloud job <code>{job.id}</code>{job.remoteJobId && job.remoteJobId !== job.id && <> · Runtime job <code>{job.remoteJobId}</code></>}</p>
			{offer && <div>
				<p>Job target <strong>{offer.target.label}</strong></p>
				<p>{cloudNumber(offer.cells)} {meshJob ? "estimated mesh cells" : "mesh cells"} · {mib(offer.inputBytes)} to transfer{residentSolve && " (solver inputs)"} · CPU × {job.request.cores} · {job.request.memoryGiB} GiB required RAM · {job.request.wallMinutes} minute limit</p>
				<p>Estimated {meshJob ? "mesh" : "solver"} memory · {cloudNumber(offer.estimatedMemoryGiB)} GiB</p>
				<p>{offer.estimatedCost
					? `Estimated cost · ${cloudNumber(offer.estimatedCost.amount)} ${offer.estimatedCost.currency}`
					: usage ? "Job price is unknown." : "Cost and Colab quota usage are unknown."}</p>
				{usage && <>
					<p>Colab account usage · {cloudNumber(usage.computeUnitsPerHour)} CU/hour across {cloudNumber(usage.activeAssignments)} active {usage.activeAssignments === 1 ? "instance" : "instances"} · Sampled <time dateTime={usage.observedAt}>{new Date(usage.observedAt).toLocaleString()}</time></p>
					{usage.activeAssignments === 1 && <p>If the sampled rate holds for {job.request.wallMinutes} minutes, the account would use about {usageText.format(usage.computeUnitsPerHour * (job.request.wallMinutes / 60))} CU.</p>}
				</>}
			</div>}
			{job.elapsedSeconds !== undefined && <p>Elapsed time · {cloudNumber(job.elapsedSeconds)} s</p>}
			{job.progress && job.progress.totalBytes > 0 && <label>Transfer · {mib(job.progress.bytes)} of {mib(job.progress.totalBytes)}
				<progress value={job.progress.bytes} max={job.progress.totalBytes} />
			</label>}
			{job.status === "awaiting-approval" && offer && approvalDigest && <>
				<p>{approvalText}</p>
				{retainOnTarget && <p>The runtime will keep the mesh. This task receives the acceptance receipt.</p>}
				{!canApprove && <p>{meshJob || residentSolve ? "Open the matching setup to approve this job."
					: "Open the matching accepted mesh to approve this job."}</p>}
				<button type="button" className="primary" disabled={busy || !canApprove}
					onClick={() => void run(() => updateJob(api.approveCloudJob(scope, { jobId: job.id, approvalDigest })))}>
					{approvalLabel}
				</button>
			</>}
			{resultPreview && <>
				<CloudTemperaturePreview preview={resultPreview} />
				{job.status !== "imported" && <p>The preview is saved on this device. Download {residentSolve ? "the mesh and full fields" : "the full fields"} to verify the run and enable reporting.</p>}
			</>}
			{needsAcceptance && !job.disconnected && !error && <p role="status">Checking the remote mesh acceptance receipt</p>}
			{needsPreview && !job.disconnected && !error && <p role="status">Downloading lightweight temperature preview</p>}
			{previewRetry && <p>{job.previewMessage ?? "The temperature preview is unavailable. The full result can still be downloaded."}</p>}
			{job.status === "submission-unknown" && job.canResumeSubmission && <p>Resume checks the original runtime and uses the same approved job ID.</p>}
			<div className="workflow-actions">
				{previewRetry && <button type="button" disabled={busy} onClick={() => void run(() => updateJob(api.reconnectCloudJob(scope, job.id)))}>Refresh temperature preview</button>}
				{!previewRetry && (observable.has(job.status) || needsAcceptance || job.disconnected && !replaceable.has(job.status)) &&
					<button type="button" disabled={busy} onClick={() => void run(() => updateJob(api.reconnectCloudJob(scope, job.id)))}>Refresh cloud job status</button>}
				{(job.status === "preparing" || job.status === "uploading" || job.status === "submission-unknown" && job.canResumeSubmission) &&
					<button type="button" disabled={busy} onClick={() => void run(() => updateJob(api.resumeCloudJob(scope, job.id)))}>
						{job.status === "preparing" ? "Resume preparation" : job.status === "uploading" ? "Resume approved transfer" : "Resume same job"}
					</button>}
				{cancellable.has(job.status) &&
					<button type="button" disabled={cancelling || busy && !canInterrupt} onClick={() => void cancel()}>Cancel cloud job</button>}
				{meshJob && job.status === "succeeded" && <button type="button" disabled={busy} onClick={() => void cancel()}>Discard mesh return</button>}
				{(job.status === "succeeded" || job.status === "downloading") &&
					<button type="button" className="primary" disabled={busy || staleReturn || (!!needsPreview && !job.disconnected && !error)} onClick={() => void run(async () => {
						const result = await api.retrieveCloudJob(scope, job.id);
						setSnapshot(old => ({ ...old, job: result.job }));
						onReturned(result.view);
					})}>{retainOnTarget ? "Retrieve cloud mesh acceptance" : meshJob ? "Download and check cloud mesh" : "Download and verify full results"}</button>}
			</div>
			{job.status === "imported" && meshJob && (residentMesh && residentMatches && !replacingMesh
				? <p>Prepare and approve an in-place solve to use the accepted mesh on this runtime.</p>
				: !retainOnTarget && <p>The cloud mesh passed the task’s acceptance checks. Review Mesh above when ready to approve a solver run.</p>)}
			{job.status === "imported" && !meshJob && job.runId && <p>Use Open result to see the verified temperatures. To generate a report, send <code>/reportsim {job.runId}</code> in this task.</p>}
		</div>}
		{error && errorStatus(error)}
	</section>;
}
