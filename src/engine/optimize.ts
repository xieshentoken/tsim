/**
 * Guided optimisation: the user's goals (spec.goals) over the variables a study may change, with
 * few solver runs. Cheap first:
 *
 *   1. screening: hundreds to a thousand candidates (full grid if small, else a Latin hypercube)
 *      through the hand estimate; candidates the spec rejects (or ports outside the cavity) drop out;
 *   2. the baseline (the confirmed setup) runs first, then a few good candidates far apart;
 *   3. after every run the hand estimate is calibrated on the runs so far: per goal quantity a scale
 *      on its rise above the reference temperature (or on Δp), plus the runs' remaining residuals
 *      spread by inverse-distance weighting. The residuals also carry what the network cannot see
 *      (where a port sits in the plenum, a jet);
 *   4. refinement: the calibrated model's best candidate among the screened ones and steps around the
 *      best run, the step halving when a refinement does not improve; it ends when the budget is
 *      spent or no candidate is predicted to gain.
 *
 * Everything here is pure (the planner runs the hand estimate, not the solver), so it is tested
 * offline against a known answer; StudyRunner.startAdaptive does the runs.
 */
import { Value } from "typebox/value";
import type { Goals, GoalQuantity, SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import type { MaterialHit } from "../spec/user-library.ts";
import { validateSpec } from "../spec/validate.ts";
import type { LayerResult } from "./cad/worker.ts";
import { better, estimatedValues, evaluateGoals, GOAL_INFO, type GoalValues } from "./goals.ts";
import { quickEstimate, type QuickContext } from "./quick.ts";
import { applyVariant, type OptimizationInfo, type Planner, type Study, type VariantInput, type VariantResult } from "./study.ts";

export interface VariableInput {
	/** Short name with unit, e.g. "flow L/min" or "port Ø mm". */
	name: string;
	/** JSON pointers set to the same value, e.g. both ports' diameters. */
	paths: string[];
	min?: number;
	max?: number;
	/** Round range values to this step. */
	step?: number;
	/** A list of values (coolant presets, …). */
	values?: unknown[];
	/** Material ids (user's library or typical values) for a /materials/<slot> path. */
	materials?: string[];
}

interface Variable {
	name: string;
	paths: string[];
	kind: "range" | "list";
	min: number;
	max: number;
	step?: number;
	/** list: the values put into the spec, and how they are shown. */
	values: unknown[];
	shown: string[];
	materials?: string[];
}

/** A candidate: one number in [0, 1] per variable (snapped to its value). */
type Point = number[];

interface Screened {
	u: Point;
	est: GoalValues;
	/** Rises are measured from here (inlet or ambient, °C). */
	ref: number;
	headline?: VariantResult["estimate"];
}

export interface OptimizationSetup {
	variables: Variable[];
	screened: Screened[];
	base: Screened;
	/** Variables whose whole range leaves the hand estimate's goal values unchanged. */
	unseen: string[];
	notes: string[];
}

const fmt = (x: number) => String(Number(x.toPrecision(4)));

// ---------------------------------------------------------------- variables

export function variablesFrom(spec: SimulationSpec, inputs: VariableInput[], resolve: (id: string) => MaterialHit | undefined): Variable[] {
	if (inputs.length === 0) throw new Error("Give at least one variable.");
	const names = new Set<string>();
	return inputs.map((v) => {
		if (names.has(v.name)) throw new Error(`Two variables are called '${v.name}'.`);
		names.add(v.name);
		if (v.paths.length === 0) throw new Error(`Variable '${v.name}' has no path.`);
		for (const p of v.paths) {
			if ((spec.geometry.kind === "cad" && p.startsWith("/geometry")) || p.startsWith("/mesh") || p.startsWith("/execution")) throw new Error(`Variable '${v.name}': ${p} cannot change (the mesh choice holds for every run).`);
			if (!Value.Pointer.Has(spec, p)) throw new Error(`Variable '${v.name}': the spec has no ${p}.`);
		}
		if (v.materials) {
			const slot = v.paths[0].match(/^\/materials\/([^/]+)$/)?.[1];
			if (!slot || v.paths.length !== 1) throw new Error(`Variable '${v.name}': materials go on one path /materials/<slot>.`);
			const current = spec.materials[slot];
			if (current?.kind !== "solid") throw new Error(`Variable '${v.name}': '${slot}' is not a solid material.`);
			const values = v.materials.map((id) => {
				const hit = resolve(id);
				if (!hit) throw new Error(`Variable '${v.name}': no material '${id}'.`);
				if (hit.material.kind !== "solid") throw new Error(`Variable '${v.name}': fluid '${id}' cannot replace solid '${slot}'.`);
				const m: SolidMaterial = structuredClone(hit.material);
				// The finish sets emissivity, not the material (as in compare_materials).
				if (current.emissivity !== undefined) m.emissivity = current.emissivity;
				return m;
			});
			return { name: v.name, paths: v.paths, kind: "list" as const, min: 0, max: values.length - 1, values, shown: values.map((m) => m.name), materials: v.materials };
		}
		if (v.values) {
			if (v.values.length < 2) throw new Error(`Variable '${v.name}': give at least two values.`);
			return { name: v.name, paths: v.paths, kind: "list" as const, min: 0, max: v.values.length - 1, values: v.values, shown: v.values.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))) };
		}
		if (v.min === undefined || v.max === undefined || !(v.max > v.min)) throw new Error(`Variable '${v.name}': give min < max, or values.`);
		return { name: v.name, paths: v.paths, kind: "range" as const, min: v.min, max: v.max, step: v.step, values: [], shown: [] };
	});
}

