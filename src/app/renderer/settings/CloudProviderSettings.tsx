import { Select, SelectOption } from "../ui/Select.tsx";
import { useState } from "react";
import type { AppStatus } from "../../shared/api.ts";
import { isCatalogProvider, type ProviderCatalogRefreshResult } from "../../shared/provider-model-catalog.ts";

const PROVIDERS = ["anthropic", "openai", "google", "openrouter", "mistral", "deepseek", "opencode-go"];
const providerLabel = (provider: string) => provider === "opencode-go" ? "OpenCode Go"
	: provider === "openai" ? "OpenAI" : provider === "deepseek" ? "DeepSeek" : provider;

export function CloudProviderSettings({ status, busy, run }: {
	status: AppStatus;
	busy: boolean;
	run: (action: () => Promise<void>) => void;
}) {
	const [provider, setProvider] = useState(() => {
		const current = status.model?.provider;
		if (current && PROVIDERS.includes(current) && status.keys.includes(current)) return current;
		return status.keys.find(isCatalogProvider) ?? PROVIDERS[0];
	});
	const [key, setKey] = useState("");
	const [refreshing, setRefreshing] = useState(false);
	const [results, setResults] = useState<ProviderCatalogRefreshResult[]>([]);
	const savedProviders = status.savedCatalogProviders ?? [];
	const catalog = isCatalogProvider(provider) ? status.providerModelCatalogs?.[provider] : undefined;
	const api = window.thermal;

	return <details className="settings-detail">
		<summary>Cloud provider API key</summary>
		<p className="muted small">Stored in the app folder. {status.keys.length ? "Keys saved: " + status.keys.join(", ") : "No keys saved."}</p>
		<div className="settings-key-row">
			<label className="field">Provider<Select aria-label="Provider" value={provider} onValueChange={value => {
				setProvider(value);
				setKey("");
			}}>{PROVIDERS.map(name => <SelectOption key={name} value={name}>{providerLabel(name)}</SelectOption>)}</Select></label>
			<label className="field">API key<input type="password" autoComplete="off" placeholder="API key" value={key} onChange={event => setKey(event.target.value)} /></label>
			<button className="primary" disabled={busy || !key.trim()} onClick={() => run(async () => {
				await api.setApiKey(provider, key.trim());
				setKey("");
				setResults(previous => previous.filter(result => result.provider !== provider));
			})}>Save key</button>
		</div>
		<button disabled={busy || !savedProviders.length} onClick={() => run(async () => {
			setRefreshing(true);
			setResults([]);
			try { setResults(await api.refreshModelCatalog("saved")); }
			finally { setRefreshing(false); }
		})}>{refreshing ? "Refreshing models…" : "Refresh models"}</button>
		<p className="muted small">{savedProviders.length
			? `Refreshes the lists for saved keys from ${savedProviders.map(providerLabel).join(", ")}.`
			: "Save an API key for OpenAI, DeepSeek or OpenCode Go to refresh its models."}</p>
		{results.length > 0 && <ul aria-label="Model refresh results" role="status" className="small">
			{results.map(result => <li key={result.provider}>
				<strong>{providerLabel(result.provider)}</strong>{" "}
				{result.status === "updated" ? "— Updated" : `— ${result.message}`}
			</li>)}
		</ul>}
		{catalog && <>
			<p role="status" className="small">
				{catalog.reportedCount} models listed by the provider. {catalog.selectableCount} supported by ThermalSim.
				{" Updated "}<time dateTime={catalog.refreshedAt}>{new Date(catalog.refreshedAt).toLocaleTimeString()}</time>.
			</p>
			{catalog.retainedModelId && <p className="muted small">The current model stays selected. It did not appear in the provider’s list.</p>}
			{catalog.otherModelIds.length > 0 && <details>
				<summary>Other model IDs ({catalog.otherModelIds.length})</summary>
				<p className="muted small">These IDs include other model types and models without a compatible definition in ThermalSim.</p>
				<label className="field">Model IDs<textarea readOnly rows={Math.min(6, catalog.otherModelIds.length)} value={catalog.otherModelIds.join("\n")} /></label>
			</details>}
		</>}
	</details>;
}
