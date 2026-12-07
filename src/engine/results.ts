/**
 * Reads function-object output: postProcessing/<region>/<name>/<startTime>/<file>.dat
 * Columns are tab-separated; the last '#' line names them. A restarted run adds
 * another start-time folder, so all folders are read in time order.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface DatTable {
	columns: string[];
	rows: string[][];
	/** Header values such as "Area" from surfaceFieldValue. */
	header: Record<string, string>;
}

export function readDat(caseDir: string, region: string, name: string): DatTable | undefined {
	const dir = join(caseDir, "postProcessing", region, name);
	if (!existsSync(dir)) return undefined;
	const starts = readdirSync(dir).filter((d) => !Number.isNaN(Number(d))).sort((a, b) => Number(a) - Number(b));
	const table: DatTable = { columns: [], rows: [], header: {} };
	for (const start of starts) {
		const file = readdirSync(join(dir, start)).find((f) => f.endsWith(".dat"));
		if (!file) continue;
		for (const line of readFileSync(join(dir, start, file), "utf8").split("\n")) {
			if (line.startsWith("#")) {
				const kv = /^#\s*([^:]+?)\s*:\s*(.+)$/.exec(line);
				if (kv && !line.includes("\t")) table.header[kv[1]] = kv[2].trim();
				else table.columns = line.replace(/^#\s*/, "").split("\t").map((c) => c.trim()).filter(Boolean);
			} else if (line.trim()) {
				table.rows.push(line.split("\t").map((c) => c.trim()));
			}
		}
	}
	return table.rows.length > 0 ? table : undefined;
}

/** Last value of a numeric column (default: the second column). */
export function latest(t: DatTable | undefined, column = 1): number | undefined {
	const row = t?.rows.at(-1);
	return row ? Number(row[column]) : undefined;
}

/** [iteration, value] pairs of a numeric column. */
export function series(t: DatTable | undefined, column = 1): Array<[number, number]> {
	return (t?.rows ?? []).map((r) => [Number(r[0]), Number(r[column])]);
}

/** wallHeatFlux: latest integral per patch, W. Positive means heat entering the region. */
export function latestHeatFlows(t: DatTable | undefined): Record<string, number> {
	const out: Record<string, number> = {};
	if (!t) return out;
	const lastTime = t.rows.at(-1)![0];
	for (const r of t.rows) if (r[0] === lastTime) out[r[1]] = Number(r[4]);
	return out;
}

/**
 * fieldMinMax (mode magnitude): latest min/max with locations in metres.
 *
 * Columns are `time, field, min, location(min), processor, max, location(max), processor`.
 * Read them by name when the header is there: taking position 4 as the maximum reads the
 * processor id instead (7 becomes -266 °C) and position 5 as the location parses the
 * temperature as a coordinate, which is exactly how `maxTemperature` once came out negative.
 */
export function latestMinMax(t: DatTable | undefined) {
	const r = t?.rows.at(-1);
	if (!r) return undefined;
	const at = (name: string, fallback: number) => {
		const i = t!.columns.indexOf(name);
		return i >= 0 ? i : fallback;
	};
	const point = (s: string | undefined): [number, number, number] | undefined => {
		if (s === undefined) return undefined;
		const v = s.replace(/[()]/g, "").trim().split(/\s+/).map(Number);
		return v.length === 3 && v.every(Number.isFinite) ? v as [number, number, number] : undefined;
	};
	const min = Number(r[at("min", 2)]);
	const max = Number(r[at("max", 5)]);
	if (!Number.isFinite(min) || !Number.isFinite(max)) return undefined;
	return { min, minAt: point(r[at("location(min)", 3)]), max, maxAt: point(r[at("location(max)", 6)]) };
}

/** solverInfo: latest initial residual of every solved field. */
export function latestResiduals(t: DatTable | undefined): Record<string, number> {
	const out: Record<string, number> = {};
	const r = t?.rows.at(-1);
	if (!t || !r) return out;
	t.columns.forEach((c, i) => {
		// Radiation intensities (fvDOM) are solved every few iterations and are not a convergence measure.
		if (c.endsWith("_initial") && !c.startsWith("ILambda")) out[c.replace(/_initial$/, "")] = Number(r[i]);
	});
	return out;
}
