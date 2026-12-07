import { useEffect, useRef, useState } from "react";
import type { CadMapping } from "../../../collaboration/cad-mapping.ts";
import type { BrowserCadModelImport, CollaborationApi, CollaborationCandidateItem, CollaborationConnection, CollaborationDetails, CollaborationResult, CollaborationTarget } from "../../shared/collaboration.ts";
import { AutomaticStepProgress, AutomaticStepSource } from "./AutomaticStep.tsx";
import { BrowserStep } from "./BrowserStep.tsx";
import { CadMappingForm } from "./CadMappingForm.tsx";
import { ContinuationStatus } from "./ContinuationStatus.tsx";
import { requestStatus } from "./HandoffList.tsx";
import { ResultEvidence } from "./ResultEvidence.tsx";
import { kindLabel, SharedSnapshot } from "./SharedSnapshot.tsx";

const validationStatus = {
	ready: "Validated",
	needs_changes: "Needs changes",
	conflict: "Version conflict",
} as const;

const decisionStatus = {
	applying: "Applying",
	applied: "Adopted",
	uncertain: "Adoption needs review",
	rejected: "Rejected",
} as const;

function candidateStatus(candidate: CollaborationCandidateItem, revision: number): string {
	if (candidate.decision !== "none") return decisionStatus[candidate.decision];
	if (candidate.revision !== revision) return "Previous revision";
	return candidate.validation ? validationStatus[candidate.validation] : "Received";
}