/** The value a variable takes at u, snapped to its step or list entry. */
function valueAt(v: Variable, u: number): { value: unknown; shown: string; u: number } {
	if (v.kind === "list") {
		const n = v.values.length;
		const i = Math.min(n - 1, Math.max(0, Math.floor(u * n)));
		return { value: v.values[i], shown: v.shown[i], u: (i + 0.5) / n };
	}
	let x = v.min + Math.min(1, Math.max(0, u)) * (v.max - v.min);
	if (v.step) x = Math.min(v.max, v.min + Math.round((x - v.min) / v.step) * v.step);
	x = Number(x.toPrecision(6));
	return { value: x, shown: fmt(x), u: (x - v.min) / (v.max - v.min) };
}

const snap = (vars: Variable[], u: Point): Point => vars.map((v, i) => valueAt(v, u[i]).u);

/** Where the confirmed spec sits in the variables' space. */
function basePoint(spec: SimulationSpec, vars: Variable[]): Point {
	return vars.map((v) => {
		const now = Value.Pointer.Get(spec, v.paths[0]);
		if (v.kind === "range") return typeof now === "number" ? Math.min(1, Math.max(0, (now - v.min) / (v.max - v.min))) : 0.5;
		const i = v.values.findIndex((x) => JSON.stringify(x) === JSON.stringify(now) || (v.materials && (x as SolidMaterial).name === (now as SolidMaterial | undefined)?.name));
		return i < 0 ? 0.5 : (i + 0.5) / v.values.length;
	});
}

export function changesAt(vars: Variable[], u: Point): VariantInput["changes"] {
	return vars.flatMap((v, i) => {
		const { value } = valueAt(v, u[i]);
		return v.paths.map((path) => ({ path, value }));
	});
}

export function labelAt(vars: Variable[], u: Point): string {
	return vars.map((v, i) => `${v.name} ${valueAt(v, u[i]).shown}`).join(", ");
}

function pointValues(vars: Variable[], u: Point): Record<string, unknown> {
	return Object.fromEntries(vars.map((v, i) => [v.name, v.kind === "list" ? valueAt(v, u[i]).shown : valueAt(v, u[i]).value]));
}

