import type { WebSearchEvidence, WebSearchResult, WebSourceEvidence } from "../../app/shared/research.ts";
import { extractHtml, extractPdf, parsePublicSearch, plainMarkup } from "./extract.ts";
import { ResearchSettingsStore } from "./settings.ts";
import { publicUrl, readPublic, type PublicReader } from "./transport.ts";

export class WebResearch {
	readonly settings: ResearchSettingsStore;
	private readonly read: PublicReader;
	constructor(settings: ResearchSettingsStore, read: PublicReader = readPublic) { this.settings = settings; this.read = read; }
	private enabled() { const settings = this.settings.read(); if (!settings.enabled) throw new Error("Web research is disabled. Enable it in Settings → Web research."); return settings; }
	async search(query: string, maxResults = 5, signal?: AbortSignal): Promise<WebSearchEvidence> {
		const settings = this.enabled();
		if (typeof query !== "string" || !query.trim() || query.length > 500) throw new Error("Search needs a query of 1–500 characters.");
		if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10) throw new Error("Choose 1–10 search results.");
		query = query.trim();
		let results: WebSearchResult[];
		if (settings.provider === "public") {
			const url = new URL("https://www.bing.com/search");
			url.search = new URLSearchParams({ q: query, format: "rss" }).toString();
			const response = await this.read(url.href, { signal, maxBytes: 1_000_000 });
			results = parsePublicSearch(response.body.toString("utf8"));
		} else {
			const url = settings.provider === "brave" ? new URL("https://api.search.brave.com/res/v1/web/search") : publicUrl(settings.searxngUrl);
			url.searchParams.set("q", query);
			if (settings.provider === "brave") url.searchParams.set("count", String(maxResults));
			else url.searchParams.set("format", "json");
			const response = await this.read(url.href, { signal, maxBytes: 2_000_000, allowRedirects: settings.provider !== "brave", headers: settings.provider === "brave" ? { "X-Subscription-Token": settings.braveApiKey } : undefined });
			let data: unknown;
			try { data = JSON.parse(response.body.toString("utf8")); } catch { throw new Error("Search returned invalid JSON; SearXNG must have JSON output enabled."); }
			const record = data && typeof data === "object" ? data as Record<string, unknown> : {};
			const web = record.web && typeof record.web === "object" ? record.web as Record<string, unknown> : {};
			const rows = settings.provider === "brave" ? web.results : record.results;
			if (!Array.isArray(rows)) throw new Error("Search response is missing its results list.");
			results = rows.flatMap((row: unknown) => {
				if (!row || typeof row !== "object") return [];
				const r = row as Record<string, unknown>;
				if (typeof r.url !== "string" || typeof r.title !== "string") return [];
				try { return [{ url: publicUrl(r.url).href, title: plainMarkup(r.title).slice(0, 500), excerpt: plainMarkup(String(r.description ?? r.content ?? "")).slice(0, 1600) }]; } catch { return []; }
			});
		}
		const seen = new Set<string>();
		results = results.filter(r => !seen.has(r.url) && !!seen.add(r.url)).slice(0, maxResults);
		if (!results.length) throw new Error("No readable public HTTPS results were returned. Refine the query or configure another search provider; this is not evidence that the requested data does not exist.");
		return { query, provider: settings.provider, retrievedAt: new Date().toISOString(), results };
	}
	async source(url: string, maxCharacters = 24000, signal?: AbortSignal, startCharacter = 0): Promise<WebSourceEvidence> {
		this.enabled();
		if (!Number.isInteger(maxCharacters) || maxCharacters < 1000 || maxCharacters > 40000) throw new Error("Choose a source excerpt limit between 1000 and 40000 characters.");
		if (!Number.isInteger(startCharacter) || startCharacter < 0 || startCharacter > 4_000_000) throw new Error("Source start character must be an integer between 0 and 4000000.");
		const response = await this.read(publicUrl(url).href, { signal });
		let title = new URL(response.url).hostname; let text: string; let format: WebSourceEvidence["format"];
		if (response.type === "application/pdf" || response.body.subarray(0, 5).toString() === "%PDF-") {
			format = "pdf"; text = await extractPdf(response.body, signal); title = new URL(response.url).pathname.split("/").pop() || title;
		} else if (["text/html", "application/xhtml+xml"].includes(response.type)) {
			format = "html"; const content = extractHtml(response.body.toString("utf8")); text = content.text; title = content.title || title;
		} else if (["text/plain", "text/csv", "application/json", "text/markdown"].includes(response.type)) {
			format = "text"; text = response.body.toString("utf8").trim();
		} else throw new Error(`Unsupported source content type '${response.type || "unknown"}'. Use an HTML, text or PDF source.`);
		if (!text) throw new Error("Source returned no readable text.");
		if (startCharacter >= text.length) throw new Error(`Source has ${text.length} characters; the requested offset is past the end.`);
		const nextCharacter = startCharacter + maxCharacters < text.length ? startCharacter + maxCharacters : undefined;
		return { url: response.url, title: title.slice(0, 500), retrievedAt: new Date().toISOString(), format, text: text.slice(startCharacter, startCharacter + maxCharacters), truncated: nextCharacter !== undefined, startCharacter, ...(nextCharacter !== undefined ? { nextCharacter } : {}) };
	}
}
