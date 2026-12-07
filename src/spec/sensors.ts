/**
 * Sensor tables: thermocouple positions with measured temperatures, from CSV/TSV text or from the
 * text the attachment reader makes of a spreadsheet ("Row 2: A2: {"value":...} | B2: ...").
 *
 * Columns are found by their headers: name (sensor, id, label, TC), x, y, z, measured (T, temp,
 * temperature, measured), uncertainty (±, uncertainty, error, tolerance) and note (comment). Units
 * come from the headers ("x [mm]", "z (m)", "T_meas (K)", "x_mm") or from the caller; a table whose
 * units cannot be told is refused rather than guessed, because a table in metres read as
 * millimetres puts every sensor outside the model.
 */
import type { Probe } from "./schema.ts";

export type LengthUnit = "mm" | "m" | "cm" | "in";
export type TemperatureUnit = "C" | "K" | "F";

export interface SensorTableOptions {
	/** Unit of x, y, z when the headers do not say. */
	lengthUnit?: LengthUnit;
	/** Unit of the measured temperatures when the headers do not say. */
	temperatureUnit?: TemperatureUnit;
	/** Uncertainty for rows without their own, K. */
	uncertaintyK?: number;
}

export interface SensorTable {
	probes: Probe[];
	/** How each column was read, in words, for the user to confirm. */
	columns: string[];
	warnings: string[];
}

export class SensorTableError extends Error {}

const TO_MM: Record<LengthUnit, number> = { mm: 1, m: 1000, cm: 10, in: 25.4 };