/** A run's recorded variable values back to a point; fallback for values outside the variables. */
function pointToU(vars: Variable[], point: Record<string, unknown>, fallback: Point): Point {
	return vars.map((x, i) => {
		const val = point[x.name];
		const u = x.kind === "range" ? (typeof val === "number" ? (val - x.min) / (x.max - x.min) : NaN) : (x.shown.indexOf(String(val)) + 0.5) / x.values.length;
		return Number.isFinite(u) && u >= 0 ? Math.min(1, u) : fallback[i];
	});
}

// ---------------------------------------------------------------- designs

/** Small, seeded generator: the same request screens the same candidates. */
export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Latin hypercube: n points, each variable's range cut into n strata used once. */
export function latinHypercube(n: number, d: number, random: () => number): Point[] {
	const cols = Array.from({ length: d }, () => {
		const p = Array.from({ length: n }, (_, i) => i);
		for (let i = n - 1; i > 0; i--) {
			const j = Math.floor(random() * (i + 1));
			[p[i], p[j]] = [p[j], p[i]];
		}
		return p;
	});
	return Array.from({ length: n }, (_, i) => cols.map((c) => (c[i] + random()) / n));
}

/** Levels per variable for a full grid: list entries, range steps (at most 50), else 9. */
function levels(v: Variable): number {
	if (v.kind === "list") return v.values.length;
	if (v.step) return Math.min(50, Math.floor((v.max - v.min) / v.step + 1e-9) + 1);
	return 9;
}

export function design(vars: Variable[], maxCandidates: number, seed = 1): Point[] {
	const counts = vars.map(levels);
	const total = counts.reduce((a, b) => a * b, 1);
	if (total <= maxCandidates) {
		const out: Point[] = [];
		const rec = (i: number, u: number[]) => {
			if (i === vars.length) return void out.push(u);
			const n = counts[i];
			for (let k = 0; k < n; k++) rec(i + 1, [...u, vars[i].kind === "list" ? (k + 0.5) / n : n === 1 ? 0.5 : k / (n - 1)]);
		};
		rec(0, []);
		return out;
	}
	return latinHypercube(maxCandidates, vars.length, rng(seed)).map((u) => snap(vars, u));
}

// ---------------------------------------------------------------- screening

/** Ports must stay inside the cavity outline (the worker would refuse them at meshing). */
function portsFit(spec: SimulationSpec, layer?: LayerResult): boolean {
	const fd = spec.fluidDomain;
	if (fd?.kind !== "coverPlate" || !layer) return true;
	const [x0, y0] = layer.outline.min.map((v) => v * 1000);
	const [x1, y1] = layer.outline.max.map((v) => v * 1000);
	return fd.ports.every((p) => p.xMm - p.diameterMm / 2 >= x0 - 1e-6 && p.xMm + p.diameterMm / 2 <= x1 + 1e-6 && p.yMm - p.diameterMm / 2 >= y0 - 1e-6 && p.yMm + p.diameterMm / 2 <= y1 + 1e-6);
}

function screen(spec: SimulationSpec, vars: Variable[], u: Point, ctx: QuickContext): Screened | undefined {
	let s: SimulationSpec;
	try {
		s = applyVariant(spec, { label: "candidate", changes: changesAt(vars, u) });
	} catch {
		return undefined;
	}
	if (validateSpec(s).some((i) => i.level === "error") || !portsFit(s, ctx.layer)) return undefined;
	const e = quickEstimate(s, { ...ctx, sensitivity: false });
	const v = e.applicable ? e.values[0] : undefined;
	return { u, est: estimatedValues(e), ref: e.applicable ? e.referenceC : 0, headline: v && { label: v.label, value: v.value, unit: v.unit, low: v.low, high: v.high } };
}

