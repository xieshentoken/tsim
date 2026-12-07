import { useState, type FormEvent } from "react";
import type { CloudJobPanelStatus, ThermalApi } from "../../shared/api.ts";
import { colabCpuLabel, type ColabCpuShape, type ColabRuntimeChoice } from "../../shared/colab-runtime.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { cloudNumber } from "./CloudJobResourcesForm.tsx";

interface RuntimeActions {
	api: ThermalApi;
	scope: WorkflowScope;
	busy: boolean;
	run(operation: () => Promise<void>): Promise<void>;
	onSnapshot(snapshot: CloudJobPanelStatus): void;
}

const namePattern = "[A-Za-z0-9][A-Za-z0-9_.\\-]{0,63}";
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const origins = {
	borrowed: "Existing runtime",
	created: "Created by ThermalSim",
	"creation-unconfirmed": "Creation receipt unconfirmed",
};

export function CloudColabRuntimeStatus({ api, scope, busy, run, onSnapshot, status }: RuntimeActions & { status: CloudJobPanelStatus }) {
	const [activity, setActivity] = useState("");
	const target = status.target;
	if (!target) return null;
	const runtime = status.colabRuntime?.targetId === target.id ? status.colabRuntime : undefined;
	const update = (message: string, action: () => Promise<CloudJobPanelStatus | undefined>) => void run(async () => {
		setActivity(message);
		try {
			const result = await action();
			if (result) onSnapshot(result);
		} finally { setActivity(""); }
	});
	return <div className="cloud-job-receipt">
		{runtime && <>
			<p>{origins[runtime.origin]} · {cloudNumber(runtime.cores)} CPU cores · {cloudNumber(runtime.memoryGiB)} GiB RAM · {cloudNumber(runtime.diskFreeBytes / 1024 ** 3)} GiB free disk</p>
			<p role="status">OpenCFD OpenFOAM v2512 {runtime.openFoamReady ? "ready" : "unavailable"} · Checked <time dateTime={runtime.observedAt}>{new Date(runtime.observedAt).toLocaleString()}</time></p>
		</>}
		<div className="workflow-actions">
			<button type="button" disabled={busy} onClick={() => update("Checking Colab runtime…", () => api.checkColabRuntime(scope, target.id))}>Check runtime</button>
			{runtime && !runtime.openFoamReady && <button type="button" disabled={busy} onClick={() =>
				update("Preparing OpenFOAM v2512 on the selected runtime…",
					() => api.installColabOpenFoam(scope, target.id, runtime.observedAt))}>Install OpenFOAM v2512</button>}
		</div>
		{activity && <p role="status">{activity}</p>}
	</div>;
}

export function CloudColabRuntimeSettings({ api, scope, busy, run, onSnapshot, status, onClose }: RuntimeActions & {
	status?: CloudJobPanelStatus;
	onClose(): void;
}) {
	const [activity, setActivity] = useState("");
	const [sessions, setSessions] = useState<ColabRuntimeChoice[]>();
	const [assignment, setAssignment] = useState("");
	const [session, setSession] = useState("");
	const [newSession, setNewSession] = useState("");
	const [shape, setShape] = useState<ColabCpuShape>("standard");
	const [setupScript, setSetupScript] = useState<string>();
	const choice = sessions?.find(entry => entry.assignment === assignment);
	const pendingCreations = status?.colabPendingCreations ?? [];
	const samePendingName = pendingCreations.some(intent => intent.session === newSession);
	const chosen = !!sessions || status?.colabCliChosen;
	const list = (choose: boolean) => void run(async () => {
		const inventory = await api.listColabRuntimes(scope, choose);
		if (!inventory) return;
		setSessions(inventory.sessions);
		setAssignment(previous => inventory.sessions.some(entry => entry.assignment === previous) ? previous : "");
	});
	const connect = (action: () => Promise<CloudJobPanelStatus | undefined>, message = "Checking Colab runtime…") => void run(async () => {
		setActivity(message);
		try {
			const current = await action();
			if (current) {
				onSnapshot(current);
				onClose();
			}
		} finally { setActivity(""); }
	});
	const connectNamed = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		connect(() => api.connectCloudJobTarget(scope, session.trim()));
	};
	const create = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		connect(() => api.createColabRuntime(scope, { session: newSession.trim(), shape }), "Requesting Colab runtime…");
	};
	return <div className="cloud-job-form">
		<p>Install the official CLI with <code>uv tool install google-colab-cli</code> and sign in using <code>colab sessions</code> in Terminal. Choose the executable shown by <code>command -v colab</code>.</p>
		<div className="workflow-actions">
			<button type="button" disabled={busy} onClick={() => list(true)}>Choose Colab CLI</button>
			{chosen && <button type="button" disabled={busy} onClick={() => list(false)}>Refresh Colab sessions</button>}
		</div>
		{activity && <p role="status">{activity}</p>}
		{sessions && (sessions.length > 0 ? <div className="workflow-actions">
			<label>Colab runtime
				<select value={assignment} onChange={event => setAssignment(event.currentTarget.value)} disabled={busy}>
					<option value="">Choose an existing runtime</option>
					{sessions.map(entry => <option value={entry.assignment} key={entry.assignment}>{entry.session} · {colabCpuLabel(entry.shape)}</option>)}
				</select>
			</label>
			<button type="button" disabled={busy || !choice} onClick={() =>
				choice && connect(() => api.connectListedColabRuntime(scope, choice))}>Connect selected runtime</button>
		</div> : <p role="status">No named Standard CPU or High-RAM CPU sessions found.</p>)}
		{pendingCreations.map(intent => <div key={intent.session}>
			<p role="status">Awaiting confirmation for {intent.session} · {colabCpuLabel(intent.shape)}</p>
			<button type="button" disabled={busy} onClick={() =>
				connect(() => api.reconcileColabRuntime(scope, intent.session))}>Reconcile Colab creation</button>
		</div>)}
		{chosen && <form onSubmit={create}>
			<label>New Colab session name <input name="session" value={newSession} onChange={event => setNewSession(event.currentTarget.value)}
				disabled={busy} autoComplete="off" required maxLength={64} pattern={namePattern} /></label>
			<label>CPU runtime type
				<select value={shape} onChange={event => setShape(event.currentTarget.value === "high-ram" ? "high-ram" : "standard")} disabled={busy}>
					<option value="standard">Standard CPU</option>
					<option value="high-ram">High-RAM CPU</option>
				</select>
			</label>
			<button type="submit" disabled={busy || samePendingName}>Create Colab runtime</button>
		</form>}
		<form onSubmit={connectNamed}>
			<label>Colab session name <input name="session" value={session} onChange={event => setSession(event.currentTarget.value)}
				disabled={busy} autoComplete="off" required maxLength={64} pattern={namePattern} /></label>
			<div className="workflow-actions">
				<button type="submit" disabled={busy}>Choose CLI and connect</button>
				<button type="button" disabled={busy} onClick={() => void run(async () => {
					const path = await api.saveCloudColabSetup();
					if (path) setSetupScript(path);
				})}>Save OpenFOAM v2512 setup script</button>
				{status?.target && <button type="button" disabled={busy} onClick={onClose}>Close connection settings</button>}
			</div>
			{setupScript && <p role="status">Run in Terminal <code>colab exec -s {shellQuote(session.trim() || "your-session")} --timeout 900 -f {shellQuote(setupScript)}</code></p>}
		</form>
	</div>;
}
