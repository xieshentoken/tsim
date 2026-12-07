import { existsSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { SolidMaterial } from "../../../spec/schema.ts";
import { registryCardRef, type RegistryMaterialChoice, type RegistryMaterialPreview, type RegistrySettings, type RegistrySettingsInput } from "../../shared/registry-materials.ts";
import { writeWorkflowRecord } from "../simulation-workflow/execution-store.ts";

const defaultUrl = "http://127.0.0.1:8737";
const tokenPattern = /^reg_[A-Za-z0-9_-]{43}$/;
const choiceCard = Type.Object({ ref: registryCardRef, status: Type.String(), provenance: Type.String({ maxLength: 64 }) });
const searchResponse = Type.Array(Type.Object({
	material: Type.Object({ kind: Type.String(), name: Type.Object({ en: Type.String({ maxLength: 512 }), zh: Type.Optional(Type.String({ maxLength: 512 })) }) }),
	cards: Type.Array(choiceCard),
}));
const materialResponse = Type.Object({
	version: Type.Literal(1), ref: registryCardRef, hash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	status: Type.Literal("approved"), suspended: Type.Literal(false), material: SolidMaterial,
	provenance: Type.String({ maxLength: 64 }),
	issues: Type.Array(Type.Object({ level: Type.Enum(["warning", "info", "error"]), message: Type.String({ maxLength: 2000 }) }), { maxItems: 100 }),
});
type Secrets = { isAsyncEncryptionAvailable: () => Promise<boolean>; encryptStringAsync: (text: string) => Promise<Buffer>; decryptStringAsync: (data: Buffer) => Promise<string> };
type Connection = { url: string; sealed: string };

function registryOrigin(raw: string): string {
	let url: URL;
	try { url = new URL(raw); } catch { throw new Error("Enter the local Registry address."); }
	if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
		url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
		throw new Error("Enter a loopback Registry origin, such as " + defaultUrl + ".");
	}
	return url.origin;
}

function getJson(url: URL, token: string, signal?: AbortSignal): Promise<unknown> {
	const timeout = AbortSignal.timeout(4500);
	return new Promise((resolve, reject) => {
		const req = request(url, {
			agent: false, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			headers: { authorization: `Bearer ${token}`, accept: "application/json", connection: "close" },
		}, res => {
			if (res.statusCode !== 200) {
				res.destroy();
				const message = res.statusCode === 401 || res.statusCode === 403 ? "Registry rejected the read-only token."
					: res.statusCode === 409 ? "This card is no longer approved or active."
					: res.statusCode === 422 ? "This card lacks suitable constant solid properties."
					: `Registry returned HTTP ${res.statusCode}.`;
				reject(new Error(message));
				return;
			}
			const chunks: Buffer[] = [];
			let bytes = 0;
			res.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes <= 2 * 1024 * 1024) chunks.push(chunk);
				else { reject(new Error("Registry response is too large. Use a more specific material name.")); res.destroy(); }
			});
			res.on("error", () => reject(new Error("The Registry response ended before it could be read.")));
			res.on("end", () => {
				try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
				catch { reject(new Error("Registry returned invalid JSON.")); }
			});
		});
		req.on("error", () => reject(new Error(signal?.aborted ? "Registry lookup cancelled."
			: timeout.aborted ? "Registry did not respond in time." : "Registry is unavailable. Use local materials or enter properties manually.")));
		req.end();
	});
}

export class RegistryMaterials {
	private readonly file: string;
	private readonly secrets: Secrets;
	constructor(dataDir: string, secrets: Secrets) {
		this.file = join(dataDir, "registry-materials.json");
		this.secrets = secrets;
	}

	private connection(): Connection | undefined {
		if (!existsSync(this.file)) return;
		const stored = JSON.parse(readFileSync(this.file, "utf8")) as Partial<Connection>;
		if (typeof stored.url !== "string" || typeof stored.sealed !== "string" || stored.sealed.length > 4096) {
			throw new Error("Saved Registry settings are invalid. Reconnect in Settings.");
		}
		return { url: registryOrigin(stored.url), sealed: stored.sealed };
	}

