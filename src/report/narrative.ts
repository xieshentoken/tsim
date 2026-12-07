/**
 * The agent's narrative, held to the report's data. A value is cited by key ({{key}}, replaced by
 * the exact formatted value) or written as a literal number with a unit; a literal must be a
 * correct rounding of a report value, or of the difference or percentage change between two values
 * of the same quantity. Anything else is rejected with the nearest values, so no number in a report
 * comes from the model's memory. Numbers without a recognised unit (counts, years) are not checked.
 */
import { formatValue, type NarrativeSection, type ReportValue } from "./model.ts";

export interface NarrativeInput {
	summary: string;
	discussion?: string;
	recommendations?: string;
	limitations?: string;
}

export interface NarrativeIssue {
	section: NarrativeSection["id"];
	text: string;
	reason: string;
	nearest?: string[];
}

/** Unit spellings → quantity and factor to that quantity's base unit. Longest spellings first. */
const UNITS: Array<[RegExp, string, number]> = [
	[/K·mm²\/W|K\s?mm²\/W|K·mm2\/W|Kmm²\/W/, "rTimArea", 1],
	[/W\/\(m²·K\)|W\/\(m2·K\)|W\/\(m²K\)|W\/m²K|W\/m2K|W\/m²·K/, "h", 1],
	[/W\/\(m·K\)|W\/m·K|W\/mK|W\/\(mK\)/, "k", 1],
	[/J\/\(kg·K\)|J\/kgK|J\/\(kgK\)/, "cp", 1],
	[/m²·K\/W|m2·K\/W/, "rArea", 1],
	[/kg\/m³|kg\/m3/, "rho", 1],
	[/W\/cm²|W\/cm2/, "flux", 1e4],
	[/W\/m²|W\/m2/, "flux", 1],
	[/L\/min|l\/min/, "flow", 1],
	[/kg\/s/, "massFlow", 1],
	[/m\/s/, "speed", 1],
	[/ppm\/K/, "cte", 1],
	[/K\/W/, "r", 1],
	[/°C|℃/, "tempC", 1],
	[/GPa/, "pressure", 1e9],
	[/MPa/, "pressure", 1e6],
	[/kPa/, "pressure", 1e3],
	[/Pa/, "pressure", 1],
	[/kW/, "power", 1e3],
	[/mW/, "power", 1e-3],
	[/W/, "power", 1],
	[/µm|μm|um/, "length", 1e-3],
	[/mm/, "length", 1],
	[/min/, "time", 60],
	[/K/, "deltaK", 1],
	[/%/, "percent", 1],
	[/s/, "time", 1],
];

/** The quantity and factor of a report value's unit, or undefined (dimensionless, cells). */
function quantityOf(unit: string): [string, number] | undefined {
	for (const [re, q, f] of UNITS) {
		const m = unit.match(re);
		if (m && m[0] === unit.trim()) return [q, f];
	}
	return undefined;
}

const UNIT_ALTERNATION = UNITS.map(([re]) => re.source).join("|");
/** A number (or a range a–b) followed by a unit that is not the start of a longer word. */
const NUMBER = new RegExp(`(?<![\\w.])([-−]?\\d+(?:\\.\\d+)?)(?:\\s*(?:–|-|to|至|~)\\s*([-−]?\\d+(?:\\.\\d+)?))?\\s?(${UNIT_ALTERNATION})(?![A-Za-z0-9²³])`, "g");

const parse = (s: string) => Number(s.replace("−", "-"));

/** The literal as written equals `candidate` rounded to the literal's precision (decimals, or at least two significant figures for 260, 2400). */
function roundsTo(literal: string, candidate: number): boolean {
	const x = parse(literal);
	const decimals = literal.includes(".") ? literal.split(".")[1].length : 0;
	if (Math.abs(Number(candidate.toFixed(decimals)) - x) < 1e-9 * Math.max(1, Math.abs(x))) return true;
	if (!literal.includes(".")) {
		const digits = literal.replace(/^[-−]/, "").replace(/0+$/, "").length;
		// "260" may be 255.7 to two significant figures; one figure ("300" for 256) is too loose to accept.
		if (digits >= 2 && digits < literal.replace(/^[-−]/, "").length) return Math.abs(Number(candidate.toPrecision(digits)) - x) < 1e-9 * Math.max(1, Math.abs(x));
	}
	return false;
}

