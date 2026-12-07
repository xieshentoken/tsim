/**
 * The user's goals (spec.goals): one objective and limits on the study table's numbers. Judges a run,
 * a study row or a hand estimate. Pure: shared by the engine, the tools and the renderer.
 */
import type { GoalQuantity, Goals, SimulationSpec } from "../spec/schema.ts";
import type { QuickKey, QuickResult } from "./quick.ts";

export type GoalValues = Partial<Record<GoalQuantity, number>>;

/** What each quantity is, what it needs in the setup, and the hand-estimate value that predicts it. */
export const GOAL_INFO: Record<GoalQuantity, { label: string; unit: string; needs: "heatFlux" | "coolant" | "lid" | "mechanics" | "cycle" | "any"; quick?: QuickKey }> = {
	maxSurfaceC: { label: "heated surface max", unit: "°C", needs: "heatFlux", quick: "heatedMaxC" },
	avgSurfaceC: { label: "heated surface average", unit: "°C", needs: "heatFlux", quick: "heatedAvgC" },
	spreadK: { label: "surface spread", unit: "K", needs: "heatFlux" },
	coolantRiseK: { label: "coolant rise", unit: "K", needs: "coolant", quick: "coolantRiseK" },
	pressureDropPa: { label: "pressure drop", unit: "Pa", needs: "coolant", quick: "pressureDropPa" },
	maxTemperatureC: { label: "hottest point (Tj)", unit: "°C", needs: "any", quick: "junctionC" },
	rJaKW: { label: "R junction–ambient", unit: "K/W", needs: "any", quick: "rJaKW" },
	rJcKW: { label: "R junction–case", unit: "K/W", needs: "lid", quick: "rJcKW" },
	rTimKmm2W: { label: "R TIM", unit: "K·mm²/W", needs: "lid", quick: "rTimKmm2W" },
	warpageUm: { label: "warpage", unit: "µm", needs: "mechanics" },
	maxVonMisesMPa: { label: "von Mises (P99)", unit: "MPa", needs: "mechanics" },
	residualWarpageUm: { label: "residual warpage", unit: "µm", needs: "cycle" },
	plasticStrainPct: { label: "plastic strain", unit: "%", needs: "cycle" },
};

/** Why a goal cannot be judged for this setup, or undefined. */
export function goalProblem(spec: SimulationSpec, q: GoalQuantity): string | undefined {
	const info = GOAL_INFO[q];
	switch (info.needs) {
		case "heatFlux":
			return spec.boundaries.some((b) => b.condition.kind === "heatFlux" || b.condition.kind === "surfacePower") ? undefined : `${info.label} needs a heated face (a heat flux or surface total-power boundary)`;
		case "coolant":
			return spec.boundaries.some((b) => b.condition.kind === "inlet") ? undefined : `${info.label} needs a coolant inlet`;
		case "lid":
			return spec.geometry.kind === "lidStack" ? undefined : `${info.label} is reported for lid stacks`;
		case "mechanics":
			return spec.mechanics ? undefined : `${info.label} needs a mechanics block (warpage and stress)`;
		case "cycle":
			return spec.mechanics?.cycle ? undefined : `${info.label} needs mechanics.cycle (power cycles)`;
		default:
			return undefined;
	}
}

export interface LimitResult {
	quantity: GoalQuantity;
	kind: "max" | "min";
	bound: number;
	value?: number;
	ok?: boolean;
	/** How far inside the limit (negative: outside), in the quantity's unit. */
	margin?: number;
}

export interface GoalEvaluation {
	objective?: number;
	limits: LimitResult[];
	/** All limits met; undefined while a limited value is unknown. */
	feasible?: boolean;
}

export function evaluateGoals(goals: Goals, v: GoalValues): GoalEvaluation {
	const limits: LimitResult[] = [];
	for (const l of goals.limits) {
		for (const kind of ["max", "min"] as const) {
			const bound = l[kind];
			if (bound === undefined) continue;
			const value = v[l.quantity];
			const margin = value === undefined ? undefined : kind === "max" ? bound - value : value - bound;
			limits.push({ quantity: l.quantity, kind, bound, value, margin, ok: margin === undefined ? undefined : margin >= 0 });
		}
	}
	const feasible = limits.some((l) => l.ok === false) ? false : limits.every((l) => l.ok !== undefined) ? true : undefined;
	return { objective: v[goals.objective.quantity], limits, feasible };
}

/** a better than b for the objective. */
export const better = (goals: Goals, a: number, b: number) => (goals.objective.sense === "minimize" ? a < b : a > b);

/** The hand estimate's predictions of the goal quantities. */
export function estimatedValues(e: QuickResult): GoalValues {
	if (!e.applicable) return {};
	const out: GoalValues = {};
	for (const [q, info] of Object.entries(GOAL_INFO) as Array<[GoalQuantity, (typeof GOAL_INFO)[GoalQuantity]]>) {
		const v = info.quick && e.values.find((x) => x.key === info.quick);
		if (v) out[q] = v.value;
	}
	// A cold plate's hottest point is its heated surface's maximum.
	if (out.maxTemperatureC === undefined && out.maxSurfaceC !== undefined) out.maxTemperatureC = out.maxSurfaceC;
	return out;
}

const fmt = (x: number) => String(Number(x.toPrecision(4)));

/** "minimise heated surface max (°C); pressure drop ≤ 20000 Pa". */
export function goalsText(goals: Goals): string {
	const o = GOAL_INFO[goals.objective.quantity];
	const limits = goals.limits.flatMap((l) => [
		...(l.max !== undefined ? [`${GOAL_INFO[l.quantity].label} ≤ ${fmt(l.max)} ${GOAL_INFO[l.quantity].unit}`] : []),
		...(l.min !== undefined ? [`${GOAL_INFO[l.quantity].label} ≥ ${fmt(l.min)} ${GOAL_INFO[l.quantity].unit}`] : []),
	]);
	return `${goals.objective.sense === "minimize" ? "minimise" : "maximise"} ${o.label} (${o.unit})${limits.length ? `; ${limits.join(", ")}` : ""}`;
}

/** One line per limit: value against bound and margin. */
export function evaluationText(goals: Goals, e: GoalEvaluation): string {
	const o = GOAL_INFO[goals.objective.quantity];
	const parts = [`${o.label} ${e.objective === undefined ? "not reported" : `${fmt(e.objective)} ${o.unit}`}`];
	for (const l of e.limits) {
		const info = GOAL_INFO[l.quantity];
		parts.push(l.value === undefined ? `${info.label}: not reported` : `${info.label} ${fmt(l.value)} ${l.kind === "max" ? "≤" : "≥"} ${fmt(l.bound)} ${info.unit}: ${l.ok ? `met, ${fmt(l.margin!)} to spare` : `missed by ${fmt(-l.margin!)}`}`);
	}
	return `${parts.join("; ")}. ${e.feasible === true ? "All limits met." : e.feasible === false ? "A limit is missed." : "Not every limited value is known."}`;
}