	settings(): RegistrySettings {
		const stored = this.connection();
		return { url: stored?.url ?? defaultUrl, configured: !!stored };
	}

	async save(input: RegistrySettingsInput): Promise<RegistrySettings> {
		if (input?.disconnect === true) { rmSync(this.file, { force: true }); return this.settings(); }
		if (typeof input?.url !== "string" || input.url.length > 200 || (input.token !== undefined && typeof input.token !== "string")) {
			throw new Error("Enter a Registry address and read-only token.");
		}
		const url = registryOrigin(input.url.trim());
		const token = input.token?.trim();
		if (!token) {
			if (this.connection()?.url === url) return this.settings();
			throw new Error("Enter a read-only token for this Registry.");
		}
		if (!tokenPattern.test(token)) throw new Error("Enter a Registry Viewer token.");
		if (!(await this.secrets.isAsyncEncryptionAvailable())) throw new Error("Unlock the system keychain before saving the Registry token.");
		const sealed = (await this.secrets.encryptStringAsync(token)).toString("base64");
		writeWorkflowRecord(this.file, { url, sealed });
		return this.settings();
	}

	private async read(path: string, query: URLSearchParams, signal?: AbortSignal) {
		const connection = this.connection();
		if (!connection) throw new Error("Connect Registry in Settings first.");
		const token = await this.secrets.decryptStringAsync(Buffer.from(connection.sealed, "base64")).catch(() => "");
		if (!tokenPattern.test(token)) throw new Error("Unlock the keychain or reconnect Registry in Settings.");
		const url = new URL(path, connection.url);
		url.search = query.toString();
		return { origin: connection.url, data: await getJson(url, token, signal) };
	}

	async test(): Promise<void> {
		const { data } = await this.read("/api/me", new URLSearchParams());
		if (!Value.Check(Type.Object({ role: Type.Literal("viewer"), via: Type.Literal("token") }), data)) {
			throw new Error("Use a Registry Viewer token for the materials integration.");
		}
	}

	async search(query: string, signal?: AbortSignal): Promise<RegistryMaterialChoice[]> {
		if (typeof query !== "string" || query.trim().length < 2 || query.trim().length > 96) throw new Error("Enter a material name or grade (2–96 characters).");
		const { data } = await this.read("/api/materials", new URLSearchParams({ q: query.trim(), selectable: "1" }), signal);
		if (!Value.Check(searchResponse, data)) throw new Error("Registry returned an invalid material list.");
		return data.flatMap(row => row.material.kind === "solid" ? row.cards.filter(c => c.status === "approved").map(c => ({
			ref: c.ref, name: row.material.name.zh || row.material.name.en, provenance: c.provenance,
		})) : []).slice(0, 50);
	}

	async card(ref: string, signal?: AbortSignal): Promise<RegistryMaterialPreview> {
		if (!Value.Check(registryCardRef, ref)) throw new Error("Select an exact Registry card revision.");
		const { origin, data } = await this.read("/api/cards/thermalsim", new URLSearchParams({ ref }), signal);
		if (!Value.Check(materialResponse, data) || data.ref !== ref || data.material.conductivity.kind !== "isotropic" ||
			data.material.source.kind !== "library" || data.material.source.libraryId !== `registry:${ref}` ||
			![data.material.conductivity.wPerMK, data.material.densityKgPerM3, data.material.specificHeatJPerKgK].every(v => Number.isFinite(v) && v > 0) ||
			data.issues.some(i => i.level === "error")) throw new Error("Registry returned invalid solid properties or card provenance.");
		return { source: { origin, ref, hash: data.hash, provenance: data.provenance, fetchedAt: new Date().toISOString() },
			material: data.material, warnings: data.issues.filter(i => i.level === "warning").map(i => i.message) };
	}
}