export function setUp(spec: SimulationSpec, goals: Goals, vars: Variable[], ctx: QuickContext, maxCandidates = 1000): OptimizationSetup {
	const notes: string[] = [];
	const b = basePoint(spec, vars);
	const base = screen(spec, vars, b, ctx) ?? { u: b, est: {}, ref: 0 };
	// The baseline as confirmed, not snapped: its estimate is of the spec itself.
	const own = quickEstimate(spec, { ...ctx, sensitivity: false });
	base.est = estimatedValues(own);
	base.ref = own.applicable ? own.referenceC : 0;
	if (own.applicable) base.headline = { label: own.values[0].label, value: own.values[0].value, unit: own.values[0].unit, low: own.values[0].low, high: own.values[0].high };
	const screened = design(vars, maxCandidates).map((u) => screen(spec, vars, u, ctx)).filter((x): x is Screened => !!x);
	if (screened.length === 0) throw new Error("No candidate in these ranges is a valid setup (check the ranges: ports inside the cavity, no overlaps).");
	const quantities = [goals.objective.quantity, ...goals.limits.map((l) => l.quantity)];
	const seenBy = quantities.filter((q) => GOAL_INFO[q].quick && base.est[q] !== undefined);
	if (seenBy.length === 0) notes.push("The hand estimate predicts none of the goal quantities here, so the runs alone guide the search.");
	// A variable the network cannot see: its whole range leaves every predicted goal value unchanged.
	const unseen = vars
		.filter((v, i) => {
			const at = (x: number) => screen(spec, vars, b.map((y, j) => (j === i ? x : y)), ctx);
			const ends = [at(0), at(0.5), at(1)].filter((x): x is Screened => !!x);
			return ends.length >= 2 && seenBy.every((q) => ends.every((e) => Math.abs((e.est[q] ?? 0) - (ends[0].est[q] ?? 0)) <= 1e-9 * (1 + Math.abs(ends[0].est[q] ?? 0))));
		})
		.map((v) => v.name);
	if (unseen.length) notes.push(`The hand estimate does not see ${unseen.join(", ")} (e.g. where a port sits along the plenum); for ${unseen.length > 1 ? "these" : "it"} the runs decide, so the first runs are spread out.`);
	return { variables: vars, screened, base, unseen, notes };
}

// ---------------------------------------------------------------- the calibrated model

interface Run {
	u: Point;
	value: GoalValues;
	est: GoalValues;
	ref: number;
}

const dist = (a: Point, b: Point) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0) / Math.max(1, a.length));

/** Rises are scaled from the reference temperature (°C quantities) or from zero. */
const refOf = (q: GoalQuantity, ref: number) => (GOAL_INFO[q].unit === "°C" ? ref : 0);

/**
 * The hand estimate corrected by the runs: per quantity a least-squares scale on the rise, then the
 * runs' residuals by inverse-distance weighting (exact at every run). Quantities the network does not
 * predict come from the runs alone.
 */
export function calibrated(runs: Run[], q: GoalQuantity): { scale?: number; predict: (c: Screened) => number | undefined } {
	const have = runs.filter((r) => r.value[q] !== undefined);
	if (have.length === 0) return { predict: (c) => c.est[q] };
	const withEst = have.filter((r) => r.est[q] !== undefined);
	let scale: number | undefined;
	if (withEst.length > 0) {
		let num = 0;
		let den = 0;
		for (const r of withEst) {
			const o = refOf(q, r.ref);
			num += (r.value[q]! - o) * (r.est[q]! - o);
			den += (r.est[q]! - o) ** 2;
		}
		scale = den > 0 ? Math.min(3, Math.max(0.3, num / den)) : 1;
	}
	const base = (c: { est: GoalValues; ref: number }) => (scale !== undefined && c.est[q] !== undefined ? refOf(q, c.ref) + scale * (c.est[q]! - refOf(q, c.ref)) : undefined);
	const residuals = have.map((r) => ({ u: r.u, r: r.value[q]! - (base(r) ?? 0) }));
	return {
		scale,
		predict: (c) => {
			const b0 = base(c);
			if (b0 === undefined && scale !== undefined) return undefined;
			let w = 0;
			let s = 0;
			for (const x of residuals) {
				const d = dist(c.u, x.u);
				if (d < 1e-9) return (b0 ?? 0) + x.r;
				w += 1 / (d * d);
				s += x.r / (d * d);
			}
			return (b0 ?? 0) + s / w;
		},
	};
}

