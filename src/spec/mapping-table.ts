/**
 * Mapping tables: which CAD body is which part, its role, material and heat, as a spreadsheet the
 * user edits in Excel and sends back.
 *
 *   export  one row per CAD body of the STEP file, with the setup's current assignment and the
 *           material's values (units in the headers), as CSV;
 *   import  the same columns back (CSV/TSV or the attachment reader's spreadsheet text): rows are
 *           matched to the file's bodies by CAD name ('*' patterns allowed), materials by an exact
 *           library or user-library id or name, or made from the row's own k, ρ, cp; the result is
 *           a set of spec changes to preview and then apply, never a silent edit.
 *
 * Several rows of one part are merged when a single '*' pattern covers exactly their bodies (pin_1
 * … pin_1192 → pin_*); otherwise the import refuses, since body entries must be unique.
 */
import type { SimulationSpec, SolidMaterial } from "./schema.ts";
import { tableRows } from "./sensors.ts";

export interface MappingBody {
	index: number;
	cadName: string;
	minMm: [number, number, number];
	maxMm: [number, number, number];
	volumeMm3: number;
}

export interface MappingRow {
	line: number;
	cadName: string;
	part?: string;
	role?: "solid" | "fluid" | "ignore";
	material?: string;
	kWPerMK?: number;
	densityKgPerM3?: number;
	specificHeatJPerKgK?: number;
	powerW?: number;
	note?: string;
}

export class MappingTableError extends Error {}