interface Candidate { value: number; quantity: string; text: string }

function candidates(values: ReportValue[]): Candidate[] {
	const out: Candidate[] = [];
	const byQuantity = new Map<string, Array<{ v: number; label: string; unit: string }>>();
	for (const v of values) {
		const q = quantityOf(v.unit);
		if (!q) continue;
		const base = v.value * q[1];
		out.push({ value: base, quantity: q[0], text: `${v.key} = ${formatValue(v)}` });
		const list = byQuantity.get(q[0]) ?? [];
		list.push({ v: base, label: v.key, unit: v.unit });
		byQuantity.set(q[0], list);
	}
	// Differences and relative changes within a quantity; a difference of two °C values is in K.
	for (const [quantity, list] of byQuantity) {
		if (list.length > 400) continue;
		for (let i = 0; i < list.length; i++) {
			for (let j = 0; j < list.length; j++) {
				if (i === j) continue;
				const a = list[i];
				const b = list[j];
				const diff = Math.abs(a.v - b.v);
				if (j > i) out.push({ value: diff, quantity: quantity === "tempC" ? "deltaK" : quantity, text: `|${a.label} − ${b.label}|` });
				if (b.v !== 0 && quantity !== "tempC") out.push({ value: (100 * Math.abs(a.v - b.v)) / Math.abs(b.v), quantity: "percent", text: `change ${b.label} → ${a.label}` });
			}
		}
	}
	return out;
}

/** Replace placeholders, then check every literal number with a unit. */
export function prepareNarrative(input: NarrativeInput, values: ReportValue[]): { sections: NarrativeSection[]; issues: NarrativeIssue[] } {
	const byKey = new Map(values.map((v) => [v.key, v]));
	const pool = candidates(values);
	const issues: NarrativeIssue[] = [];
	const sections: NarrativeSection[] = [];
	for (const id of ["summary", "discussion", "recommendations", "limitations"] as const) {
		const raw = input[id];
		if (raw === undefined || !raw.trim()) continue;
		if (raw.length > 8000) issues.push({ section: id, text: `${raw.slice(0, 40)}…`, reason: "A section may have at most 8000 characters." });
		// Literals are checked on the text without placeholders, so a cited value is never re-checked.
		const unplaced = raw.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, " ");
		for (const m of unplaced.matchAll(NUMBER)) {
			const [whole, first, second, unitText] = m;
			const unit = UNITS.find(([re]) => { const u = unitText.match(re); return u && u[0] === unitText; });
			if (!unit) continue;
			const [, quantity, factor] = unit;
			for (const literal of second ? [first, second] : [first]) {
				const ok = pool.some((c) => c.quantity === quantity && roundsTo(literal, c.value / factor));
				if (ok) continue;
				const x = parse(literal) * factor;
				const nearest = pool.filter((c) => c.quantity === quantity).sort((a, b) => Math.abs(a.value - x) - Math.abs(b.value - x)).slice(0, 3).map((c) => c.text);
				issues.push({ section: id, text: whole.trim(), reason: nearest.length ? `${literal} ${unitText} is not a rounding of any report value, difference or change of this quantity` : `the report has no value in ${unitText}`, ...(nearest.length ? { nearest } : {}) });
			}
		}
		const text = raw.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (all, key: string) => {
			const v = byKey.get(key);
			if (!v) {
				issues.push({ section: id, text: all, reason: `unknown value key '${key}'` });
				return all;
			}
			return formatValue(v);
		});
		sections.push({ id, text: text.trim() });
	}
	if (!sections.some((s) => s.id === "summary")) issues.push({ section: "summary", text: "", reason: "The summary is required." });
	return { sections, issues };
}

export function issuesText(issues: NarrativeIssue[]): string {
	return issues.map((i) => `- ${i.section}: "${i.text}": ${i.reason}${i.nearest ? `. Nearest: ${i.nearest.join("; ")}` : ""}`).join("\n");
}