/** Rows of cells from CSV/TSV/semicolon text or from the spreadsheet reader's text (first sheet with a header). */
export function tableRows(text: string): string[][] {
	const lines = text.replace(/^﻿/, "").split(/\r?\n/);
	if (lines.some((l) => /^Row \d+: [A-Z]+\d+: \{/.test(l))) return spreadsheetRows(lines);
	const body = lines.filter((l) => l.trim() && !/^\s*#/.test(l));
	if (!body.length) return [];
	const sep = ["\t", ";", ","].map((s) => ({ s, n: body[0].split(s).length })).sort((a, b) => b.n - a.n)[0];
	return body.map((l) => splitDelimited(l, sep.n > 1 ? sep.s : /\s+/));
}

function splitDelimited(line: string, sep: string | RegExp): string[] {
	if (typeof sep !== "string") return line.trim().split(sep);
	const out: string[] = [];
	let cur = "";
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (quoted) {
			if (c === '"' && line[i + 1] === '"') (cur += '"'), i++;
			else if (c === '"') quoted = false;
			else cur += c;
		} else if (c === '"') quoted = true;
		else if (c === sep) out.push(cur.trim()), (cur = "");
		else cur += c;
	}
	out.push(cur.trim());
	return out;
}

/** The attachment reader's spreadsheet text: one "Row n:" line per row, cells as "B3: {"value":...}". */
function spreadsheetRows(lines: string[]): string[][] {
	const sheets: string[][][] = [[]];
	for (const line of lines) {
		if (/^\[Sheet /.test(line)) {
			if (sheets.at(-1)!.length) sheets.push([]);
			continue;
		}
		const m = line.match(/^Row \d+: (.*)$/);
		if (!m) continue;
		const row: string[] = [];
		for (const cell of m[1].split(/ \| (?=[A-Z]+\d+: )/)) {
			const c = cell.match(/^([A-Z]+)\d+: (.*)$/);
			if (!c) continue;
			let value = "";
			try {
				const d = JSON.parse(c[2]) as { value?: unknown; cachedResult?: unknown };
				value = String(d.value ?? d.cachedResult ?? "");
			} catch {
				/* a merged-cell marker */
			}
			row[columnIndex(c[1])] = value;
		}
		sheets.at(-1)!.push(Array.from(row, (v) => v ?? ""));
	}
	return sheets.find((s) => s.some((r) => r.filter((c) => roleOf(c)).length >= 3)) ?? sheets[0] ?? [];
}

const columnIndex = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

type Role = "name" | "x" | "y" | "z" | "measured" | "uncertainty" | "note";

function roleOf(header: string): Role | undefined {
	const h = header.toLowerCase().replace(/[\[(].*?[\])]/g, "").replace(/[_\-./]/g, " ").trim();
	const w = h.split(/\s+/)[0] ?? "";
	if (/^(name|sensor|id|label|tc|thermocouple|channel|point)$/.test(w)) return "name";
	if (/^[xyz]$/.test(w)) return w as "x" | "y" | "z";
	if (/^(±|\+\/-|uncertainty|error|tolerance|accuracy|u)$/.test(w) || /uncertaint|tolerance|accuracy/.test(h)) return "uncertainty";
	if (/^(t|temp|temperature|measured|meas|reading|value)$/.test(w) || /temperature|measured/.test(h)) return "measured";
	if (/^(note|notes|comment|comments|remark|description)$/.test(w)) return "note";
	return undefined;
}

function lengthUnitOf(header: string): LengthUnit | undefined {
	const m = header.toLowerCase().match(/(?:[\[(]\s*|[_ /])(mm|m|cm|in|inch)\s*[\])]?\s*$/);
	return m ? (m[1] === "inch" ? "in" : (m[1] as LengthUnit)) : undefined;
}

function temperatureUnitOf(header: string): TemperatureUnit | undefined {
	const m = header.match(/(?:[\[(]\s*|[_ /])(°\s*C|degC|C|K|°\s*F|degF|F|℃)\s*[\])]?\s*$/i);
	if (!m) return undefined;
	const u = m[1].replace(/\s/g, "").toUpperCase();
	return u.includes("F") ? "F" : u === "K" ? "K" : "C";
}

const num = (s: string | undefined) => {
	if (s === undefined) return undefined;
	const t = s.trim().replace(/^±/, "").replace(/,(?=\d{1,}$)/, ".");
	if (!t) return undefined;
	const x = Number(t);
	return Number.isFinite(x) ? x : NaN;
};

const toC = (x: number, u: TemperatureUnit) => (u === "C" ? x : u === "K" ? x - 273.15 : ((x - 32) * 5) / 9);
/** A temperature difference to K. */
const toK = (x: number, u: TemperatureUnit) => (u === "F" ? (x * 5) / 9 : x);

export function parseSensorTable(text: string, opts: SensorTableOptions = {}): SensorTable {
	const rows = tableRows(text);
	const headerAt = rows.findIndex((r) => r.filter((c) => roleOf(c)).length >= 3);
	if (headerAt < 0) throw new SensorTableError("No header row with at least the columns x, y and z (and a sensor name or a temperature) was found. Put the column names in the first row: name, x, y, z, measured, uncertainty.");
	const header = rows[headerAt];
	const col: Partial<Record<Role, number>> = {};
	header.forEach((h, i) => {
		const r = roleOf(h);
		if (r && col[r] === undefined) col[r] = i;
	});
	for (const k of ["x", "y", "z"] as const) if (col[k] === undefined) throw new SensorTableError(`No '${k}' column in the header (${header.filter(Boolean).join(", ")}).`);

	const units = (["x", "y", "z"] as const).map((k) => lengthUnitOf(header[col[k]!]));
	const stated = units.filter((u): u is LengthUnit => !!u);
	if (new Set(stated).size > 1) throw new SensorTableError(`The coordinate columns state different units (${stated.join(", ")}).`);
	const lengthUnit = stated[0] ?? opts.lengthUnit;
	if (!lengthUnit) throw new SensorTableError("The table does not say the unit of x, y and z. Ask the user (mm or m?) and pass lengthUnit, or add it to the headers, for example 'x [mm]'.");
	if (stated[0] && opts.lengthUnit && stated[0] !== opts.lengthUnit) throw new SensorTableError(`The headers say ${stated[0]} but lengthUnit says ${opts.lengthUnit}.`);

	const tHeader = col.measured !== undefined ? header[col.measured] : undefined;
	const tStated = tHeader ? temperatureUnitOf(tHeader) : undefined;
	const temperatureUnit = tStated ?? opts.temperatureUnit;
	if (tHeader !== undefined && !temperatureUnit) throw new SensorTableError(`The table does not say the unit of '${tHeader}'. Ask the user (°C or K?) and pass temperatureUnit, or add it to the header, for example 'T [°C]'.`);
	if (tStated && opts.temperatureUnit && tStated !== opts.temperatureUnit) throw new SensorTableError(`The header says ${tStated} but temperatureUnit says ${opts.temperatureUnit}.`);
	const uHeader = col.uncertainty !== undefined ? header[col.uncertainty] : undefined;
	const uUnit = (uHeader ? temperatureUnitOf(uHeader) : undefined) ?? temperatureUnit ?? "C";

	const probes: Probe[] = [];
	const warnings: string[] = [];
	const names = new Set<string>();
	rows.slice(headerAt + 1).forEach((r, i) => {
		const line = headerAt + i + 2;
		if (r.every((c) => !c?.trim())) return;
		const xyz = (["x", "y", "z"] as const).map((k) => num(r[col[k]!]));
		if (xyz.some((v) => v === undefined || Number.isNaN(v))) {
			warnings.push(`Row ${line} skipped: x, y and z must all be numbers (${(["x", "y", "z"] as const).map((k) => r[col[k]!] ?? "").join(", ")}).`);
			return;
		}
		let name = (col.name !== undefined ? r[col.name] : "")?.trim() || `S${probes.length + 1}`;
		name = name.slice(0, 64);
		if (names.has(name)) {
			warnings.push(`Row ${line}: the name ${name} appears twice; the second is called ${name}#${line}.`);
			name = `${name}#${line}`.slice(0, 64);
		}
		names.add(name);
		const p: Probe = { name, pointMm: xyz.map((v) => Number((v! * TO_MM[lengthUnit]).toPrecision(12))) as [number, number, number] };
		const t = col.measured !== undefined ? num(r[col.measured]) : undefined;
		if (Number.isNaN(t)) warnings.push(`Row ${line}: measured value '${r[col.measured!]}' is not a number; the sensor is read without it.`);
		else if (t !== undefined) p.measuredC = Number(toC(t, temperatureUnit!).toPrecision(12));
		const u = col.uncertainty !== undefined ? num(r[col.uncertainty]) : undefined;
		if (u !== undefined && !Number.isNaN(u) && u > 0) p.uncertaintyK = Number(toK(u, uUnit).toPrecision(12));
		else if (opts.uncertaintyK !== undefined && p.measuredC !== undefined) p.uncertaintyK = opts.uncertaintyK;
		const note = col.note !== undefined ? r[col.note]?.trim() : undefined;
		if (note) p.note = note.slice(0, 400);
		probes.push(p);
	});
	if (!probes.length) throw new SensorTableError(`No sensor rows below the header.${warnings.length ? ` ${warnings.join(" ")}` : ""}`);
	if (probes.length > 200) throw new SensorTableError(`${probes.length} sensors; at most 200 can be read at once.`);
	const label: Record<TemperatureUnit, string> = { C: "°C", K: "K (converted to °C)", F: "°F (converted to °C)" };
	const columns = [
		`x, y, z from '${header[col.x!]}', '${header[col.y!]}', '${header[col.z!]}' in ${lengthUnit}${lengthUnit === "mm" ? "" : " (converted to mm)"}${stated.length ? "" : " (unit given, not in the headers)"}`,
		...(col.name !== undefined ? [`names from '${header[col.name]}'`] : ["no name column: sensors are called S1, S2, …"]),
		...(tHeader ? [`measured temperatures from '${tHeader}' in ${label[temperatureUnit!]}${tStated ? "" : " (unit given, not in the header)"}`] : ["no measured temperatures: simulated values only"]),
		...(uHeader ? [`uncertainty from '${uHeader}'`] : opts.uncertaintyK !== undefined ? [`uncertainty ±${opts.uncertaintyK} K for every measured sensor`] : []),
	];
	return { probes, columns, warnings };
}
