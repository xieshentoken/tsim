/**
 * Reads CalculiX results: the .frd file (nodal temperature, displacement, stress) and the
 * .dat file (integration-point stresses per element set, heat flows at prescribed
 * temperatures). Both are fixed-width text; numbers can run together ("2.1E-09-1.1E-23"),
 * so fields are cut by column, never split on spaces.
 */
import { existsSync, readFileSync } from "node:fs";

export interface FrdResults {
	/** Node id → index into the arrays below. */
	index: Map<number, number>;
	temperature?: Float64Array;
	/** ux, uy, uz per node, m. */
	displacement?: Float64Array;
	/** sxx, syy, szz, sxy, syz, szx per node, Pa (averaged over the elements at a node). */
	stress?: Float64Array;
}

/** Fixed-width result line: " -1" + node (10) + values (12 each). */
function parseValues(line: string, count: number): number[] {
	const out: number[] = [];
	for (let k = 0; k < count; k++) out.push(Number(line.slice(13 + 12 * k, 25 + 12 * k)));
	return out;
}

/** The last results in the file (the end of the last step). */
export function readFrd(file: string): FrdResults {
	return readFrdSteps(file).at(-1)?.results ?? { index: new Map() };
}

/**
 * Which step (1-based) ends at this total time: one of `ends` (CalculiX prints 7 significant
 * digits), or, without them, every whole time unit (steps of one unit each).
 */
function stepEndingAt(time: number, ends?: number[]): number | undefined {
	if (!ends) {
		const k = Math.round(time);
		return Math.abs(time - k) < 1e-6 && k >= 1 ? k : undefined;
	}
	const i = ends.findIndex((e) => Math.abs(time - e) <= 2e-6 * Math.max(1, Math.abs(e)));
	return i < 0 ? undefined : i + 1;
}

/**
 * Results at the end of each step (the time in each result block's 100CL header is the total
 * time); increments in between are skipped. `step` is 1-based.
 */
export function readFrdSteps(file: string, ends?: number[]): Array<{ time: number; step: number; results: FrdResults }> {
	const text = readFileSync(file, "latin1");
	const lines = text.split("\n");
	const index = new Map<number, number>();
	const out: Array<{ time: number; step: number; results: FrdResults }> = [];
	let i = 0;
	// Node block: "    2C" header, " -1" lines, " -3" end.
	while (i < lines.length && !/^\s+2C/.test(lines[i])) i++;
	for (i++; i < lines.length && !lines[i].startsWith(" -3"); i++) {
		if (!lines[i].startsWith(" -1")) continue;
		index.set(Number(lines[i].slice(3, 13)), index.size);
	}
	const n = index.size;
	let res: FrdResults | undefined;
	for (; i < lines.length; i++) {
		const head = /^\s+100C\S*\s+\S+\s+(\S+)/.exec(lines[i]);
		if (head) {
			const time = Number(head[1]);
			const step = stepEndingAt(time, ends);
			if (step === undefined) res = undefined;
			else if (out.at(-1)?.step !== step) {
				res = { index };
				out.push({ time, step, results: res });
			} else res = out.at(-1)!.results;
			continue;
		}
		const m = /^ -4\s+(\S+)\s+(\d+)/.exec(lines[i]);
		if (!m || !res) continue;
		const name = m[1];
		const comps = Number(m[2]);
		const width = name === "STRESS" ? 6 : name === "DISP" ? 3 : 1;
		const arr = new Float64Array(n * width);
		i++;
		while (lines[i]?.startsWith(" -5")) i++;
		for (; i < lines.length && !lines[i].startsWith(" -3"); i++) {
			if (!lines[i].startsWith(" -1")) continue;
			const k = index.get(Number(lines[i].slice(3, 13)));
			if (k === undefined) continue;
			const v = parseValues(lines[i], Math.min(comps, width));
			for (let c = 0; c < v.length; c++) arr[k * width + c] = v[c];
		}
		if (name === "NDTEMP") res.temperature = arr;
		if (name === "DISP") res.displacement = arr;
		if (name === "STRESS") res.stress = arr;
	}
	return out;
}

/** Integration-point stresses of one element: 8 points × (sxx, syy, szz, sxy, sxz, syz), Pa. */
export type IpStress = Map<number, number[][]>;

