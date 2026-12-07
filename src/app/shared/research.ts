/** Public-web research is independent of the selected language model. */
export type SearchProvider = "public" | "brave" | "searxng";
export interface ResearchSettings {
	enabled: boolean;
	provider: SearchProvider;
	searxngUrl: string;
	hasBraveKey: boolean;
}
export interface ResearchSettingsInput {
	enabled: boolean;
	provider: SearchProvider;
	searxngUrl: string;
	/** Omit to keep the saved key; an empty string removes it. */
	braveApiKey?: string;
}
export interface WebSearchResult { title: string; url: string; excerpt: string }
export interface WebSearchEvidence {
	query: string;
	provider: SearchProvider;
	retrievedAt: string;
	results: WebSearchResult[];
}
export interface WebSourceEvidence {
	url: string;
	title: string;
	retrievedAt: string;
	format: "html" | "text" | "pdf";
	text: string;
	truncated: boolean;
	startCharacter: number;
	nextCharacter?: number;
}
