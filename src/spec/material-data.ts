/**
 * Material data the user brings: tables pasted from a spreadsheet or CSV, and a spec material from
 * form or tool fields. Pure functions, shared by the main process (library, tools) and the renderer
 * (Materials panel). The plausibility checks are in material-check.ts.
 */
import type { SolidMaterial as Solid } from "./schema.ts";

export type { MaterialIssue } from "./material-check.ts";

type MechRow = NonNullable<NonNullable<Solid["mechanical"]>["temperatureTable"]>[number];

/** A library id from a name: "BN grease, batch 7" → "bnGreaseBatch7". */
export function materialId(name: string): string {
	const words = name.normalize("NFKD").replace(/[^\w\s-]/g, " ").split(/[\s_-]+/).filter(Boolean);
	const id = words.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join("");
	return /^[a-z]/.test(id) ? id : `m${id}`;
}

// ---------------------------------------------------------------- tables from a spreadsheet

export interface ParsedTable {
	/** k(T), when the table has a conductivity column. */
	conductivity?: Array<{ temperatureC: number; value: number }>;
	/** E, ν, CTE (and yield) per temperature, when it has E and CTE columns. */
	mechanical?: MechRow[];
	/** Specific heat near 25 °C, when given over temperature (the solvers take one value). */
	specificHeatJPerKgK?: number;
	/** What was understood, for the user to check. */
	notes: string[];
	errors: string[];
}

type Column = "T" | "k" | "E" | "nu" | "cte" | "yield" | "cp";