function predictAll(goals: Goals, runs: Run[], c: Screened): GoalValues {
	const out: GoalValues = {};
	for (const q of new Set([goals.objective.quantity, ...goals.limits.map((l) => l.quantity)])) {
		const v = calibrated(runs, q).predict(c);
		if (v !== undefined) out[q] = v;
	}
	return out;
}

/** Sum of how far each limit is missed, relative to the limit. */
function violation(goals: Goals, v: GoalValues): number {
	return evaluateGoals(goals, v).limits.reduce((s, l) => s + (l.margin !== undefined && l.margin < 0 ? -l.margin / Math.max(1e-9, Math.abs(l.bound)) : 0), 0);
}

// ---------------------------------------------------------------- the planner

export interface PlannerOptions {
	budgetRuns: number;
	/** Compatible, warning-free solver evidence from previous studies; never counted as new runs. */
	priorResults?: VariantResult[];
	/** First runs (baseline included) spread over the space before refining. */
	initialRuns?: number;
	/** Hand estimate of a spec outside the screened set (refinement steps); default: none. */
	estimate?: (u: Point) => Screened | undefined;
}

/** The runs so far as the model sees them: verified variants with a point and a result. */
function runsOf(study: Study, vars: Variable[], setup: OptimizationSetup): Run[] {
	return study.variants
		.filter((v) => v.verified && !v.warnings?.length && !v.failedChecks?.length && v.summary && v.point)
		.map((v) => {
			const s = v.summary as Record<string, number | undefined>;
			const value: GoalValues = {};
			for (const q of Object.keys(GOAL_INFO) as GoalQuantity[]) if (s[q] !== undefined) value[q] = s[q];
			return { u: pointToU(vars, v.point!, setup.base.u), value, est: (v.hand?.values ?? {}) as GoalValues, ref: v.hand?.ref ?? setup.base.ref };
		});
}

/** The hand estimate at any point (refinement steps between the screened candidates). */
export function estimator(spec: SimulationSpec, setup: OptimizationSetup, ctx: QuickContext): (u: Point) => Screened | undefined {
	return (u) => screen(spec, setup.variables, u, ctx);
}

/** The best verified run that meets every limit (or, if none does, the one closest to them). */
export function bestRun(goals: Goals, study: Study): { variant: VariantResult; feasible: boolean } | undefined {
	const done = study.variants.filter((v) => v.verified && v.summary);
	const scored = done.map((v) => ({ v, e: evaluateGoals(goals, v.summary as GoalValues) })).filter((x) => x.e.objective !== undefined);
	const ok = scored.filter((x) => x.e.feasible);
	if (ok.length) return { variant: ok.reduce((a, b) => (better(goals, b.e.objective!, a.e.objective!) ? b : a)).v, feasible: true };
	if (!scored.length) return undefined;
	return { variant: scored.reduce((a, b) => (violation(goals, b.v.summary as GoalValues) < violation(goals, a.v.summary as GoalValues) ? b : a)).v, feasible: false };
}

/**
 * The next candidate after each run. Records the estimate and screening reference on the variant so
 * a resumed study rebuilds the same model.
 */
