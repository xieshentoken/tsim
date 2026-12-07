export const CATALOG_PROVIDERS = ["openai", "deepseek", "opencode-go"] as const;
export type CatalogProvider = typeof CATALOG_PROVIDERS[number];

export function isCatalogProvider(value: unknown): value is CatalogProvider {
	return CATALOG_PROVIDERS.some(provider => provider === value);
}

export interface ProviderModelCatalogSummary {
	refreshedAt: string;
	reportedCount: number;
	selectableCount: number;
	otherModelIds: string[];
	retainedModelId?: string;
}

export type ProviderModelCatalogs = Partial<Record<CatalogProvider, ProviderModelCatalogSummary>>;

export type ProviderCatalogRefreshResult =
	| { provider: CatalogProvider; status: "updated" }
	| { provider: CatalogProvider; status: "failed"; message: string };
