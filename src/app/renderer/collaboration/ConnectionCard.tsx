import { useEffect, useState } from "react";
import type { CollaborationApi, CollaborationConnection } from "../../shared/collaboration.ts";
import { ConnectionForm } from "./ConnectionForm.tsx";

const connectionLabel = {
	unconfigured: "Not configured",
	disconnected: "Disconnected",
	starting: "Starting",
	awaitingAuthorization: "Awaiting authorization",
	connected: "Connected",
	error: "Connection error",
} as const;

export function ConnectionCard({ api, connection, onConnection }: {
	api: CollaborationApi;
	connection: CollaborationConnection;
	onConnection: (connection: CollaborationConnection) => void;
}) {
	const [editing, setEditing] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const awaiting = connection.status === "awaitingAuthorization";
	const active = awaiting || connection.status === "connected" || connection.status === "starting";
	const remote = connection.config?.remote;

	useEffect(() => {
		if (pending) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		async function refresh() {
			try {
				const next = await api.connectionState();
				if (!cancelled) onConnection(next);
			} catch {
				if (!cancelled) setError("Could not refresh the ChatGPT connection status.");
			}
			if (!cancelled) timer = setTimeout(refresh, 1200);
		}
		timer = setTimeout(refresh, 1200);
		return () => { cancelled = true; clearTimeout(timer); };
	}, [api, onConnection, pending]);

	async function run(action: () => Promise<void>) {
		if (pending) return;
		setError(undefined);
		setPending(true);
		try { await action(); }
		catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setPending(false); }
	}

	return <section className="handoff-section handoff-connection" aria-labelledby="collaboration-connection">
		<div className="row spread">
			<h3 id="collaboration-connection">ChatGPT connection</h3>
			<span className="handoff-status" role="status">{connectionLabel[connection.status]}</span>
		</div>
		{connection.status === "starting" && <p className="muted small">{remote?.externalMcpUrl ? "Checking the OAuth provider and external HTTPS ingress…" :
			"Checking the OAuth provider and starting the private tunnel…"}</p>}
		{awaiting && !connection.message && <p className="muted small">{remote?.resourceUrl && remote.ownerSubject && remote.clientId
			? "Open ChatGPT, select the OAuth connection and call list_handoffs. ThermalSim will show Connected after an authorized tool call."
			: "The tunnel is ready for discovery. Set the MCP resource URL and both OAuth IDs before sharing or using tools."}</p>}
		{connection.status === "connected" && !connection.message && !connection.shared && <p className="muted small">Open a published handoff and allow its current revision to share it with ChatGPT.</p>}
		{connection.message && (connection.status === "error"
			? <p className="warn handoff-feedback" role="alert">{connection.message}</p>
			: <p className="muted small">{connection.message}</p>)}
		{editing ? <ConnectionForm config={connection.config} pending={pending}
			save={config => void run(async () => { onConnection(await api.configure(config)); setEditing(false); })}
			cancel={() => { setEditing(false); setError(undefined); }} /> : <>
			{connection.shared && <p className="muted small">Sharing revision {connection.shared.requestRevision} of <code>{connection.shared.requestId}</code>.</p>}
			{remote && !active && <form onSubmit={event => {
				event.preventDefault();
				const input = event.currentTarget.elements.namedItem("tunnel-key") as HTMLInputElement | null;
				const key = input?.value ?? "";
				if (input) input.value = "";
				void run(async () => onConnection(await api.connect(key)));
			}}>
				{remote.externalMcpUrl ? <p className="muted small">Connect to start the local listener on port {remote.externalLoopbackPort}.</p> : <label className="field">Tunnel runtime key
					<input name="tunnel-key" type="password" autoComplete="off" spellCheck={false} maxLength={515} required disabled={pending} />
					<span className="muted small">Required each time you connect. ThermalSim does not save this key.</span>
				</label>}
				<button className="primary" type="submit" disabled={pending}>Connect</button>
			</form>}
			<div className="row">
				{!active && <button disabled={pending} onClick={() => { setEditing(true); setError(undefined); }}>{connection.config ? "Edit configuration" : "Configure"}</button>}
				{active && <button disabled={pending} onClick={() => void run(async () => onConnection(await api.disconnect()))}>Disconnect</button>}
				{connection.shared && <button disabled={pending} onClick={() => void run(async () => onConnection(await api.clearConnectionShare()))}>Stop sharing this handoff</button>}
				<button disabled={pending} onClick={() => void run(() => api.openChatGPT())}>Open ChatGPT</button>
			</div>
		</>}
		{error && <p className="warn handoff-feedback" role="alert">{error}</p>}
	</section>;
}