/** Column kind and the factor to SI-ish app units (°C, W/mK, GPa, ppm/K, MPa, J/kgK) from a header cell. */
function column(header: string): { kind: Column; scale: number; offset: number; unit: string } | undefined {
	const h = header.trim().toLowerCase().replace(/\s+/g, " ");
	const unit = (h.match(/[([]\s*([^)\]]+)\s*[)\]]/)?.[1] ?? h.split(" ").slice(1).join(" ")).replace(/\s/g, "");
	const name = h.replace(/[([].*$/, "").trim();
	if (/^(t|temp|temperature)\b/.test(name)) {
		if (/^k$|kelvin/.test(unit) && !/°/.test(unit)) return { kind: "T", scale: 1, offset: -273.15, unit: "K" };
		return { kind: "T", scale: 1, offset: 0, unit: "°C" };
	}
	if (/^(k|λ|lambda|conductivity|thermal conductivity|tc)\b/.test(name)) return { kind: "k", scale: 1, offset: 0, unit: "W/(m·K)" };
	if (/^(e|young|young's modulus|youngs modulus|modulus|elastic modulus)\b/.test(name)) {
		if (/mpa/.test(unit)) return { kind: "E", scale: 1e-3, offset: 0, unit: "MPa" };
		if (/^pa$/.test(unit)) return { kind: "E", scale: 1e-9, offset: 0, unit: "Pa" };
		return { kind: "E", scale: 1, offset: 0, unit: "GPa" };
	}
	if (/^(nu|ν|poisson|poisson's ratio|poissons ratio)\b/.test(name)) return { kind: "nu", scale: 1, offset: 0, unit: "" };
	if (/^(cte|α|alpha|expansion|thermal expansion|coefficient of thermal expansion)\b/.test(name)) {
		if (/^(1\/k|\/k|k-1|k\^-1|1\/°c)$/.test(unit)) return { kind: "cte", scale: 1e6, offset: 0, unit: "1/K" };
		return { kind: "cte", scale: 1, offset: 0, unit: "ppm/K" };
	}
	if (/^(yield|sy|σy|rp0\.?2|yield strength)\b/.test(name)) return { kind: "yield", scale: /gpa/.test(unit) ? 1000 : 1, offset: 0, unit: /gpa/.test(unit) ? "GPa" : "MPa" };
	if (/^(cp|c_p|specific heat|heat capacity)\b/.test(name)) return { kind: "cp", scale: /j\/(g|gk|g·k)/.test(unit) ? 1000 : 1, offset: 0, unit: /j\/(g|gk|g·k)/.test(unit) ? "J/(g·K)" : "J/(kg·K)" };
	return undefined;
}

/**
 * A table with a header row, from CSV, a spreadsheet paste (tabs) or semicolons with decimal
 * commas. Headers name the quantity and, optionally, the unit: "T (°C)" or "T [K]", "k (W/mK)",
 * "E (GPa)" or "E (MPa)", "nu", "CTE (ppm/K)" or "CTE (1/K)", "yield (MPa)", "cp (J/kgK)".
 */
export function parseMaterialTable(text: string): ParsedTable {
	const out: ParsedTable = { notes: [], errors: [] };
	const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
	if (lines.length < 2) {
		out.errors.push("Paste a header row and at least one row of numbers.");
		return out;
	}
	const sep = lines[0].includes("\t") ? "\t" : lines[0].includes(";") ? ";" : lines[0].includes(",") ? "," : /\s+/;
	const decimalComma = sep === ";" || (sep === "\t" && lines.slice(1).some((l) => /\d,\d/.test(l)));
	const cells = (l: string) => l.split(sep).map((c) => c.trim());
	const headers = cells(lines[0]);
	const cols = headers.map(column);
	const tIndex = cols.findIndex((c) => c?.kind === "T");
	if (tIndex < 0) {
		out.errors.push(`No temperature column found in "${lines[0]}"; name one T (°C) or T (K).`);
		return out;
	}
	headers.forEach((h, i) => {
		if (!cols[i]) out.notes.push(`Column "${h}" was not recognised and is left out.`);
	});
	const rows: Array<Partial<Record<Column, number>>> = [];
	for (const [n, l] of lines.slice(1).entries()) {
		const row: Partial<Record<Column, number>> = {};
		for (const [i, c] of cells(l).entries()) {
			const col = cols[i];
			if (!col || c === "") continue;
			const v = Number(decimalComma ? c.replace(",", ".") : c);
			if (!Number.isFinite(v)) {
				out.errors.push(`Row ${n + 2}, column "${headers[i]}": "${c}" is not a number.`);
				continue;
			}
			row[col.kind] = v * col.scale + col.offset;
		}
		if (row.T !== undefined) rows.push(row);
	}
	rows.sort((a, b) => a.T! - b.T!);
	for (const c of cols) if (c && c.kind !== "T" && c.scale !== 1) out.notes.push(`${c.kind === "cte" ? "CTE" : c.kind === "E" ? "E" : c.kind} converted from ${c.unit}.`);
	if (cols[tIndex]!.offset !== 0) out.notes.push("Temperatures converted from kelvin to °C.");
	const has = (k: Column) => rows.filter((r) => r[k] !== undefined);
	const round = (x: number) => Number(x.toPrecision(6));
	const kRows = has("k");
	if (kRows.length === 1) out.notes.push(`One conductivity value (${kRows[0].k} W/mK at ${kRows[0].T} °C): use it as a constant.`);
	if (kRows.length >= 2) out.conductivity = kRows.map((r) => ({ temperatureC: round(r.T!), value: r.k! }));
	const eRows = has("E");
	const cteRows = has("cte");
	if (eRows.length || cteRows.length) {
		const both = rows.filter((r) => r.E !== undefined && r.cte !== undefined);
		if (both.length < 2) out.errors.push("A mechanical table needs E and CTE on at least two rows (ν and yield are optional).");
		else {
			out.mechanical = both.map((r) => ({
				temperatureC: round(r.T!),
				youngsModulusGPa: round(r.E!),
				...(r.nu !== undefined ? { poissonRatio: r.nu } : {}),
				ctePpmPerK: round(r.cte!),
				...(r.yield !== undefined ? { yieldStrengthMPa: r.yield } : {}),
			}));
			out.notes.push("CTE values are taken as instantaneous (tangent) values; the app converts them to CalculiX's mean CTE. If your data sheet gives mean CTE from room temperature, say so.");
		}
	}
	const cpRows = has("cp");
	if (cpRows.length) {
		// One value near room temperature: the solvers take a constant specific heat.
		const near = cpRows.reduce((a, b) => (Math.abs(b.T! - 25) < Math.abs(a.T! - 25) ? b : a));
		out.specificHeatJPerKgK = round(near.cp!);
		if (cpRows.length > 1) out.notes.push(`Specific heat: the solvers take one value; using ${round(near.cp!)} J/(kg·K) at ${near.T} °C.`);
	}
	if (!out.conductivity && !out.mechanical && out.specificHeatJPerKgK === undefined && out.errors.length === 0) out.errors.push("No conductivity, E/CTE or cp columns with numbers were found.");
	return out;
}

// ---------------------------------------------------------------- a material from form or tool fields

export interface MaterialInputs {
	name: string;
	conductivityWPerMK?: number;
	densityKgPerM3: number;
	specificHeatJPerKgK?: number;
	emissivity?: number;
	mechanical?: { youngsModulusGPa: number; poissonRatio: number; ctePpmPerK: number; yieldStrengthMPa?: number; tangentModulusGPa?: number };
	/** Values over temperature as pasted (see parseMaterialTable). */
	table?: string;
	/** Where the values come from (becomes the source). */
	method: string;
}

/**
 * The spec material from single values and/or a pasted table. A table's k column becomes k(T); its E
 * and CTE columns a mechanical table, whose row nearest 25 °C fills the single values not given.
 */
export function materialFromInputs(p: MaterialInputs): { material?: Solid; notes: string[]; errors: string[] } {
	const parsed = p.table?.trim() ? parseMaterialTable(p.table) : undefined;
	const notes = parsed?.notes ?? [];
	if (parsed?.errors.length) return { notes, errors: parsed.errors };
	const errors: string[] = [];
	const cp = p.specificHeatJPerKgK ?? parsed?.specificHeatJPerKgK;
	if (cp === undefined) errors.push("Give the specific heat (or a cp column in the table).");
	const conductivity: Solid["conductivity"] | undefined = parsed?.conductivity ? { kind: "isotropicTable", wPerMK: parsed.conductivity } : p.conductivityWPerMK ? { kind: "isotropic", wPerMK: p.conductivityWPerMK } : undefined;
	if (!conductivity) errors.push("Give the conductivity, or a table with a k column.");
	if (parsed?.conductivity && p.conductivityWPerMK) notes.push("The table's k(T) is used; the single conductivity value is left out.");
	let mechanical: Solid["mechanical"] = p.mechanical ? { ...p.mechanical } : undefined;
	if (parsed?.mechanical) {
		const near = parsed.mechanical.reduce((a, b) => (Math.abs(b.temperatureC - 25) < Math.abs(a.temperatureC - 25) ? b : a));
		const nu = p.mechanical?.poissonRatio ?? near.poissonRatio;
		if (nu === undefined) errors.push("The mechanical table has no ν column: give Poisson's ratio.");
		else mechanical = { youngsModulusGPa: near.youngsModulusGPa, poissonRatio: nu, ctePpmPerK: near.ctePpmPerK, ...(near.yieldStrengthMPa ? { yieldStrengthMPa: near.yieldStrengthMPa } : {}), ...p.mechanical, temperatureTable: parsed.mechanical };
	}
	if (errors.length || !conductivity || cp === undefined) return { notes, errors };
	return {
		material: {
			kind: "solid",
			name: p.name,
			densityKgPerM3: p.densityKgPerM3,
			specificHeatJPerKgK: cp,
			conductivity,
			...(mechanical ? { mechanical } : {}),
			...(p.emissivity !== undefined ? { emissivity: p.emissivity } : {}),
			source: { kind: "measured", method: p.method },
		},
		notes,
		errors,
	};
}
