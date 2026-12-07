import { useEffect, useRef, useState } from "react";
import type { RequestBinding } from "../../../collaboration/contracts.ts";
import type { BrowserStepState, CollaborationApi, CollaborationTarget } from "../../shared/collaboration.ts";

type Preview = Awaited<ReturnType<CollaborationApi["browserStepPreview"]>>;
type Action = "preview" | "start" | "cancel";
type Receipt = { revision: number; resultId: string };

const progress: Record<BrowserStepState["status"], string> = {
	prepared: "Preparing browser transfer…",
	uploading: "Connecting to Chrome and uploading the STEP file…",
	uncertain: "Send needs review. Check the selected ChatGPT conversation for the attachment and message before starting a new transfer.",
	awaitingReturn: "STEP sent. Waiting for ChatGPT to return the revision…",
	receiving: "Receiving the revised STEP file…",
	received: "Revised STEP received. Select the candidate below to validate its geometry.",
	failed: "Browser transfer failed.",
	cancelled: "Browser transfer cancelled.",
	expired: "Browser transfer authorization expired.",
};

function isActive(state: BrowserStepState | undefined) {
	return state && state.status !== "received" && state.status !== "failed" && state.status !== "cancelled" && state.status !== "expired";
}

function FileIdentity({ file }: { file: BrowserStepState["source"] }) {
	return <dl className="handoff-values">
		<div><dt>File size</dt><dd>{file.sizeBytes.toLocaleString()} bytes</dd></div>
		<div><dt>SHA-256</dt><dd><code>{file.sha256}</code></dd></div>
	</dl>;
}

