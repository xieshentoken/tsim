import { Select, SelectOption } from "../ui/Select.tsx";
import { useEffect, useState } from "react";
import type { ResearchSettings } from "../../shared/research.ts";

export function WebResearchSettings({ busy = false }: { busy?: boolean }) {
	const [settings, setSettings] = useState<ResearchSettings>();
	const [key, setKey] = useState("");
	const [removeKey, setRemoveKey] = useState(false);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState<string>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		let current = true;
		if (typeof window.thermal.researchSettings === "function") void window.thermal.researchSettings().then(value => { if (current) setSettings(value); }, cause => { if (current) setError(String(cause.message ?? cause)); });
		return () => { current = false; };
	}, []);
	if (!settings && !error) return null;
	const update = (patch: Partial<ResearchSettings>) => { setSettings(s => s && { ...s, ...patch }); setMessage(undefined); setError(undefined); };
	const save = async () => {
		if (!settings || pending) return;
		setPending(true); setError(undefined); setMessage(undefined);
		try {
			const saved = await window.thermal.saveResearchSettings({ enabled: settings.enabled, provider: settings.provider, searxngUrl: settings.searxngUrl, ...(removeKey ? { braveApiKey: "" } : key.trim() ? { braveApiKey: key.trim() } : {}) });
			setSettings(saved); setKey(""); setRemoveKey(false); setMessage("Web research settings saved.");
		} catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setPending(false); }
	};
	return <section className="settings-section" aria-label="Web research">
		<h3>Web research</h3><p className="muted small">The assistant can search public sources and read web pages or text PDFs. Search queries go to the selected provider. Sources remain separate from your saved materials until you approve them.</p>
		{error && <p className="msg msg-error" role="alert">{error}</p>}
		{settings && <fieldset className="dialog-fields" disabled={busy || pending} aria-busy={pending}>
			<label className="row"><input type="checkbox" checked={settings.enabled} onChange={e => update({ enabled: e.target.checked })} /> Allow public web research</label>
			<label className="field">Search provider<Select aria-label="Search provider" value={settings.provider} onValueChange={value => update({ provider: value as ResearchSettings["provider"] })}>
				<SelectOption value="public">Public search · no API key</SelectOption><SelectOption value="brave">Brave Search API</SelectOption><SelectOption value="searxng">SearXNG</SelectOption>
			</Select></label>
			{settings.provider === "public" && <p className="small muted">Uses Bing's public search feed. If the service is unavailable, the assistant reports the failure; you can choose another provider.</p>}
			{settings.provider === "searxng" && <label className="field">Public HTTPS search URL<input value={settings.searxngUrl} onChange={e => update({ searxngUrl: e.target.value })} placeholder="https://search.example.org/search" /><span className="small muted">The instance must enable JSON results. Local and private network addresses are blocked.</span></label>}
			{settings.provider === "brave" && <>
				<label className="field">Brave Search API key<input type="password" autoComplete="off" value={key} onChange={e => { setKey(e.target.value); setRemoveKey(false); setMessage(undefined); }} placeholder={settings.hasBraveKey ? "Saved key · leave blank to keep" : "Enter API key"} /></label>
				{settings.hasBraveKey && <label className="row small"><input type="checkbox" checked={removeKey} onChange={e => { setRemoveKey(e.target.checked); setMessage(undefined); }} /> Remove saved key (select another provider first)</label>}
			</>}
			<button onClick={() => void save()}>Save web research</button>
			{message && <p className="small" role="status">{message}</p>}
		</fieldset>}
	</section>;
}
