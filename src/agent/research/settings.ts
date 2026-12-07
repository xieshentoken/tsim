import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { ResearchSettings, ResearchSettingsInput } from "../../app/shared/research.ts";
import { publicUrl } from "./transport.ts";

type StoredSettings = Omit<ResearchSettingsInput, "braveApiKey"> & { braveApiKey: string };
const defaults: StoredSettings = { enabled: true, provider: "public", searxngUrl: "", braveApiKey: "" };

export class ResearchSettingsStore {
	readonly file: string;
	constructor(file: string) { this.file = file; }
	read(): StoredSettings {
		if (!existsSync(this.file)) return { ...defaults };
		const value: unknown = JSON.parse(readFileSync(this.file, "utf8"));
		return validate(value, defaults);
	}
	status(): ResearchSettings {
		const { braveApiKey, ...settings } = this.read();
		return { ...settings, hasBraveKey: !!braveApiKey };
	}
	save(input: ResearchSettingsInput): ResearchSettings {
		const next = validate(input, this.read());
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, this.file);
		return this.status();
	}
}

function validate(input: unknown, previous: StoredSettings): StoredSettings {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid web research settings.");
	const p = input as Partial<ResearchSettingsInput>;
	if (typeof p.enabled !== "boolean" || !["public", "brave", "searxng"].includes(p.provider ?? "") || typeof p.searxngUrl !== "string") throw new Error("Invalid web research provider or enabled state.");
	const searxngUrl = p.searxngUrl.trim();
	if (searxngUrl) publicUrl(searxngUrl);
	if (p.provider === "searxng" && !searxngUrl) throw new Error("Enter a public HTTPS SearXNG search URL.");
	if (p.braveApiKey !== undefined && (typeof p.braveApiKey !== "string" || p.braveApiKey.length > 1024 || /[\r\n]/.test(p.braveApiKey))) throw new Error("Invalid Brave API key.");
	const braveApiKey = p.braveApiKey === undefined ? previous.braveApiKey : p.braveApiKey.trim();
	if (p.provider === "brave" && !braveApiKey) throw new Error("Save a Brave Search API key or use Public search.");
	return { enabled: p.enabled, provider: p.provider!, searxngUrl, braveApiKey };
}
