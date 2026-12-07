/**
 * Uncertainty ranges: how far the results can move given what is uncertain in the inputs
 * (a TIM's conductivity ±15 %, a contact resistance ±50 %, a film coefficient ±20 %, the power ±5 %).
 *
 * One-at-a-time with central differences, first order as in the GUM (JCGM 100:2008): the baseline,
 * then each input at its low and its high value, each a full run. For a target quantity y:
 *
 *   u_i = |y(x_i + δ_i) − y(x_i − δ_i)| / 2       (the input's contribution)
 *   U   = √(Σ u_i²)                               (inputs assumed independent)
 *
 * and, when a mesh-independence study of the setup exists, the mesh error is combined the same
 * way. The asymmetry y(+) − y0 vs y0 − y(−) is reported: a large one means the response is not
 * linear over the range and the ± range is approximate. Interactions between inputs are not
 * estimated (one at a time); the contributions are ranked so the user sees which input to pin down.
 */
import type { Study, StudySummary } from "./study.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SimulationSpec } from "../spec/schema.ts";
import { meshStudyKey, QUANTITIES } from "./mesh-study.ts";

export interface UncertainInput {
	label: string;
	path: string;
	/** Half-width, in the input's own unit (absolute) or as a percentage of its value. */
	plusMinus?: number;
	percent?: number;
	reason: string;
}

export interface UncertaintyInfo {
	inputs: Array<UncertainInput & { value: number; low: number; high: number }>;
	/** The setup's identity (mesh-study.ts meshStudyKey): reports of runs of that setup show the ranges. */
	baseSpecHash: string;
	/** From a mesh study of the setup: each quantity's mesh error, in its unit. */
	meshErrors?: Partial<Record<keyof StudySummary, number>>;
}

export interface QuantityUncertainty {
	quantity: keyof StudySummary;
	label: string;
	unit: string;
	value: number;
	contributions: Array<{ input: string; u: number; low: number; high: number; asymmetry: number }>;
	meshError?: number;
	combined: number;
}

/** The low and high value of an input. */
export function inputRange(value: number, input: UncertainInput): { low: number; high: number } {
	const half = input.plusMinus ?? (Math.abs(value) * (input.percent ?? 0)) / 100;
	if (!(half > 0)) throw new Error(`'${input.label}': give a positive plusMinus or percent.`);
	const low = value - half;
	if (low <= 0 && value > 0) throw new Error(`'${input.label}': ${value} − ${half} is not positive; a physical input cannot go below zero, so give a smaller range.`);
	return { low, high: value + half };
}

/** The study's variants: the baseline, then every input low and high. */
export function uncertaintyVariants(info: UncertaintyInfo): Array<{ label: string; changes: Array<{ path: string; value: unknown }> }> {
	return [
		{ label: "baseline", changes: [] },
		...info.inputs.flatMap((i) => [
			{ label: `${i.label} low`, changes: [{ path: i.path, value: Number(i.low.toPrecision(8)) }] },
			{ label: `${i.label} high`, changes: [{ path: i.path, value: Number(i.high.toPrecision(8)) }] },
		]),
	];
}

/** Each target quantity's value, contributions and combined range, from a finished study. */
export function uncertaintyResult(study: Study): QuantityUncertainty[] {
	const info = study.uncertainty!;
	const byLabel = (l: string) => study.variants.find((v) => v.label === l && v.verified)?.summary;
	const base = byLabel("baseline");
	if (!base) return [];
	const out: QuantityUncertainty[] = [];
	for (const q of Object.keys(QUANTITIES) as Array<keyof StudySummary>) {
		const y0 = base[q];
		if (y0 === undefined || !Number.isFinite(y0)) continue;
		const contributions = [];
		let complete = true;
		for (const i of info.inputs) {
			const lo = byLabel(`${i.label} low`)?.[q];
			const hi = byLabel(`${i.label} high`)?.[q];
			if (lo === undefined || hi === undefined) {
				complete = false;
				break;
			}
			const u = Math.abs(hi - lo) / 2;
			const asymmetry = u > 0 ? (hi - y0 - (y0 - lo)) / (2 * u) : 0;
			contributions.push({ input: i.label, u, low: lo, high: hi, asymmetry });
		}
		if (!complete) continue;
		contributions.sort((a, b) => b.u - a.u);
		const mesh = info.meshErrors?.[q];
		const combined = Math.sqrt(contributions.reduce((s, c) => s + c.u * c.u, 0) + (mesh ?? 0) ** 2);
		const [label, unit] = QUANTITIES[q];
		out.push({ quantity: q, label, unit, value: y0, contributions, ...(mesh !== undefined ? { meshError: mesh } : {}), combined });
	}
	return out;
}

/** Lines for the agent and the study report. */
export function uncertaintyText(study: Study): string[] {
	const info = study.uncertainty!;
	const g = (x: number) => Number(x.toPrecision(3));
	const lines = [`Uncertainty from ${info.inputs.length} input(s): ${info.inputs.map((i) => `${i.label} ${g(i.low)}–${g(i.high)} (${i.reason})`).join("; ")}.`];
	const r = uncertaintyResult(study);
	if (!r.length) return [...lines, study.state === "running" ? "Runs in progress." : "Not every run finished verified; no ranges."];
	for (const q of r) {
		const d = q.unit === "°C" ? "K" : q.unit;
		const parts = q.contributions.map((c) => `${c.input} ±${g(c.u)} ${d}${Math.abs(c.asymmetry) > 0.2 ? ` (asymmetric ${g(100 * c.asymmetry)} %: nonlinear over the range)` : ""}`);
		if (q.meshError !== undefined) parts.push(`mesh ±${g(q.meshError)} ${d}`);
		lines.push(`${q.label}: ${Number(q.value.toPrecision(5))} ${q.unit} ± ${g(q.combined)} ${d} (${parts.join(", ")}).`);
	}
	lines.push("First order, one input at a time (GUM): interactions between inputs are not included; the largest contribution is the input worth pinning down.");
	return lines;
}

/** The latest finished uncertainty study of this setup in the project, with its ranges. */
export function uncertaintyFor(projectDir: string, spec: SimulationSpec): { study: Study; result: QuantityUncertainty[] } | undefined {
	const dir = join(projectDir, ".thermal", "studies");
	if (!existsSync(dir)) return undefined;
	const key = meshStudyKey(spec);
	const found = readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Study)
		.filter((s) => s.uncertainty?.baseSpecHash === key && s.state === "finished")
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
	if (!found) return undefined;
	const result = uncertaintyResult(found);
	return result.length ? { study: found, result } : undefined;
}