export function RequestView({ api, target, requestId, taskTitle, busy, connection, onConnection, onBack, onOpenRun, onModelImported, onConfigureModel, onRevise }: {
	api: CollaborationApi;
	target: CollaborationTarget;
	requestId: string;
	taskTitle: string;
	busy: boolean;
	connection: CollaborationConnection;
	onConnection: (connection: CollaborationConnection) => void;
	onBack: () => void;
	onOpenRun: (runId: string) => Promise<void>;
	onModelImported: () => void;
	onConfigureModel: (path: string) => void;
	onRevise: (details: CollaborationDetails) => void;
}) {
	const { project, taskId } = target;
	const [details, setDetails] = useState<CollaborationDetails>();
	const [result, setResult] = useState<CollaborationResult>();
	const [pending, setPending] = useState(true);
	const actionInFlight = useRef(false);
	const [error, setError] = useState<string>();
	const [notice, setNotice] = useState<string>();
	const [importedModel, setImportedModel] = useState<{ resultId: string; model: BrowserCadModelImport }>();
	const [confirmation, setConfirmation] = useState<"revoke" | "reject">();
	const [reviewedWarnings, setReviewedWarnings] = useState(false);
	const [automaticStepForRevision, setAutomaticStepForRevision] = useState<number>();
	const [browserReceipt, setBrowserReceipt] = useState<{ revision: number; resultId: string }>();
	const refreshedStepReceipt = useRef<string | undefined>(undefined);
	const [continuationInstructions, setContinuationInstructions] = useState("");
	const [continuationRefreshError, setContinuationRefreshError] = useState<string>();
	const resultId = result?.candidate.resultId;
	const continuation = result?.continuation;
	const continuationActive = continuation?.active === true;
	const binding = details?.request.binding;
	const shared = connection.shared?.requestId === requestId && connection.shared.requestRevision === binding?.requestRevision
		? connection.shared : undefined;
	const automaticReceiptId = shared?.autoStepStatus?.state === "received" ? shared.autoStepStatus.resultId : undefined;
	const browserReceiptId = browserReceipt && browserReceipt.revision === binding?.requestRevision ? browserReceipt.resultId : undefined;
	const receiptId = [browserReceiptId, automaticReceiptId].find(id => id && !details?.candidates.some(candidate => candidate.resultId === id));

	useEffect(() => {
		let current = true;
		void api.details({ project, taskId }, requestId).then(
			value => { if (current) setDetails(value); },
			cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); },
		).finally(() => { if (current) setPending(false); });
		return () => { current = false; };
	}, [api, project, taskId, requestId]);

	useEffect(() => {
		if (!receiptId || pending || refreshedStepReceipt.current === receiptId) return;
		let current = true;
		void api.details({ project, taskId }, requestId).then(value => {
			if (!current) return;
			refreshedStepReceipt.current = receiptId;
			setDetails(value);
		}, () => {
			if (!current) return;
			refreshedStepReceipt.current = receiptId;
			setError("Could not refresh STEP candidates. Use Refresh request to try again.");
		});
		return () => { current = false; };
	}, [api, project, taskId, requestId, receiptId, pending]);

	useEffect(() => {
		if (!resultId || !continuationActive || pending) return;
		let cancelled = false;
		let timer = setTimeout(refreshContinuation, 1500, resultId);
		async function refreshContinuation(id: string) {
			try {
				const next = await api.result({ project, taskId }, requestId, id);
				if (cancelled) return;
				setResult(next);
				setContinuationRefreshError(undefined);
				if (!next.continuation?.active) return;
			} catch (cause) {
				if (!cancelled) setContinuationRefreshError(cause instanceof Error ? cause.message : String(cause));
			}
			if (!cancelled) timer = setTimeout(refreshContinuation, 1500, id);
		}
		return () => { cancelled = true; clearTimeout(timer); };
	}, [api, project, taskId, requestId, resultId, continuationActive, pending]);

	async function run(action: () => Promise<void>) {
		if (pending || actionInFlight.current) return;
		actionInFlight.current = true;
		setError(undefined);
		setNotice(undefined);
		setPending(true);
		try { await action(); }
		catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally {
			actionInFlight.current = false;
			setPending(false);
		}
	}

	async function refresh(resultId = result?.candidate.resultId) {
		const next = await api.details(target, requestId);
		setDetails(next);
		if (resultId && next.candidates.some(item => item.resultId === resultId)) {
			setResult(await api.result(target, requestId, resultId));
		} else setResult(undefined);
		setReviewedWarnings(false);
		setConfirmation(undefined);
		setContinuationRefreshError(undefined);
	}

	async function continueFrom(resultId: string, schedule: () => Promise<void>) {
		try { await schedule(); }
		catch (cause) {
			// Adoption or scheduling may already be durable when the response fails.
			await refresh(resultId).catch(() => {});
			throw cause;
		}
		setContinuationInstructions("");
		await refresh(resultId);
	}

	async function adoptChanges(resultId: string, mapping?: CadMapping) {
		if (!binding) return;
		const outcome = mapping ? await api.adopt(target, binding, resultId, reviewedWarnings, mapping)
			: await api.adopt(target, binding, resultId, reviewedWarnings);
		await refresh(resultId);
		setNotice(outcome === "applied" ? "Adopted into the original task draft." : "Adoption needs review.");
	}

	const published = details?.request.status === "published";
	const active = details?.targetState === "active";
	const canShare = (connection.status === "connected" || connection.status === "awaitingAuthorization") &&
		!!connection.config?.remote?.resourceUrl && !!connection.config.remote.ownerSubject && !!connection.config.remote.clientId &&
		(details?.targetState === "active" || details?.targetState === "inactive");
	const showAutomaticStep = published && active && details.request.kind === "cad";
	const canAllowAutomaticStep = showAutomaticStep && details.cadAutomaticStep?.state === "available" && !details.blockedReason && canShare;
	const allowAutomaticStep = canAllowAutomaticStep && automaticStepForRevision === binding?.requestRevision;
	const browserStepBlocked = !published ? "Publish a CAD handoff to send its STEP file." :
		!active ? "Open the original task to start a browser transfer." :
			details?.blockedReason ?? (connection.status !== "connected" ? "Connect an authorized ChatGPT account to send a STEP file." :
				!shared ? "Allow ChatGPT for this revision before starting a browser transfer." : undefined);
	const report = result?.validation?.validation;
	const proposal = result?.candidate.proposal;
	const isCad = proposal?.kind === "cad";
	const browserDownload = proposal?.kind === "cad" && proposal.cad.kind === "downloadedStep" && !!proposal.cad.browserJob;
	const automaticDownload = browserDownload || (proposal?.kind === "cad" && proposal.cad.kind === "downloadedStep" && !!proposal.cad.automatic);
	const manualDownload = proposal?.kind === "cad" && proposal.cad.kind === "downloadedStep" && !automaticDownload;
	const cadRevision = report?.changes.find(change => change.kind === "cadRevision");
	const selected = result && details?.candidates.find(item => item.resultId === result.candidate.resultId);
	const currentResult = selected?.revision === binding?.requestRevision;
	const canDecide = !!(published && active && currentResult && selected?.decision === "none");
	const canValidate = canDecide && !details?.blockedReason && !report && !busy;
	const canImportModel = browserDownload && canDecide && !details?.blockedReason && !busy;
	const model = importedModel?.resultId === resultId ? importedModel?.model : undefined;
	const canAdopt = canDecide && !details?.blockedReason && report?.status === "ready" && report.changes.length > 0 && !busy && !result?.adoptionBlockedReason;
	const canAdoptAndContinue = !isCad && canAdopt && !result?.continuationBlockedReason;
	const canResume = active && currentResult && selected?.decision === "applied" &&
		!continuationActive && !result?.continuationBlockedReason;
	const correctionAttemptId = canResume && continuation?.canCorrect ? continuation.attemptId : undefined;
	const canContinue = canResume && (!continuation || continuation.retryable === true || !!correctionAttemptId);
	const localInstructions = continuationInstructions.trim();
	const hasWarnings = report?.issues.some(issue => issue.severity === "warning") ?? false;

	useEffect(() => {
		if (!canAllowAutomaticStep) setAutomaticStepForRevision(undefined);
	}, [canAllowAutomaticStep]);

	return <section className="handoff-section" aria-label="Handoff request">
		<div className="row spread">
			<button onClick={onBack} disabled={pending}>Back to handoffs</button>
			<button onClick={() => void run(() => refresh())} disabled={pending}>Refresh request</button>
		</div>
		{pending && <p role="status" className="muted small handoff-feedback">Working…</p>}
		{error && <p role="alert" className="warn handoff-feedback">{error}</p>}
		{notice && <p role="status" className="handoff-feedback">{notice}</p>}
		{details && binding && <>
			<div className="row spread handoff-heading">
				<h3>{kindLabel[details.request.kind]}</h3>
				<span className="handoff-status">{requestStatus[details.request.status]}</span>
			</div>
			<p className="muted small">{taskTitle} · Revision {binding.requestRevision} · <code>{requestId}</code></p>
			{details.blockedReason && <p className="handoff-message">{details.blockedReason}</p>}
			{busy && active && published && <p className="muted small">Wait for the current task operation to finish before validating or adopting.</p>}
			{showAutomaticStep && <AutomaticStepSource source={details.cadAutomaticStep} granted={!!shared?.autoStep}
				checked={allowAutomaticStep} disabled={pending || busy || !canAllowAutomaticStep}
				onChange={checked => setAutomaticStepForRevision(checked ? binding.requestRevision : undefined)} />}
			{published && <div className="row">
				{shared && <span className="handoff-status">Allowed for ChatGPT</span>}
				{canShare && (!shared || (allowAutomaticStep && !shared.autoStep)) && <button
					disabled={pending || (active && !!details.blockedReason) || (allowAutomaticStep && busy)}
					onClick={() => void run(async () => {
						const next = allowAutomaticStep ? await api.shareConnection(target, binding, true) : await api.shareConnection(target, binding);
						onConnection(next);
						setAutomaticStepForRevision(undefined);
						setNotice("This revision is available to the authorized ChatGPT connection.");
					})}>{shared ? "Allow automatic STEP transfer" : "Allow ChatGPT for this revision"}</button>}
				<button disabled={pending} onClick={() => void run(async () => {
					await api.copyInstructions(target, binding);
					setNotice("Handoff instructions copied.");
				})}>Copy handoff instructions</button>
				{active && details.request.kind === "cad" && details.cadSourceAvailable && <button disabled={pending || busy || !!details.blockedReason}
					onClick={() => void run(async () => {
						if (await api.saveCadSource(target, binding)) setNotice("Original STEP saved. Attach it to the selected ChatGPT conversation.");
					})}>Save original STEP for ChatGPT…</button>}
				{active && <button disabled={pending || busy} onClick={() => onRevise(details)}>Revise sharing</button>}
				<button disabled={pending} onClick={() => setConfirmation("revoke")}>Revoke sharing</button>
			</div>}
			{published && shared?.autoStepStatus && <AutomaticStepProgress status={shared.autoStepStatus} />}
			{details.request.kind === "cad" && <BrowserStep key={binding.requestRevision} api={api} target={target} binding={binding}
				instructions={details.snapshot.instructions} conversation={connection.config?.destination === "conversation" ? connection.config.conversationUrl : undefined}
				blocked={browserStepBlocked} disabled={pending || busy} onReceipt={setBrowserReceipt} />}
			{confirmation === "revoke" && <div className="handoff-message">
				<p>Revoke this request’s shared access? The local request and results will be kept. Copies already shared with ChatGPT may still be available there.</p>
				<div className="row">
					<button className="primary" disabled={pending} onClick={() => void run(async () => {
						await api.revoke(target, binding);
						await refresh();
						setNotice("Sharing revoked.");
					})}>Confirm revocation</button>
					<button disabled={pending} onClick={() => setConfirmation(undefined)}>Cancel</button>
				</div>
			</div>}
			<details className="handoff-disclosure" open={details.request.status === "draft" ? true : undefined}>
				<summary>Shared snapshot</summary>
				<SharedSnapshot draft={details.snapshot} />
			</details>
			{active && details.request.kind === "cad" && details.request.status === "draft" && <div className="row handoff-feedback">
				<button className="primary" disabled={pending || busy} onClick={() => void run(async () => {
					await api.publishSavedDraft(target, binding);
					await refresh();
					setNotice("CAD handoff published locally.");
				})}>Publish saved CAD handoff</button>
			</div>}
			<details className="handoff-disclosure">
				<summary>Revision history ({details.revisions.length})</summary>
				<ul className="handoff-items">{details.revisions.map(revision => <li key={revision.revision}>
					<strong>Revision {revision.revision}</strong> <time className="muted small" dateTime={revision.createdAt}>{new Date(revision.createdAt).toLocaleString()}</time>
					<div><code>{revision.contentHash}</code></div>
				</li>)}</ul>
			</details>
			<h4>Candidate results</h4>
			{!details.candidates.length && <p className="handoff-empty muted">No candidate results have been received.</p>}
			{!!details.candidates.length && <ul className="handoff-items handoff-links">
				{details.candidates.map(candidate => <li key={candidate.resultId}>
					<button aria-pressed={candidate.resultId === resultId} disabled={pending} onClick={() => void run(async () => {
						const next = await api.result(target, requestId, candidate.resultId);
						setResult(next);
						setReviewedWarnings(false);
						setContinuationInstructions("");
						setContinuationRefreshError(undefined);
						setConfirmation(undefined);
					})}>
						<span className="handoff-link-main">{kindLabel[candidate.kind]} <span className="handoff-status">{candidateStatus(candidate, binding.requestRevision)}</span></span>
						<span className="muted small">Revision {candidate.revision} · <time dateTime={candidate.receivedAt}>{new Date(candidate.receivedAt).toLocaleString()}</time></span>
						<code>{candidate.resultId}</code>
					</button>
				</li>)}
			</ul>}
			{result && resultId && selected && <section className="handoff-preview" aria-label="Candidate detail">
				<div className="row spread">
					<h4>Candidate detail</h4>
					<span className="handoff-status">{candidateStatus(selected, binding.requestRevision)}</span>
				</div>
				{selected.decision === "applied" && !continuation && <p className="muted small">Adopted into the original task. The draft needs a new simulation review.</p>}
				{selected.decision === "uncertain" && <p className="handoff-message">ThermalSim could not confirm adoption after an interruption. Inspect the original task before trying another result.</p>}
				{!currentResult && <p className="muted small">This candidate belongs to revision {selected.revision}. Only results for the current revision can be adopted.</p>}
				{continuation && <ContinuationStatus continuation={continuation} disabled={pending || busy || continuationActive}
					onOpenRun={active ? runId => void run(() => onOpenRun(runId)) : undefined} />}
				{continuationRefreshError && <p role="alert" className="warn small handoff-feedback">{continuationRefreshError}</p>}
				<ResultEvidence key={resultId} candidate={result.candidate} artifact={result.validation} />
				{browserDownload && <div className="handoff-feedback">
					<p className="muted small">Import the complete STEP to work with it in Project &amp; results, including assemblies and curved parts. Geometry and simulation settings still need review. The separate quick mapping supports up to eight rectangular solids.</p>
					{model && <p className="muted small">Project model: <code>{model.path}</code></p>}
					<div className="row">
						{canImportModel && !model && <button className="primary" disabled={pending} onClick={() => void run(async () => {
							const saved = await api.importBrowserCadModel(target, binding, resultId);
							setImportedModel({ resultId, model: saved });
							onModelImported();
							setNotice(saved.reused ? "Verified the model already saved in this project." : "Imported into Project & results.");
						})}>Import as project model</button>}
						{model && active && <button type="button" disabled={pending || busy} onClick={() => onConfigureModel(model.path)}>Prepare CAD setup in chat</button>}
					</div>
				</div>}
				{result.adoptionBlockedReason && <p className="handoff-message">{result.adoptionBlockedReason}</p>}
				{result.continuationBlockedReason && <p className="handoff-message">{result.continuationBlockedReason}</p>}
				{report?.status === "ready" && report.changes.length === 0 && <p className="muted small handoff-feedback">Saved locally. This candidate does not change the task draft.</p>}
				{canAdopt && !isCad && <p className="muted small handoff-feedback">Adoption updates the original task draft and requires a new simulation review.</p>}
				{canAdopt && hasWarnings && <label className="handoff-check handoff-message">
					<input type="checkbox" checked={reviewedWarnings} disabled={pending}
						onChange={event => setReviewedWarnings(event.currentTarget.checked)} />
					<span>I reviewed the warnings, sources and assumptions for this task.</span>
				</label>}
				{canAdopt && isCad && (cadRevision && result.cadMaterials && result.cadContacts ? <CadMappingForm
					key={`${resultId}:${cadRevision.sha256}`} revision={cadRevision} materials={result.cadMaterials} contacts={result.cadContacts}
					disabled={pending} reviewRequired={hasWarnings && !reviewedWarnings}
					onAdopt={mapping => void run(() => adoptChanges(resultId, mapping))} />
					: <p className="handoff-message">CAD mapping choices are unavailable. Refresh the request before adopting this revision.</p>)}
				{(canAdoptAndContinue || canContinue) && <label className="field handoff-continuation-instructions">
					{correctionAttemptId ? "Corrections for continuing (required)" : "Instructions for continuing (optional)"}
					<textarea value={continuationInstructions} maxLength={4000} rows={3} disabled={pending || busy} required={!!correctionAttemptId}
						onChange={event => setContinuationInstructions(event.currentTarget.value)} />
					<span className="muted small">{correctionAttemptId ? "These instructions will be sent to the assistant in the original task." : "Add any remaining setup details for the assistant."}</span>
				</label>}
				<div className="row">
					{canValidate && <button className={browserDownload ? undefined : "primary"} disabled={pending} onClick={() => void run(async () => {
						if (manualDownload) {
							const imported = await api.importCad(target, binding, resultId);
							if (!imported) return;
						} else await api.validate(target, binding, resultId);
						await refresh(resultId);
						setNotice("Validation and explanation saved locally.");
					})}>{manualDownload ? "Import downloaded STEP (manual)" : browserDownload ? "Validate for rectangular solid mapping" : "Validate and save"}</button>}
					{canAdoptAndContinue && <button className="primary" disabled={pending || (hasWarnings && !reviewedWarnings)}
						onClick={() => void run(() => continueFrom(resultId, () => api.adoptAndContinue(
							target, binding, resultId, reviewedWarnings, localInstructions || undefined,
						)))}>
						Adopt and continue
					</button>}
					{canAdopt && !isCad && <button className={canAdoptAndContinue ? undefined : "primary"} disabled={pending || (hasWarnings && !reviewedWarnings)}
						onClick={() => void run(() => adoptChanges(resultId))}>Adopt changes</button>}
					{canContinue && <button className="primary" disabled={pending || busy || (!!correctionAttemptId && !localInstructions)}
						onClick={() => void run(() => continueFrom(resultId, () => correctionAttemptId
							? api.continueSimulation(target, binding, resultId, localInstructions, correctionAttemptId)
							: api.continueSimulation(target, binding, resultId, localInstructions || undefined)))}>
						{correctionAttemptId ? "Continue with corrections" : continuation ? "Retry continuation" : "Continue simulation"}
					</button>}
					{canDecide && <button disabled={pending || busy} onClick={() => setConfirmation("reject")}>Reject candidate</button>}
				</div>
				{confirmation === "reject" && <div className="handoff-message">
					<p>Reject this candidate? Its files will remain in the request history.</p>
					<div className="row">
						<button className="primary" disabled={pending || busy} onClick={() => void run(async () => {
							await api.reject(target, binding, resultId);
							await refresh(resultId);
							setNotice("Candidate rejected.");
						})}>Confirm rejection</button>
						<button disabled={pending} onClick={() => setConfirmation(undefined)}>Cancel</button>
					</div>
				</div>}
			</section>}
		</>}
	</section>;
}
