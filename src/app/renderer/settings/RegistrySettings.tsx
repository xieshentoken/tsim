import { useEffect, useState } from "react";
import type { RegistrySettings as Settings } from "../../shared/registry-materials.ts";
import type { RegistryMaterialsApi } from "../../shared/registry-materials-api.ts";

export function RegistryConnectionSettings({ api }: { api: RegistryMaterialsApi }) {
	const [connection, setConnection] = useState<Settings>();
	const [url, setUrl] = useState("");
	const [token, setToken] = useState("");
	const [error, setError] = useState("");
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		let active = true;
		void api.settings().then(value => {
			if (active) { setConnection(value); setUrl(value.url); }
		}, cause => { if (active) setError(String(cause)); });
		return () => { active = false; };
	}, [api]);
	const run = async (kind: "save" | "test" | "disconnect") => {
		setError("");
		setMessage("");
		setBusy(true);
		try {
			if (kind === "test") { await api.test(); setMessage("Registry connection verified."); }
			else {
				const result = await api.save({ url, token: token || undefined, disconnect: kind === "disconnect" });
				setConnection(result);
				setUrl(result.url);
				setToken("");
				setMessage(result.configured ? "Registry settings saved." : "Registry connection removed.");
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally { setBusy(false); }
	};
	return <section className="settings-section">
		<h3>Registry</h3>
		<p className="small muted">Use a Viewer token to look up missing component materials. Imported properties are saved in the task.</p>
		<div className="grid2">
			<label className="field">Registry address<input value={url} onChange={event => setUrl(event.target.value)} disabled={busy} /></label>
			<label className="field">Registry Viewer token<input type="password" value={token} onChange={event => setToken(event.target.value)} disabled={busy}
				autoComplete="off" placeholder={connection?.configured ? "Token saved" : undefined} /></label>
		</div>
		<div className="row">
			<button disabled={busy || !url || !token.trim()} onClick={() => void run("save")}>Save Registry settings</button>
			<button disabled={busy || !connection?.configured || url !== connection.url || !!token} onClick={() => void run("test")}>Test Registry connection</button>
			{connection?.configured && <button disabled={busy} onClick={() => void run("disconnect")}>Remove Registry connection</button>}
		</div>
		{message && <p role="status">{message}</p>}
		{error && <p role="alert">{error}</p>}
	</section>;
}