export function planner(goals: Goals, setup: OptimizationSetup, info: OptimizationInfo, opts: PlannerOptions): Planner {
	const vars = setup.variables;
	const d = vars.length;
	const nInit = Math.min(opts.budgetRuns, opts.initialRuns ?? Math.max(3, Math.min(d + 1, 5)));
	const make = (c: Screened, reason: string, runs: Run[]) => {
		const predicted = predictAll(goals, runs, c);
		return {
			label: labelAt(vars, c.u),
			changes: changesAt(vars, c.u),
			reason,
			estimate: c.headline,
			point: pointValues(vars, c.u),
			predicted,
			hand: { values: c.est, ref: c.ref },
		};
	};
	/**
	 * Candidates near the best run. The model costs nothing to evaluate, so steps of ¼ to 1/32 of each
	 * range, a small cloud, and (from a run that meets the limits) the points along each range variable
	 * where a limit starts to bind are all looked at; only the pick is run. The boundary points aim 1 %
	 * inside the limits, so a small model error does not miss them.
	 */
	const around = (centre: Point, runs: Run[], g: Goals, feasible: boolean, seed: number): Screened[] => {
		const out: Screened[] = [];
		const at = (u: Point) => opts.estimate!(snap(vars, u.map((x) => Math.min(1, Math.max(0, x)))));
		const add = (u: Point) => {
			const c = at(u);
			if (c) out.push(c);
		};
		for (const r of [0.25, 0.125, 0.0625, 0.03125]) {
			for (let i = 0; i < d; i++) for (const sgn of [-1, 1]) add(centre.map((x, j) => (j === i ? x + sgn * Math.max(r, vars[i].kind === "list" ? 1 / vars[i].values.length : 0) : x)));
		}
		const random = rng(1000 + seed);
		for (let k = 0; k < 40; k++) add(centre.map((x) => x + (random() - 0.5) * 0.3));
		if (feasible) {
			const inside: Goals = { ...g, limits: g.limits.map((l) => ({ ...l, ...(l.max !== undefined ? { max: l.max - 0.01 * Math.abs(l.max) } : {}), ...(l.min !== undefined ? { min: l.min + 0.01 * Math.abs(l.min) } : {}) })) };
			for (let i = 0; i < d; i++) {
				if (vars[i].kind !== "range") continue;
				for (const end of [0, 1]) {
					const towards = (t: number) => centre.map((x, j) => (j === i ? x + t * (end - x) : x));
					const far = at(towards(1));
					if (!far || violation(inside, predictAll(inside, runs, far)) === 0) continue;
					let lo = 0;
					let hi = 1;
					for (let k = 0; k < 30; k++) {
						const mid = (lo + hi) / 2;
						const c = at(towards(mid));
						if (c && violation(inside, predictAll(inside, runs, c)) === 0) lo = mid;
						else hi = mid;
					}
					if (lo > 0) add(towards(lo));
				}
			}
		}
		return out;
	};

	/** What relaxing the first limit by 10 % would buy, by the calibrated model, for the report. */
	const tradeOff = (study: Study, runs: Run[]) => {
		const l = goals.limits[0];
		const best = bestRun(goals, study);
		const bv = best?.feasible ? (best.variant.summary as GoalValues)[goals.objective.quantity] : undefined;
		if (!l || !best?.feasible || bv === undefined || !best.variant.point) return undefined;
		const relaxed: Goals = { ...goals, limits: goals.limits.map((x, i) => (i === 0 ? { ...x, ...(x.max !== undefined ? { max: x.max * 1.1 } : {}), ...(x.min !== undefined ? { min: x.min * 0.9 } : {}) } : x)) };
		const pool = [...setup.screened, ...(opts.estimate ? around(pointToU(vars, best.variant.point, setup.base.u), runs, relaxed, true, 0) : [])];
		let top: number | undefined;
		for (const c of pool) {
			const p = predictAll(relaxed, runs, c);
			const e = evaluateGoals(relaxed, p);
			if (e.feasible && e.objective !== undefined && (top === undefined || better(goals, e.objective, top))) top = e.objective;
		}
		if (top === undefined) return undefined;
		const li = GOAL_INFO[l.quantity];
		const o = GOAL_INFO[goals.objective.quantity];
		const bound = l.max !== undefined ? l.max * 1.1 : l.min! * 0.9;
		const gain = goals.objective.sense === "minimize" ? bv - top : top - bv;
		return gain > 0
			? `Trade-off: allowing ${li.label} ${l.max !== undefined ? "up to" : "down to"} ${fmt(bound)} ${li.unit} (10 % more room) would ${goals.objective.sense === "minimize" ? "lower" : "raise"} the ${o.label} to about ${fmt(top)} ${o.unit} (${fmt(gain)} ${o.unit}), by the calibrated model.`
			: `Trade-off: 10 % more room on ${li.label} would not improve the ${o.label} by the calibrated model; another limit or the ranges bind.`;
	};

	return async (study: Study) => {
		const started = study.variants.filter((v) => v.state !== "failed" || v.runId).length;
		const runs = runsOf({ ...study, variants: [...(opts.priorResults ?? []), ...study.variants] }, vars, setup);
		const best = bestRun(goals, study);
		const o = GOAL_INFO[goals.objective.quantity];
		const bestText = best ? `best so far '${best.variant.label}' (${fmt((best.variant.summary as GoalValues)[goals.objective.quantity] ?? NaN)} ${o.unit}${best.feasible ? "" : ", limits not met"})` : "no verified run yet";
		if (started >= opts.budgetRuns) {
			info.tradeOff = tradeOff(study, runs);
			info.ended = `The run budget (${opts.budgetRuns} runs) is used; ${bestText}.`;
			info.status = info.ended;
			return undefined;
		}
		if (study.variants.length === 0) {
			info.status = `Run 1 of up to ${opts.budgetRuns}: the confirmed setup, as the reference.`;
			return { ...make(setup.base, "The confirmed setup, as the reference the other runs are compared with.", runs), label: `baseline: ${labelAt(vars, setup.base.u)}`, changes: [] };
		}
		const tried = study.variants.filter((v) => v.point).map((v) => pointToU(vars, v.point!, setup.base.u));
		// Only near-duplicates of earlier runs are left out: the optimum often lies between two runs
		// close to a limit, so the threshold must stay well below the spacing refinement reaches.
		const fresh = (c: Screened) => tried.every((t) => dist(t, c.u) > 0.004);
		const scored = (cands: Screened[]) =>
			cands.filter(fresh).map((c) => {
				const p = predictAll(goals, runs, c);
				const e = evaluateGoals(goals, p);
				return { c, p, obj: e.objective, feasible: e.feasible !== false, viol: violation(goals, p) };
			}).filter((x) => x.obj !== undefined);
		const n = study.variants.length + 1;
		const pickBest = (xs: ReturnType<typeof scored>) => {
			const ok = xs.filter((x) => x.feasible);
			if (ok.length) return { x: ok.reduce((a, b) => (better(goals, b.obj!, a.obj!) ? b : a)), feasible: true };
			return xs.length ? { x: xs.reduce((a, b) => (b.viol < a.viol ? b : a)), feasible: false } : undefined;
		};

		if (study.variants.length < nInit) {
			// Spread the first runs: among the better half of the predicted-feasible candidates, the one
			// farthest from every run so far.
			const xs = scored(setup.screened);
			const pool = xs.filter((x) => x.feasible).sort((a, b) => (better(goals, a.obj!, b.obj!) ? -1 : 1));
			const top = (pool.length ? pool : xs).slice(0, Math.max(5, Math.ceil((pool.length || xs.length) / 2)));
			if (!top.length) return (info.ended = "No untried candidate is left in the ranges.", undefined);
			const far = top.reduce((a, b) => (Math.min(...tried.map((t) => dist(t, b.c.u))) > Math.min(...tried.map((t) => dist(t, a.c.u))) ? b : a));
			info.status = `Run ${n} of up to ${opts.budgetRuns}: spreading the first runs (${bestText}).`;
			return make(far.c, `A ${pool.length ? "good candidate by the hand estimate" : "candidate closest to the limits"}, far from the earlier runs: the first ${nInit} runs are spread over the ranges${setup.unseen.length ? `, which matters for ${setup.unseen.join(", ")} (the hand estimate does not see ${setup.unseen.length > 1 ? "them" : "it"})` : ""}.`, runs);
		}

		// Refinement: the screened candidates and points around the best run, by the calibrated model.
		const bestValue = best ? (best.variant.summary as GoalValues)[goals.objective.quantity] : undefined;
		const centre = best?.variant.point ? pointToU(vars, best.variant.point, setup.base.u) : undefined;
		const local = centre && opts.estimate ? around(centre, runs, goals, best?.feasible === true, study.variants.length) : [];
		const pick = pickBest(scored([...setup.screened, ...local]));
		if (!pick) return (info.ended = `No untried candidate is left; ${bestText}.`, (info.status = info.ended), undefined);
		const gain = bestValue !== undefined && best?.feasible ? (goals.objective.sense === "minimize" ? bestValue - pick.x.obj! : pick.x.obj! - bestValue) : Infinity;
		const scale = Math.abs(bestValue ?? 0) - (o.unit === "°C" ? Math.abs(setup.base.ref) : 0);
		const tol = Math.max(1e-6, 0.002 * Math.abs(scale || 1));
		if (gain <= tol) {
			info.tradeOff = tradeOff(study, runs);
			info.ended = `No candidate is predicted to beat the best run by more than ${fmt(tol)} ${o.unit}; ${bestText}.`;
			info.status = info.ended;
			return undefined;
		}
		info.status = `Run ${n} of up to ${opts.budgetRuns}: refining (${bestText}).`;
		const predictedText = `${fmt(pick.x.obj!)} ${o.unit}`;
		const reason = !pick.feasible
			? `No candidate meets every limit in the calibrated model; this one comes closest (predicted ${predictedText}).`
			: gain === Infinity
				? `The calibrated model's best candidate meeting the limits (predicted ${predictedText}).`
				: `The calibrated model predicts ${predictedText}, ${fmt(gain)} ${o.unit} better than the best run, ${local.includes(pick.x.c) ? "close to it" : "among the screened candidates"}.`;
		return make(pick.x.c, reason, runs);
	};
}