export function BrowserStep({ api, target: { project, taskId }, binding, instructions, conversation, blocked, disabled, onReceipt }: {
	api: CollaborationApi;
	target: CollaborationTarget;
	binding: RequestBinding;
	instructions: string;
	conversation?: string;
	blocked?: string;
	disabled: boolean;
	onReceipt: (receipt: Receipt) => void;
}) {
	const [state, setState] = useState<BrowserStepState>();
	const [checked, setChecked] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const [statusError, setStatusError] = useState<string>();
	const [actionError, setActionError] = useState<string>();
	const [action, setAction] = useState<Action>();
	const actionInFlight = useRef(false);
	const [preview, setPreview] = useState<Preview>();
	const [url, setUrl] = useState(conversation ?? "");
	const [profile, setProfile] = useState("");
	const [confirmed, setConfirmed] = useState(false);
	const active = isActive(state);
	const receiptId = state?.candidate?.resultId;
	const revision = binding.requestRevision;

	useEffect(() => {
		if (action) return;
		let current = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		async function read(poll: boolean) {
			try {
				const next = await api.browserStepState({ project, taskId }, binding);
				if (!current || actionInFlight.current) return;
				setState(next);
				setChecked(true);
				setStatusError(undefined);
				poll = !!isActive(next);
			} catch (cause) {
				if (!current || actionInFlight.current) return;
				setStatusError(cause instanceof Error ? cause.message : String(cause));
			}
			if (poll) timer = setTimeout(() => void read(true), 1500);
		}
		void read(!!active);
		return () => { current = false; clearTimeout(timer); };
	}, [api, project, taskId, binding, refresh, action, active]);

	useEffect(() => {
		if (receiptId) onReceipt({ revision, resultId: receiptId });
	}, [onReceipt, receiptId, revision]);

	async function run(next: Action, operation: () => Promise<void>) {
		if (actionInFlight.current) return;
		actionInFlight.current = true;
		setAction(next);
		setActionError(undefined);
		try { await operation(); }
		catch (cause) { setActionError(cause instanceof Error ? cause.message : String(cause)); }
		finally {
			actionInFlight.current = false;
			setAction(undefined);
		}
	}

	const target = { project, taskId };
	const canStart = checked && !statusError && !active && !blocked && !disabled && !action;

	return <section className="handoff-preview" aria-label="Browser STEP transfer">
		<h4>Browser STEP transfer</h4>
		{!checked && !statusError && <p className="muted small" role="status">Checking for a saved transfer…</p>}
		{state && <>
			<p role="status" className={state.status === "uncertain" || state.status === "failed" ? "warn small" : "muted small"}>{progress[state.status]}</p>
			{state.detail && <p className="muted small">{state.detail}</p>}
			{state.target && <dl className="handoff-values">
				<div><dt>Chrome profile</dt><dd>{state.target.profile}</dd></div>
				<div><dt>ChatGPT conversation</dt><dd>{state.target.url}</dd></div>
				{state.expiresAt && active && <div><dt>Authorized until</dt><dd>{new Date(state.expiresAt).toLocaleString()}</dd></div>}
			</dl>}
			<p className="muted small">Original STEP</p>
			<FileIdentity file={state.source} />
			{state.candidate && <>
				<p className="muted small">Revised STEP</p>
				<FileIdentity file={state.candidate} />
			</>}
			{active && <div className="row">
				<button disabled={!!action} onClick={() => void run("cancel", async () => {
					setState(await api.cancelBrowserStep(target, binding, state.nonce));
					setConfirmed(false);
					setPreview(undefined);
				})}>Cancel browser transfer</button>
			</div>}
		</>}
		{statusError && <div className="handoff-feedback">
			<p role="alert" className="warn small">{statusError}</p>
			<button disabled={!!action} onClick={() => setRefresh(value => value + 1)}>Refresh transfer status</button>
		</div>}
		{actionError && <p role="alert" className="warn small handoff-feedback">{actionError}</p>}
		{checked && !active && blocked && <p className="muted small">{blocked}</p>}
		{checked && !active && !blocked && !preview && <div className="row">
			<button disabled={!canStart} onClick={() => void run("preview", async () => {
				setPreview(await api.browserStepPreview(target, binding));
			})}>{action === "preview" ? "Checking STEP…" : "Preview browser transfer"}</button>
		</div>}
		{preview && !active && !blocked && <form className="handoff-fields" onSubmit={event => {
			event.preventDefault();
			if (!canStart || !confirmed || !url.trim() || !profile.trim()) return;
			setConfirmed(false);
			setChecked(false);
			void run("start", async () => {
				setState(await api.startBrowserStep(target, binding, { url: url.trim(), profile: profile.trim(), confirmed: true }));
				setPreview(undefined);
			});
		}}>
			<p className="muted small"><strong>{preview.fileName}</strong></p>
			<FileIdentity file={preview} />
			<details className="handoff-disclosure" open>
				<summary>Handoff instructions</summary>
				<pre className="handoff-text">{instructions}</pre>
			</details>
			<label className="field handoff-feedback">Chrome profile directory
				<input value={profile} placeholder="Default or Profile 1" maxLength={12} required disabled={!canStart}
					onChange={event => { setProfile(event.currentTarget.value); setConfirmed(false); }} />
				<span className="muted small">Use the last folder name in the Profile Path shown at <code>chrome://version</code>.</span>
			</label>
			<label className="field">ChatGPT conversation URL
				<input type="url" value={url} placeholder="https://chatgpt.com/c/…" maxLength={120} required disabled={!canStart}
					onChange={event => { setUrl(event.currentTarget.value); setConfirmed(false); }} />
				<span className="muted small">Open this conversation in the selected profile with an empty composer. Approve that tab when the Playwright Extension asks.</span>
			</label>
			<p className="muted small">The extension’s permission covers the whole browser. ThermalSim uses the conversation specified here.</p>
			<label className="handoff-check">
				<input type="checkbox" checked={confirmed} disabled={!canStart || !url.trim() || !profile.trim()}
					onChange={event => setConfirmed(event.currentTarget.checked)} />
				<span>Send the complete STEP file and the handoff instructions to this ChatGPT conversation.</span>
			</label>
			<div className="row">
				<button type="submit" className="primary" disabled={!canStart || !confirmed}>{action === "start" ? "Starting…" : "Send STEP in Chrome"}</button>
				<button type="button" disabled={!!action} onClick={() => { setConfirmed(false); setPreview(undefined); }}>Close preview</button>
			</div>
		</form>}
	</section>;
}