export interface DatResults {
	/** Element set (upper case) → element → integration points (at the end of the last step). */
	stress: Map<string, IpStress>;
	/** Node set (upper case) → total heat flow out of the model through it (RFL total), W. */
	heatFlow: Map<string, number>;
	/** Equivalent plastic strain per set → element → integration points (end of the last step). */
	peeq?: Map<string, Map<number, number[]>>;
	/** Per step (1-based, at its end time): the same maps at that time. */
	steps?: Map<number, { stress: Map<string, IpStress>; peeq: Map<string, Map<number, number[]>> }>;
}

/** The dat results at the end of step k (1-based), in the shape of a single-step file. */
export function datAtStep(dat: DatResults, k: number): DatResults {
	const s = dat.steps?.get(k);
	return { stress: s?.stress ?? new Map(), heatFlow: dat.heatFlow, peeq: s?.peeq ?? new Map() };
}

export function readDat(file: string, ends?: number[]): DatResults {
	const out: DatResults = { stress: new Map(), heatFlow: new Map(), peeq: new Map(), steps: new Map() };
	if (!existsSync(file)) return out;
	const lines = readFileSync(file, "latin1").split("\n");
	let set: IpStress | undefined;
	let pe: Map<number, number[]> | undefined;
	let flowSet: string | undefined;
	// Blocks at a step's end time are kept per step; increments in between are skipped.
	const at = (time: number) => {
		const k = stepEndingAt(time, ends);
		if (k === undefined) return undefined;
		if (!out.steps!.has(k)) out.steps!.set(k, { stress: new Map(), peeq: new Map() });
		return out.steps!.get(k)!;
	};
	for (const line of lines) {
		const s = /stresses \(elem, integ\.pnt\.,sxx,syy,szz,sxy,sxz,syz\) for set (\S+) and time\s+(\S+)/.exec(line);
		if (s) {
			const step = at(Number(s[2]));
			set = step ? new Map() : undefined;
			if (step && set) step.stress.set(s[1].toUpperCase(), set);
			pe = undefined;
			flowSet = undefined;
			continue;
		}
		const p = /equivalent plastic strain \(elem, integ\.pnt\.,pe\)\s*for set (\S+) and time\s+(\S+)/.exec(line);
		if (p) {
			const step = at(Number(p[2]));
			pe = step ? new Map() : undefined;
			if (step && pe) step.peeq.set(p[1].toUpperCase(), pe);
			set = undefined;
			flowSet = undefined;
			continue;
		}
		const h = /heat generation|external concentrated heat source|RFL|heat flux/i.test(line) && /for set (\S+)/.exec(line);
		if (h) {
			flowSet = h[1].toUpperCase();
			set = undefined;
			continue;
		}
		const parts = line.trim().split(/\s+/);
		if (pe && parts.length === 3) {
			const e = Number(parts[0]);
			const v = Number(parts[2]);
			if (!Number.isFinite(e) || !Number.isFinite(v)) continue;
			if (!pe.has(e)) pe.set(e, []);
			pe.get(e)!.push(v);
		} else if (set && parts.length === 8) {
			const e = Number(parts[0]);
			const values = parts.slice(2).map(Number);
			if (!Number.isFinite(e) || values.some((v) => !Number.isFinite(v))) continue;
			if (!set.has(e)) set.set(e, []);
			set.get(e)!.push(values);
		} else if (flowSet && parts.length >= 1 && parts.length <= 2 && Number.isFinite(Number(parts.at(-1))) && parts.at(-1) !== "") {
			// TOTALS=ONLY prints one number (the total) under the header.
			out.heatFlow.set(flowSet, Number(parts.at(-1)));
			flowSet = undefined;
		}
	}
	const last = [...out.steps!.keys()].sort((a, b) => a - b).at(-1);
	if (last !== undefined) {
		out.stress = out.steps!.get(last)!.stress;
		out.peeq = out.steps!.get(last)!.peeq;
	}
	return out;
}

/** von Mises stress of (sxx, syy, szz, sxy, sxz, syz), Pa. */
export function vonMises([sxx, syy, szz, sxy, sxz, syz]: number[]): number {
	return Math.sqrt(0.5 * ((sxx - syy) ** 2 + (syy - szz) ** 2 + (szz - sxx) ** 2) + 3 * (sxy ** 2 + sxz ** 2 + syz ** 2));
}

/** True when the CalculiX log reports an error. */
export const ccxFailed = (log: string) => /\*ERROR/.test(log);
