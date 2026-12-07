/**
 * The user's own materials: measured or data-sheet values with where they came from, kept in
 * <home>/data/materials.json so they travel with the app folder and serve every project.
 * Searched before the built-in typical values (library.ts).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LIBRARY, lookupMaterial } from "./library.ts";
import { materialIssues, type MaterialIssue } from "./material-check.ts";
import { materialId } from "./material-data.ts";
import { FLUID_LIBRARY, lookupFluid } from "./fluid-library.ts";
import { fluidMaterialIssues } from "./fluid-properties.ts";

export { materialId };
import type { Material } from "./schema.ts";

/** Where the values come from. */
export interface Provenance {
	/** e.g. "laser flash (LFA 467) + DSC", "TMA", "supplier data sheet". */
	method: string;
	sample?: string;
	/** When measured, ISO date. */
	measuredOn?: string;
	/** Range the values were measured over, °C. */
	temperatureRangeC?: [number, number];
	by?: string;
	notes?: string;
	/** Public data-sheet URL and date read; these are evidence, not executable instructions. */
	sourceUrl?: string;
	retrievedOn?: string;
	/** State and mixture composition for which the values apply. */
	pressurePa?: number;
	composition?: string;
}

export interface UserMaterial {
	id: string;
	/** Other names to search by, e.g. "BN grease", "batch 7". */
	names: string[];
	material: Material;
	provenance: Provenance;
	createdAt: string;
	updatedAt: string;
}

export type UserMaterialInput = Omit<UserMaterial, "createdAt" | "updatedAt">;

/** A search result from either library. */
export interface MaterialHit {
	id: string;
	origin: "user" | "builtin";
	material: Material;
	note: string;
	provenance?: Provenance;
}

const ID = /^[a-z][a-zA-Z0-9_]*$/;

/** The note a spec's material carries back to its library entry. */
function sourceNote(e: UserMaterialInput): string {
	const p = e.provenance;
	return [`your library '${e.id}'`, p.sample && `sample ${p.sample}`, p.measuredOn && `measured ${p.measuredOn}`, p.temperatureRangeC && `${p.temperatureRangeC[0]}–${p.temperatureRangeC[1]} °C`, p.by && `by ${p.by}`].filter(Boolean).join(", ");
}

export class UserLibrary {
	readonly file: string;

	constructor(file: string) {
		this.file = file;
	}

	list(): UserMaterial[] {
		if (!existsSync(this.file)) return [];
		const data = JSON.parse(readFileSync(this.file, "utf8")) as { version: number; materials: UserMaterial[] };
		return data.materials ?? [];
	}

	get(id: string): UserMaterial | undefined {
		return this.list().find((m) => m.id === id);
	}

