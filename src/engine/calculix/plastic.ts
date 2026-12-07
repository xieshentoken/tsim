/**
 * Plastic strain and load cycles, for both mesh kinds: equivalent plastic strain (PEEQ, cumulative)
 * per part, its increment over the last power cycle (the plastic strain range that low-cycle
 * fatigue laws such as Coffin–Manson take), and whether the parts shake down (plasticity only in
 * the first cycle) or keep yielding every cycle.
 */
import type { SimulationSpec } from "../../spec/schema.ts";
import type { VerificationCheck } from "../types.ts";
import type { StepResults } from "./analysis.ts";
import type { DatResults } from "./results.ts";

const setName = (s: string) => `E${s.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`;
const round = (x: number, d = 4) => Number(x.toPrecision(d));

export function peeqStats(dat: DatResults, part: string): { max: number; elem: number; p99: number } | undefined {
	const set = dat.peeq?.get(setName(part));
	if (!set || set.size === 0) return undefined;
	const all: number[] = [];
	let max = { v: -1, elem: 0 };
	for (const [e, ips] of set) for (const v of ips) (all.push(v), v > max.v && (max = { v, elem: e }));
	all.sort((a, b) => a - b);
	return { max: max.v, elem: max.elem, p99: all[Math.floor(0.99 * (all.length - 1))] };
}

/** The power-off step that ends each cycle (the end of its cold dwell with creep), in order. */
export const cycleEnds = (history: StepResults[]) => history.filter((h) => h.step.kind === "room" && h.step.cycle >= 1 && h.step.phase !== "ramp");

/** The last step at room temperature with the power off: the residual (permanent) state. */
export const residualStep = (history?: StepResults[]) => (history ? cycleEnds(history).at(-1) : undefined);

/** Largest PEEQ increment at one integration point over the last cycle (from the end of the one before). */
export function lastCycleIncrement(history: StepResults[], part: string): number | undefined {
	const ends = cycleEnds(history);
	const last = ends.at(-1);
	if (!last) return undefined;
	const before = ends.length > 1 ? ends.at(-2) : [...history].reverse().find((h) => h.step.cycle === 0);
	const now = last.dat.peeq?.get(setName(part));
	if (!now) return undefined;
	const prev = before?.dat.peeq?.get(setName(part));
	let worst = 0;
	for (const [e, ips] of now) ips.forEach((v, i) => (worst = Math.max(worst, v - (prev?.get(e)?.[i] ?? 0))));
	return worst;
}

/** Plastic deformation (replaces the elastic-range check when plasticity is on), and shakedown over cycles. */
export function plasticChecks(spec: SimulationSpec, parts: string[], dat: DatResults, history?: StepResults[]): VerificationCheck[] {
	const checks: VerificationCheck[] = [];
	const final = history?.at(-1)?.dat ?? dat;
	const yielded = parts.flatMap((p) => {
		const s = peeqStats(final, p);
		return s && s.max > 1e-6 ? [`${p} (max ${round(100 * s.max, 3)} %, 99th percentile ${round(100 * s.p99, 3)} %)`] : [];
	});
	const creep = Object.values(spec.materials).some((m) => m.kind === "solid" && !!m.mechanical?.creep);
	checks.push({
		name: creep ? "Inelastic deformation" : "Plastic deformation",
		status: "pass",
		detail: yielded.length
			? `Equivalent ${creep ? "inelastic (plastic and creep)" : "plastic"} strain at the end: ${yielded.join(", ")}. ${creep ? "Norton creep with the given A, n and Q; plasticity" : "Linear hardening after yield"}: real behaviour is not that simple, so treat strains above a few % as indicative.`
			: creep ? "No part creeps or yields measurably." : "Nothing yields: every part stays elastic.",
	});
	const cycles = spec.mechanics?.cycle?.cycles ?? 0;
	if (history && cycles >= 2 && yielded.length) {
		const growing = parts.flatMap((p) => {
			const d = lastCycleIncrement(history, p);
			return d !== undefined && d > 1e-6 ? [`${p} ${round(100 * d, 3)} %`] : [];
		});
		checks.push({
			name: "Shakedown",
			status: growing.length ? "warning" : "pass",
			detail: growing.length
				? `Plastic strain still grows in the last of ${cycles} cycles (largest increment per cycle: ${growing.join(", ")}): the parts yield in every cycle, which is low-cycle fatigue. Use the increment with a fatigue law (Coffin–Manson) for the number of cycles to failure.`
				: `After the first cycle(s) the parts only deform elastically (no plastic strain in the last of ${cycles} cycles): they shake down, so plasticity does not accumulate.`,
		});
	}
	return checks;
}
