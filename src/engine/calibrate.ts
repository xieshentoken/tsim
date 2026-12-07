/**
 * Calibration against test data: one uncertain input (a contact resistance, a conductivity, a
 * film coefficient) adjusted within bounds until the run's sensors match their measured values.
 *
 * Each candidate is a full run (an adaptive study). The misfit is the RMS of simulated − measured
 * over the sensors with a measured value. The planner evaluates the two bounds and their middle
 * (geometric when the bounds span more than a factor of 20), then the vertex of the parabola
 * through the best point and its neighbours in RMS²: exact for a quantity that responds linearly
 * to the input (temperatures to a series contact resistance), close otherwise. It stops when the
 * vertex lands within 1 % (of the bracket) of an evaluated point, or at the run budget.
 *
 * The result is the calibrated value, its misfit, every sensor's residual, and the range of the
 * input over which the model agrees with the sensors within their stated uncertainty (RMS ≤ the
 * RMS of the uncertainties), from the parabola: the identifiability of the input, said plainly.
 */
import type { MetricValue } from "./types.ts";
import type { Study } from "./study.ts";
import type { Probe } from "../spec/schema.ts";

export interface CalibrationPoint {
	x: number;
	rms: number;
}

export interface CalibrationInfo {
	name: string;
	path: string;
	min: number;
	max: number;
	unit: string;
	budgetRuns: number;
	/** Where the search stands, for the user. */
	status: string;
	ended?: string;
}

/** Simulated − measured per sensor with a measured value, from a run's probeTemperature metrics. */
export function sensorResiduals(metrics: MetricValue[] | undefined, probes: Probe[]): Array<{ name: string; simulatedC: number; measuredC: number; residualK: number; uncertaintyK?: number }> {
	const out = [];
	for (const p of probes) {
		if (p.measuredC === undefined) continue;
		const m = metrics?.find((x) => x.metric === "probeTemperature" && (x.where ?? "").startsWith(`${p.name} at (`));
		if (!m) continue;
		out.push({ name: p.name, simulatedC: m.value, measuredC: p.measuredC, residualK: m.value - p.measuredC, ...(p.uncertaintyK !== undefined ? { uncertaintyK: p.uncertaintyK } : {}) });
	}
	return out;
}

export const rmsOf = (residuals: Array<{ residualK: number }>) => Math.sqrt(residuals.reduce((s, r) => s + r.residualK ** 2, 0) / Math.max(1, residuals.length));

/** The vertex of the parabola through three points (x, y), or undefined if they are collinear or open downward. */
function vertex(a: CalibrationPoint, b: CalibrationPoint, c: CalibrationPoint): number | undefined {
	const [x1, y1, x2, y2, x3, y3] = [a.x, a.rms ** 2, b.x, b.rms ** 2, c.x, c.rms ** 2];
	const d = (x1 - x2) * (x1 - x3) * (x2 - x3);
	if (d === 0) return undefined;
	const A = (x3 * (y2 - y1) + x2 * (y1 - y3) + x1 * (y3 - y2)) / d;
	const B = (x3 * x3 * (y1 - y2) + x2 * x2 * (y3 - y1) + x1 * x1 * (y2 - y3)) / d;
	if (!(A > 0)) return undefined;
	return -B / (2 * A);
}

/** The parabola in RMS² through the best evaluated point and its neighbours: a, b, c with y = a x² + b x + c. */
export function misfitParabola(points: CalibrationPoint[]): { a: number; b: number; c: number } | undefined {
	const s = [...points].sort((p, q) => p.x - q.x);
	if (s.length < 3) return undefined;
	const i = s.reduce((best, p, k) => (p.rms < s[best].rms ? k : best), 0);
	const j = Math.min(Math.max(i, 1), s.length - 2);
	const [p, q, r] = [s[j - 1], s[j], s[j + 1]];
	const d = (p.x - q.x) * (p.x - r.x) * (q.x - r.x);
	if (d === 0) return undefined;
	const [y1, y2, y3] = [p.rms ** 2, q.rms ** 2, r.rms ** 2];
	const a = (r.x * (y2 - y1) + q.x * (y1 - y3) + p.x * (y3 - y2)) / d;
	const b = (r.x * r.x * (y1 - y2) + q.x * q.x * (y3 - y1) + p.x * p.x * (y2 - y3)) / d;
	const c = y1 - a * p.x * p.x - b * p.x;
	return { a, b, c };
}

