import { createHash } from "node:crypto";
import { CATALOG_PROVIDERS, isCatalogProvider, type CatalogProvider, type ProviderCatalogRefreshResult, type ProviderModelCatalogs } from "../shared/provider-model-catalog.ts";

const endpoints: Record<CatalogProvider, string> = {
	openai: "https://api.openai.com/v1/models",
	deepseek: "https://api.deepseek.com/models",
	"opencode-go": "https://opencode.ai/inference/go/v1/models",
};
const timeoutMs = 12_000;
const maxResponseBytes = 4 * 1024 * 1024;
const maxModelCount = 4096;
const modelIdPattern = /^[a-z0-9][a-z0-9_.:/@+\-]{0,255}$/i;

type Auth = Record<string, unknown>;
type ModelIdentity = { provider: string; id: string };
type ModelEndpoint = { baseUrl: string };
type Snapshot = { keyDigest: string; models: Set<string>; refreshedAt: string };

function savedKey(auth: Auth, provider: CatalogProvider): string | undefined {
	const entry = auth[provider] as { type?: unknown; key?: unknown } | undefined;
	return entry?.type === "api_key" && typeof entry.key === "string" ? entry.key.trim() : undefined;
}

function readCredentials(readAuth: () => Auth): Auth {
	try {
		const auth = readAuth();
		if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw new Error("Invalid credentials file.");
		return auth;
	} catch {
		throw new CatalogError("Could not read the saved provider credentials.");
	}
}

export function savedCatalogProviders(auth: Auth): CatalogProvider[] {
	return CATALOG_PROVIDERS.filter(provider => !!savedKey(auth, provider));
}

const keyDigest = (key: string) => createHash("sha256").update(key).digest("hex");

class CatalogError extends Error {}

function hasOfficialBackend(provider: CatalogProvider, models: readonly ModelEndpoint[]): boolean {
	const origin = new URL(endpoints[provider]).origin;
	return models.length > 0 && models.every(model => {
		try {
			const url = new URL(model.baseUrl);
			if (url.origin !== origin || url.username || url.password) return false;
			return provider !== "opencode-go" || /^\/(?:inference|zen)\/go(?:\/|$)/.test(url.pathname);
		} catch { return false; }
	});
}

function httpError(status: number): string {
	switch (status) {
		case 401: return "The provider rejected the saved API key (401). Check or replace it in Settings.";
		case 403: return "The saved key does not have permission to list models (403). Check its access with the provider.";
		case 404: case 405: return "The provider does not offer model listing at this endpoint.";
		case 429: return "The provider rate limited model listing (429). Wait and try again.";
	}
	if (status >= 300 && status < 400) return "The provider redirected model listing. The saved key was not forwarded.";
	return `The provider could not list models (HTTP ${status}).`;
}

async function readList(response: Response, key: string): Promise<Set<string>> {
	const invalid = () => new CatalogError("The provider returned an unexpected model list.");
	if (!response.body) throw invalid();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) break;
			size += part.value.byteLength;
			if (size > maxResponseBytes) throw new CatalogError("The model list is larger than ThermalSim can load.");
			chunks.push(part.value);
		}
	} finally { await reader.cancel().catch(() => undefined); }
	let rows: unknown;
	try { rows = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.data; }
	catch { throw invalid(); }
	if (!Array.isArray(rows) || rows.length > maxModelCount) throw invalid();
	const ids = new Set<string>();
	for (const row of rows) {
		const id: unknown = row?.id;
		if (typeof id !== "string" || !modelIdPattern.test(id) || id.includes(key)) throw invalid();
		ids.add(id);
	}
	return ids;
}

async function fetchList(provider: CatalogProvider, key: string): Promise<Set<string>> {
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		const response = await fetch(endpoints[provider], {
			method: "GET", redirect: "manual", signal,
			headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
		});
		if (!response.ok || response.redirected) {
			await response.body?.cancel();
			throw new CatalogError(httpError(response.redirected ? 302 : response.status));
		}
		return await readList(response, key);
	} catch (error) {
		if (error instanceof CatalogError) throw error;
		throw new CatalogError(signal.aborted ? "The model list request timed out. Try again." : "Could not load the model list. Check your connection and try again.");
	}
}

/** A successful catalog narrows the picker for this provider and saved key.
 * The Pi registry is untouched so existing sessions and offline fallback still work. */
export class ProviderModelCatalog {
	private readonly latest = new Map<CatalogProvider, Snapshot>();

	async refresh(
		value: unknown,
		readAuth: () => Auth,
		models: (provider: CatalogProvider) => readonly ModelEndpoint[],
	): Promise<void> {
		if (!isCatalogProvider(value)) throw new Error("Model listing is supported for OpenAI, DeepSeek and OpenCode Go.");
		const key = savedKey(readCredentials(readAuth), value);
		if (!key || key.length > 8192 || /[^!-~]/.test(key)) throw new CatalogError("Save a valid provider API key before refreshing its models.");
		if (!hasOfficialBackend(value, models(value))) throw new CatalogError("This provider uses a custom endpoint. Its models are configured separately.");
		const ids = await fetchList(value, key);
		if (savedKey(readCredentials(readAuth), value) !== key) throw new CatalogError("The saved key changed. Refresh the model list again.");
		this.latest.set(value, { keyDigest: keyDigest(key), models: ids, refreshedAt: new Date().toISOString() });
	}

	async refreshSaved(
		readAuth: () => Auth,
		models: (provider: CatalogProvider) => readonly ModelEndpoint[],
	): Promise<ProviderCatalogRefreshResult[]> {
		const providers = savedCatalogProviders(readCredentials(readAuth));
		return Promise.all(providers.map(async (provider): Promise<ProviderCatalogRefreshResult> => {
			try {
				await this.refresh(provider, readAuth, models);
				return { provider, status: "updated" };
			} catch (error) {
				const message = error instanceof CatalogError ? error.message : "Could not refresh this provider’s model list.";
				return { provider, status: "failed", message };
			}
		}));
	}

	forPicker<T extends ModelIdentity & ModelEndpoint>(models: readonly T[], auth: Auth, active?: ModelIdentity) {
		const providerModelCatalogs: ProviderModelCatalogs = {};
		const visible = new Set(models);
		for (const [provider, catalog] of this.latest) {
			const key = savedKey(auth, provider);
			if (!key || keyDigest(key) !== catalog.keyDigest) continue;
			const providerModels = models.filter(model => model.provider === provider);
			if (!hasOfficialBackend(provider, providerModels)) continue;
			const matched = new Set<string>();
			let retainedModelId: string | undefined;
			for (const model of providerModels) {
				if (catalog.models.has(model.id)) matched.add(model.id);
				else if (active?.provider === provider && active.id === model.id) retainedModelId = model.id;
				else visible.delete(model);
			}
			providerModelCatalogs[provider] = {
				refreshedAt: catalog.refreshedAt,
				reportedCount: catalog.models.size,
				selectableCount: matched.size,
				otherModelIds: [...catalog.models].filter(id => !matched.has(id)).sort(),
				...(retainedModelId && { retainedModelId }),
			};
		}
		return { models: [...visible], providerModelCatalogs };
	}
}