/** What the search found: best run with its margins, runner-up, the trade-off seen. */
export function optimizationReport(goals: Goals, study: Study): string[] {
	const o = GOAL_INFO[goals.objective.quantity];
	const done = study.variants.filter((v) => v.verified && v.summary);
	if (!done.length) return ["No verified run yet."];
	const lines: string[] = [];
	const best = bestRun(goals, study)!;
	const val = (v: VariantResult, q: GoalQuantity) => (v.summary as GoalValues)[q];
	const margins = evaluateGoals(goals, best.variant.summary as GoalValues).limits.map((l) => `${GOAL_INFO[l.quantity].label} ${fmt(l.value!)} ${GOAL_INFO[l.quantity].unit} (${l.ok ? `${fmt(l.margin!)} to spare` : `missed by ${fmt(-l.margin!)}`})`);
	lines.push(`${best.feasible ? "Best" : "No run meets every limit; closest"}: '${best.variant.label}', ${o.label} ${fmt(val(best.variant, goals.objective.quantity)!)} ${o.unit}${margins.length ? `; ${margins.join(", ")}` : ""}.`);
	const others = done.filter((v) => v !== best.variant && evaluateGoals(goals, v.summary as GoalValues).feasible && val(v, goals.objective.quantity) !== undefined);
	if (best.feasible && others.length) {
		const second = others.reduce((a, b) => (better(goals, val(b, goals.objective.quantity)!, val(a, goals.objective.quantity)!) ? b : a));
		lines.push(`Runner-up: '${second.label}', ${fmt(val(second, goals.objective.quantity)!)} ${o.unit}.`);
	}
	if (study.optimization?.tradeOff) lines.push(study.optimization.tradeOff);
	return lines;
}