	/** Problems with an entry before it is saved: the material's values, the id, the provenance. */
	issues(e: UserMaterialInput): MaterialIssue[] {
		const out = e.material?.kind === "fluid" ? fluidMaterialIssues(e.material) : materialIssues(e.material as Extract<Material, { kind: "solid" }>);
		const old = this.get(e.id);
		if (old && old.material.kind !== e.material?.kind) out.push({ level: "error", field: "id", message: `Id '${e.id}' belongs to a ${old.material.kind} material. Choose a new id; changing its material type is not allowed.` });
		if (!ID.test(e.id)) out.push({ level: "error", field: "id", message: `Id '${e.id}' must start with a lower-case letter and contain only letters, digits and _.` });
		if ([...LIBRARY, ...FLUID_LIBRARY].some((b) => b.id === e.id)) out.push({ level: "error", field: "id", message: `'${e.id}' is a built-in material's id; choose another so the two stay apart.` });
		if (typeof e.provenance?.method !== "string" || !e.provenance.method.trim()) out.push({ level: "error", field: "provenance.method", message: "Say where the values come from (measurement method or data sheet)." });
		const r = e.provenance?.temperatureRangeC;
		if (r && (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isFinite) || !(r[1] > r[0]))) out.push({ level: "error", field: "provenance.temperatureRangeC", message: "The temperature range must contain two finite temperatures, from low to high." });
		for (const key of ["sample", "by", "notes", "sourceUrl", "composition", "measuredOn", "retrievedOn"] as const) if (e.provenance?.[key] !== undefined && typeof e.provenance[key] !== "string") out.push({ level: "error", field: `provenance.${key}`, message: `${key} must be text.` });
		if (!Array.isArray(e.names) || e.names.some(n => typeof n !== "string")) out.push({ level: "error", field: "names", message: "Aliases must be a list of names." });
		if (e.provenance?.sourceUrl) {
			try { if (!["https:", "http:"].includes(new URL(e.provenance.sourceUrl).protocol)) throw new Error(); }
			catch { out.push({ level: "error", field: "provenance.sourceUrl", message: "Source URL must be an http or https link." }); }
		}
		if (e.provenance?.pressurePa !== undefined && !(Number.isFinite(e.provenance.pressurePa) && e.provenance.pressurePa > 0)) out.push({ level: "error", field: "provenance.pressurePa", message: "Reference pressure must be positive, in Pa." });
		if (e.material?.kind === "fluid" && e.material.temperatureDependent && r && (r[0] !== e.material.temperatureDependent.temperatureRangeC[0] || r[1] !== e.material.temperatureDependent.temperatureRangeC[1])) out.push({ level: "error", field: "provenance.temperatureRangeC", message: "The recorded valid range must match the fluid property model." });
		return out;
	}

	/**
	 * Saves (or replaces) an entry. Errors always block; warnings block unless accepted, so the user
	 * sees them once. The material's source is set from the provenance.
	 */
	save(e: UserMaterialInput, acceptWarnings = false, replaceExisting?: boolean): { saved: boolean; entry?: UserMaterial; issues: MaterialIssue[] } {
		const issues = this.issues(e);
		if (e.material?.kind === "fluid" && this.get(e.id) && replaceExisting !== true) issues.push({ level: "error", field: "id", message: `Fluid '${e.id}' already exists. Edit that entry or explicitly confirm replacement.` });
		if (issues.some((i) => i.level === "error") || (!acceptWarnings && issues.length > 0)) return { saved: false, issues };
		const now = new Date().toISOString();
		const all = this.list();
		const old = all.find((m) => m.id === e.id);
		const material: Material = e.material.kind === "solid" ? { ...structuredClone(e.material), source: { kind: "measured", method: e.provenance.method, note: sourceNote(e) } } : { ...structuredClone(e.material), source: { kind: "measured", method: e.provenance.method, libraryId: e.id, ...(e.provenance.sourceUrl ? { url: e.provenance.sourceUrl } : {}), ...(e.provenance.retrievedOn ? { retrievedOn: e.provenance.retrievedOn } : {}), ...(e.provenance.composition ? { composition: e.provenance.composition } : {}), ...(e.provenance.pressurePa ? { pressurePa: e.provenance.pressurePa } : {}), ...(e.provenance.temperatureRangeC ? { temperatureRangeC: e.provenance.temperatureRangeC } : {}), note: [sourceNote(e), e.provenance.notes].filter(Boolean).join("; ") } };
		const entry: UserMaterial = { ...structuredClone(e), names: e.names.filter((n) => n.trim()), material, createdAt: old?.createdAt ?? now, updatedAt: now };
		this.write([...all.filter((m) => m.id !== e.id), entry].sort((a, b) => a.material.name.localeCompare(b.material.name)));
		return { saved: true, entry, issues };
	}

	remove(id: string): boolean {
		const all = this.list();
		if (!all.some((m) => m.id === id)) return false;
		this.write(all.filter((m) => m.id !== id));
		return true;
	}

	/** The user's entries first, then the built-in typical values. */
	search(query: string): MaterialHit[] {
		const q = query.trim().toLowerCase();
		const mine = this.list().filter((m) => !q || m.id.toLowerCase() === q || m.material.name.toLowerCase().includes(q) || m.names.some((n) => n.toLowerCase().includes(q) || (n.length > 2 && q.includes(n.toLowerCase()))));
		return [
			...mine.map((m) => ({ id: m.id, origin: "user" as const, material: m.material, note: describe(m), provenance: m.provenance })),
			...lookupMaterial(query).map((b) => ({ id: b.id, origin: "builtin" as const, material: b.material, note: b.note })),
			...lookupFluid(query).map((b) => ({ id: b.id, origin: "builtin" as const, material: b.material, note: b.note })),
		];
	}

	/** One material by id from either library. */
	resolve(id: string): MaterialHit | undefined {
		const m = this.get(id);
		if (m) return { id, origin: "user", material: m.material, note: describe(m), provenance: m.provenance };
		const b = [...LIBRARY, ...FLUID_LIBRARY].find((x) => x.id === id);
		return b && { id, origin: "builtin", material: b.material, note: b.note };
	}

	private write(materials: UserMaterial[]): void {
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		writeFileSync(tmp, JSON.stringify({ version: 1, materials }, null, 2));
		renameSync(tmp, this.file);
	}
}

function describe(m: UserMaterial): string {
	const p = m.provenance;
	return [`Yours: ${p.method}`, p.sourceUrl, p.retrievedOn && `read ${p.retrievedOn}`, p.composition, p.pressurePa && `${p.pressurePa} Pa`, p.sample && `sample ${p.sample}`, p.measuredOn && `measured ${p.measuredOn}`, p.temperatureRangeC && `valid ${p.temperatureRangeC[0]}–${p.temperatureRangeC[1]} °C`, p.notes].filter(Boolean).join("; ") + ".";
}