const n = (x: number, d = 6) => String(Number(x.toPrecision(d)));
const csvCell = (v: string) => (/[",\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export const MAPPING_HEADERS = ["bodyIndex", "cadName", "size [mm]", "volume [mm3]", "part", "role", "material", "materialName", "k [W/(m·K)]", "density [kg/m3]", "cp [J/(kg·K)]", "power [W]", "note"];

const matches = (pattern: string, name: string) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);

/** The setup's mapping as CSV: one row per CAD body, the part's power on its first row. */
export function mappingCsv(spec: SimulationSpec, bodies: MappingBody[]): string {
	const g = spec.geometry;
	if (g.kind !== "cad") throw new MappingTableError("Mapping tables are for STEP models.");
	const powered = new Set<string>();
	const lines = [MAPPING_HEADERS.join(",")];
	for (const b of bodies) {
		const entry = g.bodies.find((e) => matches(e.cadName, b.cadName));
		const m = entry ? spec.materials[entry.material] : undefined;
		const solid = m?.kind === "solid" ? (m as SolidMaterial) : undefined;
		const k = solid?.conductivity.kind === "isotropic" ? n(solid.conductivity.wPerMK) : solid ? `(${solid.conductivity.kind})` : "";
		const power = entry && !powered.has(entry.id) ? spec.heatSources.filter((h) => h.body === entry.id).reduce((s, h) => s + h.powerW, 0) : 0;
		if (entry) powered.add(entry.id);
		const size = [0, 1, 2].map((k2) => n(b.maxMm[k2] - b.minMm[k2], 4)).join(" x ");
		lines.push([String(b.index), b.cadName, size, n(b.volumeMm3, 6), entry?.id ?? "", entry?.role ?? "", entry?.material ?? "", m?.name ?? "", k, solid ? n(solid.densityKgPerM3) : "", solid ? n(solid.specificHeatJPerKgK) : "", power ? n(power) : "", entry ? "" : "not in the setup"].map(csvCell).join(","));
	}
	return `${lines.join("\n")}\n`;
}

type Role = "cad" | "part" | "role" | "material" | "k" | "density" | "cp" | "power" | "note";

function roleOf(header: string): Role | undefined {
	const h = header.toLowerCase().replace(/\s*[\[(].*$/, "").replace(/[_\-./]/g, " ").trim();
	if (/^(cad ?name|cad|body|step body|step name|cad body|solid name)$/.test(h)) return "cad";
	if (/^(part|entry|id|component|region|part id)$/.test(h)) return "part";
	if (/^role$/.test(h)) return "role";
	if (/^(material|material id|mat)$/.test(h)) return "material";
	if (/^(k|conductivity|thermal conductivity|lambda|λ)$/.test(h)) return "k";
	if (/^(density|rho|ρ)$/.test(h)) return "density";
	if (/^(cp|specific heat|heat capacity|c)$/.test(h)) return "cp";
	if (/^(power|heat|p|dissipation|heat load|q)$/.test(h)) return "power";
	if (/^(note|notes|comment|remark)$/.test(h)) return "note";
	return undefined;
}

/** Conversion factor of a header's unit to the field's unit, or undefined when it states none. */
function factor(role: Role, header: string): number | undefined {
	// Between the first bracket and the last: "k [W/(m·K)]" → W/(m·K).
	const u = header.match(/[\[(](.*)[\])]\s*$/)?.[1].replace(/\s/g, "").replace(/[·⋅]/g, "").replace(/³/g, "3").toLowerCase();
	if (!u) return undefined;
	const table: Partial<Record<Role, Record<string, number>>> = {
		k: { "w/(mk)": 1, "w/mk": 1, "w/m/k": 1, "w/(m*k)": 1, "w/cmk": 100, "w/(cmk)": 100 },
		density: { "kg/m3": 1, "g/cm3": 1000, "g/cc": 1000, "kg/l": 1000 },
		cp: { "j/(kgk)": 1, "j/kgk": 1, "j/kg/k": 1, "j/(gk)": 1000, "j/gk": 1000, "kj/(kgk)": 1000, "kj/kgk": 1000 },
		power: { w: 1, mw: 1e-3, kw: 1e3 },
	};
	const f = table[role]?.[u];
	if (f === undefined) throw new MappingTableError(`The unit '${u}' of column '${header}' is not one this import knows; use ${Object.keys(table[role] ?? {}).slice(0, 3).join(", ")}.`);
	return f;
}

export function parseMappingTable(text: string): { rows: MappingRow[]; columns: string[]; warnings: string[] } {
	const rows = tableRows(text);
	const headerAt = rows.findIndex((r) => r.some((c) => roleOf(c) === "cad") && r.filter((c) => roleOf(c)).length >= 2);
	if (headerAt < 0) throw new MappingTableError("No header row with a CAD name column (cadName, body) and at least one more (part, role, material, k, density, cp, power) was found.");
	const header = rows[headerAt];
	const col: Partial<Record<Role, number>> = {};
	header.forEach((h, i) => {
		const r = roleOf(h);
		if (r && col[r] === undefined) col[r] = i;
	});
	const factors: Partial<Record<Role, number>> = {};
	for (const r of ["k", "density", "cp", "power"] as const) {
		if (col[r] === undefined) continue;
		const f = factor(r, header[col[r]!]);
		if (f === undefined) throw new MappingTableError(`Column '${header[col[r]!]}' does not state its unit; write it in the header, e.g. ${({ k: "'k [W/(m·K)]'", density: "'density [kg/m3]'", cp: "'cp [J/(kg·K)]'", power: "'power [W]'" } as const)[r]}.`);
		factors[r] = f;
	}
	const out: MappingRow[] = [];
	const warnings: string[] = [];
	const num = (r: string[], role: Role, line: number) => {
		const raw = col[role] !== undefined ? r[col[role]!]?.trim() : "";
		if (!raw || /^\(.*\)$/.test(raw)) return undefined; // empty, or "(orthotropic)" from an export
		const x = Number(raw.replace(/,(?=\d+$)/, "."));
		if (!Number.isFinite(x) || x < 0) {
			warnings.push(`Row ${line}: '${raw}' in ${header[col[role]!]} is not a non-negative number; ignored.`);
			return undefined;
		}
		return x * factors[role]!;
	};
	rows.slice(headerAt + 1).forEach((r, i) => {
		const line = headerAt + i + 2;
		const cadName = r[col.cad!]?.trim();
		if (!cadName) return;
		const role = col.role !== undefined ? r[col.role]?.trim().toLowerCase() : "";
		if (role && !["solid", "fluid", "ignore"].includes(role)) {
			warnings.push(`Row ${line}: role '${role}' is not solid, fluid or ignore; taken as solid.`);
		}
		const row: MappingRow = { line, cadName };
		const part = col.part !== undefined ? r[col.part]?.trim() : "";
		if (part) row.part = part;
		if (role === "solid" || role === "fluid" || role === "ignore") row.role = role;
		const material = col.material !== undefined ? r[col.material]?.trim() : "";
		if (material) row.material = material;
		const k = num(r, "k", line);
		const rho = num(r, "density", line);
		const cp = num(r, "cp", line);
		const p = num(r, "power", line);
		if (k !== undefined) row.kWPerMK = k;
		if (rho !== undefined) row.densityKgPerM3 = rho;
		if (cp !== undefined) row.specificHeatJPerKgK = cp;
		if (p !== undefined && p > 0) row.powerW = p;
		const note = col.note !== undefined ? r[col.note]?.trim() : "";
		if (note) row.note = note;
		out.push(row);
	});
	if (!out.length) throw new MappingTableError("No rows below the header.");
	const columns = (Object.keys(col) as Role[]).map((r) => `${r} from '${header[col[r]!]}'${factors[r] !== undefined && factors[r] !== 1 ? ` (× ${factors[r]})` : ""}`);
	return { rows: out, columns, warnings };
}

export interface MaterialResolver {
	/** An exact library or user-library id or name; undefined when none or several match. */
	resolve(nameOrId: string): { key: string; material: SolidMaterial | SimulationSpec["materials"][string] } | { ambiguous: string[] } | undefined;
}

export interface MappingChange {
	path: string;
	value: unknown;
	rationale: string;
}

const slug = (s: string) => {
	const t = s.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
	const id = /^[A-Za-z]/.test(t) ? t : `p_${t}`;
	return id.charAt(0).toLowerCase() + id.slice(1);
};

/** The longest common prefix of the names plus '*', if that pattern covers exactly them among all bodies. */
function patternFor(names: string[], all: string[]): string | undefined {
	let prefix = names[0];
	for (const name of names) while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
	if (!prefix) return undefined;
	const pattern = `${prefix}*`;
	const covered = all.filter((a) => matches(pattern, a));
	return covered.length === names.length && names.every((x) => covered.includes(x)) ? pattern : undefined;
}

/**
 * Spec changes from a mapping table: body entries, materials and body heat sources. Problems
 * (unknown names, bodies no row covers, materials that cannot be resolved, parts that cannot be
 * merged, boundaries that name parts no longer present) are returned, and nothing should be
 * applied while there are any.
 */
export function mappingChanges(spec: SimulationSpec, bodies: MappingBody[], rows: MappingRow[], resolver: MaterialResolver, source: string): { changes: MappingChange[]; problems: string[]; summary: string[] } {
	const g = spec.geometry;
	if (g.kind !== "cad") throw new MappingTableError("Mapping tables are for STEP models.");
	const problems: string[] = [];
	const all = bodies.map((b) => b.cadName);
	// Which bodies each row claims; the first row that matches a body owns it.
	const owner = new Map<string, MappingRow>();
	for (const r of rows) {
		const hit = all.filter((a) => matches(r.cadName, a));
		if (!hit.length) problems.push(`Row ${r.line}: no body of the model is called '${r.cadName}'.`);
		for (const a of hit) if (!owner.has(a)) owner.set(a, r);
	}
	const uncovered = all.filter((a) => !owner.has(a));
	if (uncovered.length) problems.push(`No row covers ${uncovered.length} bod${uncovered.length === 1 ? "y" : "ies"}: ${uncovered.slice(0, 8).join(", ")}${uncovered.length > 8 ? ", …" : ""}. Add rows (or a '*' pattern), or role 'ignore'.`);

	// Materials: by id or name, or from the row's numbers.
	const materials: Record<string, unknown> = {};
	const materialOf = (r: MappingRow): string | undefined => {
		const numbers = r.kWPerMK !== undefined && r.densityKgPerM3 !== undefined && r.specificHeatJPerKgK !== undefined;
		if (r.material) {
			const hit = resolver.resolve(r.material);
			if (hit && "ambiguous" in hit) {
				problems.push(`Row ${r.line}: '${r.material}' names several materials (${hit.ambiguous.join(", ")}); use one id.`);
				return undefined;
			}
			if (hit && !numbers) {
				materials[hit.key] = hit.material;
				return hit.key;
			}
		}
		if (numbers) {
			const name = r.material || `${r.part ?? r.cadName} material`;
			const key = slug(r.material || `${r.part ?? r.cadName}_material`);
			const m = { kind: "solid", name, densityKgPerM3: r.densityKgPerM3, specificHeatJPerKgK: r.specificHeatJPerKgK, conductivity: { kind: "isotropic", wPerMK: r.kWPerMK }, source: { kind: "measured", method: `the user's mapping table (${source}, row ${r.line})`, note: "Values as given in the table; not independently verified." } };
			const prev = materials[key] as { conductivity?: { wPerMK?: number }; densityKgPerM3?: number; specificHeatJPerKgK?: number } | undefined;
			if (prev && (prev.conductivity?.wPerMK !== r.kWPerMK || prev.densityKgPerM3 !== r.densityKgPerM3 || prev.specificHeatJPerKgK !== r.specificHeatJPerKgK)) problems.push(`Row ${r.line}: material '${name}' has other values than in an earlier row.`);
			if (!prev) materials[key] = m; // the first row that defines it is its source
			return key;
		}
		if (r.role === "ignore") return undefined;
		if (r.material) problems.push(`Row ${r.line}: material '${r.material}' is not in the libraries; give its k, density and cp in the row, or a library id.`);
		else if (r.kWPerMK !== undefined || r.densityKgPerM3 !== undefined || r.specificHeatJPerKgK !== undefined) problems.push(`Row ${r.line}: a new material needs all of k, density and cp.`);
		else problems.push(`Row ${r.line}: no material for '${r.cadName}'.`);
		return undefined;
	};

	// One body entry per part; rows of one part merge under a covering pattern.
	const byPart = new Map<string, MappingRow[]>();
	for (const r of rows) {
		if (![...owner.values()].includes(r)) continue;
		const id = r.part ? slug(r.part) : slug(r.cadName.replace(/\*/g, "_all"));
		byPart.set(id, [...(byPart.get(id) ?? []), r]);
	}
	const entries: Array<{ id: string; cadName: string; role: "solid" | "fluid" | "ignore"; material: string }> = [];
	const heat: Array<{ id: string; body: string; powerW: number }> = [];
	for (const [id, group] of byPart) {
		const roles = new Set(group.map((r) => r.role ?? "solid"));
		const mats = group.map(materialOf);
		if (roles.size > 1 || new Set(mats).size > 1) {
			problems.push(`Part '${id}' (rows ${group.map((r) => r.line).join(", ")}) has rows with different roles or materials; give them different parts.`);
			continue;
		}
		const role = [...roles][0];
		const material = mats[0] ?? (role === "ignore" ? Object.keys(materials)[0] ?? Object.keys(spec.materials)[0] : undefined);
		if (!material) continue;
		const names = all.filter((a) => group.includes(owner.get(a)!));
		const cadName = group.length === 1 ? group[0].cadName : patternFor(names, all);
		if (!cadName) {
			problems.push(`Part '${id}' (rows ${group.map((r) => r.line).join(", ")}): no single '*' pattern covers exactly its bodies (${names.slice(0, 4).join(", ")}${names.length > 4 ? ", …" : ""}); give the rows different parts or write the pattern in one row.`);
			continue;
		}
		entries.push({ id, cadName, role, material });
		const powers = group.filter((r) => r.powerW !== undefined).map((r) => r.powerW!);
		if (new Set(powers).size > 1) problems.push(`Part '${id}': rows give different powers (${powers.join(", ")} W); give the part's total power on one row.`);
		else if (powers.length && role === "solid") heat.push({ id: `${id}Heat`, body: id, powerW: powers[0] });
		else if (powers.length) problems.push(`Part '${id}' is ${role}; only solids take a heat load.`);
	}

	// Boundaries, interfaces and sources that name parts the table removes.
	const ids = new Set(entries.map((e) => e.id));
	const stale = [
		...spec.boundaries.filter((b) => "body" in b.where && !ids.has((b.where as { body: string }).body)).map((b) => `boundary '${b.id}' (body '${(b.where as { body: string }).body}')`),
		...spec.interfaces.filter((i) => i.between.some((x) => !ids.has(x) && x !== (spec.fluidDomain && "material" in spec.fluidDomain ? spec.fluidDomain.material : ""))).map((i) => `interface ${i.between.join("–")}`),
		...(spec.fluidDomain?.kind === "internalChannels" && !ids.has(spec.fluidDomain.hostBody) ? [`the channels' host '${spec.fluidDomain.hostBody}'`] : []),
	];
	if (stale.length) problems.push(`These refer to parts the table no longer has: ${stale.join("; ")}. Keep the part names, or update them after the import.`);

	const kept = spec.heatSources.filter((h) => !ids.has(h.body));
	const changes: MappingChange[] = [
		{ path: "/geometry/bodies", value: entries, rationale: `Parts from the mapping table (${source}): ${entries.length} entr${entries.length === 1 ? "y" : "ies"} for ${owner.size} CAD bod${owner.size === 1 ? "y" : "ies"}.` },
		...Object.entries(materials).map(([key, value]) => ({ path: `/materials/${key}`, value, rationale: `Material '${(value as { name: string }).name}' from the mapping table (${source}).` })),
		{ path: "/heatSources", value: [...kept, ...heat], rationale: `Body heat loads from the mapping table (${source}): ${heat.map((h) => `${h.body} ${n(h.powerW)} W`).join(", ") || "none"}.` },
	];
	const summary = entries.map((e) => {
		const m = (materials[e.material] ?? spec.materials[e.material]) as { name?: string } | undefined;
		const p = heat.find((h) => h.body === e.id);
		return `${e.id}: ${e.cadName} → ${e.role}, ${m?.name ?? e.material}${p ? `, ${n(p.powerW)} W` : ""}`;
	});
	return { changes, problems, summary };
}