/** The next value to run, or undefined to stop, with the reason. */
export function nextCalibrationPoint(points: CalibrationPoint[], min: number, max: number, budget: number): { x?: number; reason: string } {
	const log = max / min > 20 && min > 0;
	const middle = log ? Math.sqrt(min * max) : (min + max) / 2;
	const seen = (x: number) => points.some((p) => Math.abs(p.x - x) <= 1e-12 * Math.max(1, Math.abs(x)));
	for (const [x, why] of [[min, "the lower bound"], [max, "the upper bound"], [middle, `the ${log ? "geometric " : ""}middle of the bounds`]] as const) {
		if (!seen(x)) return points.length >= budget ? { reason: "The run budget is used up." } : { x, reason: `Start: ${why}.` };
	}
	if (points.length >= budget) return { reason: "The run budget is used up." };
	const s = [...points].sort((p, q) => p.x - q.x);
	const i = s.reduce((best, p, k) => (p.rms < s[best].rms ? k : best), 0);
	if (i === 0 || i === s.length - 1) {
		const edge = s[i];
		return { reason: `The best fit is at the ${i === 0 ? "lower" : "upper"} bound (${edge.x.toPrecision(4)}): the calibrated value may lie outside the range given; widen it if that is plausible.` };
	}
	const v = vertex(s[i - 1], s[i], s[i + 1]);
	if (v === undefined) return { reason: "The misfit does not curve upward around the best point; the sensors do not pin this input down." };
	const x = Math.min(Math.max(v, s[i - 1].x), s[i + 1].x);
	const tol = 0.01 * (s[i + 1].x - s[i - 1].x);
	if (s.some((p) => Math.abs(p.x - x) <= tol)) return { reason: `Converged: the parabola's minimum (${x.toPrecision(4)}) lies at an evaluated point.` };
	return { x, reason: `The minimum of the parabola through the best three runs.` };
}

/** The calibrated value and the range consistent with the sensors' uncertainty. */
export function calibrationResult(points: CalibrationPoint[], uncertaintiesK: number[]): { best: CalibrationPoint; estimate?: number; estimateRms?: number; consistent?: [number, number]; threshold?: number } {
	const best = points.reduce((b, p) => (p.rms < b.rms ? p : b), points[0]);
	const par = misfitParabola(points);
	const threshold = uncertaintiesK.length ? Math.sqrt(uncertaintiesK.reduce((s, u) => s + u * u, 0) / uncertaintiesK.length) : undefined;
	if (!par || !(par.a > 0)) return { best, ...(threshold !== undefined ? { threshold } : {}) };
	const estimate = -par.b / (2 * par.a);
	const minY = par.c - (par.b * par.b) / (4 * par.a);
	const estimateRms = Math.sqrt(Math.max(0, minY));
	let consistent: [number, number] | undefined;
	if (threshold !== undefined && threshold ** 2 > minY) {
		const half = Math.sqrt((threshold ** 2 - minY) / par.a);
		consistent = [estimate - half, estimate + half];
	}
	return { best, estimate, estimateRms, ...(consistent ? { consistent } : {}), ...(threshold !== undefined ? { threshold } : {}) };
}

/** The calibration's runs, result and the sensors' residuals at the best fit. */
export function calibrationText(s: Study): string[] {
	const c = s.calibration!;
	const g = (x: number) => Number(x.toPrecision(4));
	const runs = s.variants.filter((v) => v.verified).map((v) => ({ v, x: Number(v.changes[0].value), res: sensorResiduals(v.metrics, c.probes) }));
	const points = runs.map((r) => ({ x: r.x, rms: rmsOf(r.res) }));
	const lines = [`Calibration of ${c.name} in [${c.min}, ${c.max}] against ${c.probes.length} sensor(s): ${c.ended ?? c.status}`, ...runs.map((r, i) => `  ${g(r.x)}: RMS ${g(points[i].rms)} K`)];
	if (points.length >= 3) {
		const result = calibrationResult(points, c.probes.flatMap((p) => (p.uncertaintyK !== undefined ? [p.uncertaintyK] : [])));
		const best = runs.find((r) => r.x === result.best.x)!;
		lines.push(`Best run: ${g(result.best.x)} (RMS ${g(result.best.rms)} K)${result.estimate !== undefined ? `; parabola minimum ${g(result.estimate)} (RMS ${g(result.estimateRms!)} K)` : ""}.`);
		if (result.consistent) lines.push(`Consistent with the sensors' uncertainty (RMS ≤ ${g(result.threshold!)} K): ${g(Math.max(c.min, result.consistent[0]))} to ${g(Math.min(c.max, result.consistent[1]))}.`);
		else if (result.threshold !== undefined) lines.push(`No value within the bounds brings the RMS below the sensors' uncertainty (${g(result.threshold)} K): the model misses something the input cannot make up for.`);
		lines.push(`Residuals at the best run: ${best.res.map((r) => `${r.name} ${r.residualK >= 0 ? "+" : ""}${g(r.residualK)} K`).join(", ")}.`);
	}
	return lines;
}


/** The calibration run that fits the sensors best. */
export function bestCalibrationRun(s: Study) {
	const c = s.calibration!;
	return s.variants.filter((v) => v.verified).map((v) => ({ v, rms: rmsOf(sensorResiduals(v.metrics, c.probes)) })).sort((a, b) => a.rms - b.rms)[0]?.v;
}

/** The adaptive study's planner: the next candidate from the runs so far, or undefined when done. */
export function calibrationPlanner(name: string, path: string, min: number, max: number, budget: number, probes: Probe[]) {
	return async (study: Study) => {
		const points = study.variants.filter((v) => v.verified).map((v) => ({ x: Number(v.changes[0].value), rms: rmsOf(sensorResiduals(v.metrics, probes)) })).filter((p) => Number.isFinite(p.rms));
		const next = nextCalibrationPoint(points, min, max, budget);
		if (study.calibration) study.calibration.status = next.reason;
		if (next.x === undefined) {
			if (study.calibration) study.calibration.ended = next.reason;
			return undefined;
		}
		return { label: `${name} = ${Number(next.x.toPrecision(4))}`, changes: [{ path, value: Number(next.x.toPrecision(6)) }], reason: next.reason };
	};
}
