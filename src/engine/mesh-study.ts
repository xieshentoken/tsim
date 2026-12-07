/**
 * Mesh-independence study: the same setup on three meshes, and for each target quantity the
 * discretisation error by Richardson extrapolation and Roache's grid convergence index, following
 * Celik et al. (2008), "Procedure for estimation and reporting of uncertainty due to
 * discretization in CFD applications", J. Fluids Eng. 130, 078001.
 *
 *   h_i = (V / N_i)^(1/3), r21 = h2/h1, r32 = h3/h2 (1 = finest)
 *   ε21 = f2 − f1, ε32 = f3 − f2, s = sign(ε32/ε21)
 *   p = |ln|ε32/ε21| + ln((r21^p − s)/(r32^p − s))| / ln r21   (fixed point)
 *   f_ext = (r21^p f1 − f2)/(r21^p − 1)
 *   mesh error of level i = Fs · |f_i − f_ext|, Fs = 1.25
 *
 * For the finest level this is Celik's GCI_fine (times |f1|). When the change between meshes
 * reverses sign (oscillatory convergence) or the observed order is implausible (below 0.5 or
 * above 4), the formal order 2 is used with Fs = 3, and the result says so. Quantities that do not
 * change between meshes beyond round-off are reported as such, with no extrapolation.
 *
 * Levels are refinement factors of the user's mesh (spec.mesh.refinement): 1/r, 1, r by default,
 * so the user's own mesh is the middle one and its error is the one the report states.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SimulationSpec } from "../spec/schema.ts";
import type { Study, StudySummary } from "./study.ts";

export const FS = 1.25;
export const FS_UNRELIABLE = 3;
export const DEFAULT_RATIO = 1.5;
/** Celik et al.: refinement ratios below 1.3 make the differences hard to tell from round-off. */
export const MIN_RATIO = 1.3;

export interface MeshLevel {
	refinement: number;
	cells: number;
	value: number;
}

export interface QuantityError {
	quantity: string;
	label: string;
	unit: string;
	/** Finest first. */
	levels: MeshLevel[];
	/** Observed order of accuracy, undefined when not computed (unchanged or unreliable). */
	order?: number;
	extrapolated?: number;
	/** Mesh error of each level (same order as levels), in the quantity's unit. */
	errors: number[];
	/** Relative to the reference (temperature rise or the value itself), %. */
	errorsPercent: number[];
	safetyFactor: number;
	convergence: "monotonic" | "oscillatory" | "unchanged" | "unreliable order";
	note: string;
}

/** What the table shows for each summary quantity: label, unit, and whether it is a temperature. */
export const QUANTITIES: Record<keyof StudySummary, [label: string, unit: string, temperature: boolean]> = {
	maxSurfaceC: ["Heated surface, maximum", "°C", true],
	avgSurfaceC: ["Heated surface, average", "°C", true],
	spreadK: ["Heated surface spread", "K", false],
	coolantRiseK: ["Coolant temperature rise", "K", false],
	pressureDropPa: ["Pressure drop", "Pa", false],
	maxTemperatureC: ["Hottest point", "°C", true],
	rJaKW: ["Junction to ambient", "K/W", false],
	rJcKW: ["Junction to case", "K/W", false],
	rTimKmm2W: ["TIM resistance", "K·mm²/W", false],
	hEffWm2K: ["Effective h", "W/(m²·K)", false],
	bltMeanUm: ["Bond line, mean", "µm", false],
	warpageUm: ["Warpage", "µm", false],
	maxVonMisesMPa: ["von Mises, 99th percentile", "MPa", false],
	residualWarpageUm: ["Residual warpage", "µm", false],
	plasticStrainPct: ["Plastic strain", "%", false],
	plasticPerCyclePct: ["Plastic strain per cycle", "%", false],
};

/** Refinement factors for the three levels, coarsest first, that keep the finest within the budget. */
export function meshStudyLevels(baseCells: number, maxCells: number, ratio = DEFAULT_RATIO, dims: 2 | 3 = 3): { levels: number[]; ratio: number; note: string } {
	const fits = (r: number) => baseCells * r ** dims <= maxCells;
	if (fits(ratio)) return { levels: [1 / ratio, 1, ratio], ratio, note: `The setup's mesh is the middle level; one coarser and one finer by ${ratio} in each direction.` };
	const r = (maxCells / baseCells) ** (1 / dims);
	if (r >= MIN_RATIO) return { levels: [1 / r, 1, r], ratio: r, note: `The finer level is limited by maxCells (${maxCells}): a ratio of ${r.toFixed(2)} instead of ${ratio}.` };
	return { levels: [1 / ratio ** 2, 1 / ratio, 1], ratio, note: `A finer mesh would exceed maxCells (${maxCells}), so the setup's mesh is the finest level and two coarser ones are added.` };
}

/** The error of one quantity from its values on three meshes (any order; sorted finest first). */
export function quantityError(quantity: string, label: string, unit: string, levels: MeshLevel[], reference = 0, dims: 2 | 3 = 3): QuantityError {
	const [l1, l2, l3] = [...levels].sort((a, b) => b.cells - a.cells);
	const [f1, f2, f3] = [l1.value, l2.value, l3.value];
	const h = (l: MeshLevel) => (1 / l.cells) ** (1 / dims);
	const r21 = h(l2) / h(l1);
	const r32 = h(l3) / h(l2);
	const e21 = f2 - f1;
	const e32 = f3 - f2;
	const scale = Math.max(Math.abs(f1), Math.abs(f2), Math.abs(f3), 1e-300);
	const base = { quantity, label, unit, levels: [l1, l2, l3] };
	const relative = (errors: number[]) => errors.map((e, i) => (100 * e) / Math.max(Math.abs([f1, f2, f3][i] - reference), 1e-300));
	// The engine reports metrics to 4–5 significant figures: differences below half a unit in the
	// 4th figure are not resolved, and an order computed from them is noise.
	const res = 0.5 * 10 ** (Math.floor(Math.log10(scale)) - 3);
	if (Math.abs(e21) <= res && Math.abs(e32) <= res) {
		return { ...base, errors: [0, 0, 0], errorsPercent: [0, 0, 0], safetyFactor: FS, convergence: "unchanged", note: "The same on all three meshes to the 4 significant figures the results carry: the mesh does not limit this quantity." };
	}
	if (Math.abs(e21) <= res) {
		// The two finer meshes agree to the reported digits: bound their error by that resolution.
		const bound = (FS_UNRELIABLE * 2 * res) / (r21 ** 2 - 1);
		const errors = [bound, bound, FS_UNRELIABLE * Math.abs(e32) + bound];
		return { ...base, extrapolated: f1, errors, errorsPercent: relative(errors), safetyFactor: FS_UNRELIABLE, convergence: "unreliable order", note: "The two finer meshes agree to the 4 significant figures the results carry; the error is bounded by that resolution (formal second order, safety factor 3)." };
	}
	const s = Math.sign(e32 / e21) || 1;
	let p = Math.abs(Math.log(Math.abs(e32 / e21))) / Math.log(r21);
	let ok = Number.isFinite(p) && Math.abs(e21) > 1e-12 * scale;
	for (let k = 0; ok && k < 100; k++) {
		const q = Math.log((r21 ** p - s) / (r32 ** p - s));
		const next = Math.abs(Math.log(Math.abs(e32 / e21)) + q) / Math.log(r21);
		if (!Number.isFinite(next)) {
			ok = false;
			break;
		}
		if (Math.abs(next - p) < 1e-10) {
			p = next;
			break;
		}
		p = next;
	}
	if (s > 0 && ok && p >= 0.5 && p <= 4) {
		const fext = (r21 ** p * f1 - f2) / (r21 ** p - 1);
		const errors = [f1, f2, f3].map((f) => FS * Math.abs(f - fext));
		return { ...base, order: p, extrapolated: fext, errors, errorsPercent: relative(errors), safetyFactor: FS, convergence: "monotonic", note: `Converges monotonically with observed order ${p.toFixed(2)}.` };
	}
	// Formal order 2, safety factor 3 (Roache), from the two finest meshes.
	const fext = (r21 ** 2 * f1 - f2) / (r21 ** 2 - 1);
	const errors = [f1, f2, f3].map((f) => FS_UNRELIABLE * Math.abs(f - fext));
	const why = s < 0 ? "oscillatory" : "unreliable order";
	return {
		...base,
		extrapolated: fext,
		errors,
		errorsPercent: relative(errors),
		safetyFactor: FS_UNRELIABLE,
		convergence: why,
		note: s < 0 ? "The change between meshes reverses sign (oscillatory convergence): the error is bounded with the formal second order and a safety factor of 3." : `The observed order (${Number.isFinite(p) ? p.toFixed(2) : "undefined"}) is outside 0.5–4: the error uses the formal second order and a safety factor of 3.`,
	};
}

export interface MeshStudyResult {
	ratio: number;
	/** Cells on each level, finest first. */
	cells: number[];
	quantities: QuantityError[];
	/** Index of the setup's own mesh (refinement 1) among the levels, finest first. */
	baseLevel: number;
}

/** Errors for every summary quantity the three runs share. */
export function analyzeMeshStudy(runs: Array<{ refinement: number; cells: number; summary: StudySummary }>, reference = 0, dims: 2 | 3 = 3): MeshStudyResult {
	if (runs.length !== 3) throw new Error(`A mesh study needs three finished runs; it has ${runs.length}.`);
	const sorted = [...runs].sort((a, b) => b.cells - a.cells);
	if (new Set(sorted.map((r) => r.cells)).size < 3) throw new Error("Two of the meshes have the same number of cells; the refinement did not change the mesh.");
	const keys = (Object.keys(QUANTITIES) as Array<keyof StudySummary>).filter((k) => sorted.every((r) => Number.isFinite(r.summary[k])));
	const quantities = keys.map((k) => {
		const [label, unit, temperature] = QUANTITIES[k];
		return quantityError(k, label, unit, sorted.map((r) => ({ refinement: r.refinement, cells: r.cells, value: r.summary[k]! })), temperature ? reference : 0, dims);
	});
	const ratio = (sorted[0].cells / sorted[1].cells) ** (1 / dims);
	return { ratio, cells: sorted.map((r) => r.cells), quantities, baseLevel: sorted.findIndex((r) => Math.abs(r.refinement - 1) < 1e-9) };
}

/** One line per quantity for the agent and the check. */
export function meshStudyText(r: MeshStudyResult): string[] {
	const i = r.baseLevel >= 0 ? r.baseLevel : 0;
	const g = (x: number) => Number(x.toPrecision(5));
	return r.quantities.map((q) => q.convergence === "unchanged"
		? `${q.label}: ${g(q.levels[i].value)} ${q.unit} on every mesh.`
		: `${q.label}: ${g(q.levels[i].value)} ± ${g(q.errors[i])} ${q.unit} (${g(q.errorsPercent[i])} %) on the setup's mesh; ${q.levels.map((l) => `${g(l.value)}`).join(" / ")} ${q.unit} on ${r.cells.join(" / ")} cells; extrapolated ${g(q.extrapolated!)} ${q.unit}. ${q.note}`);
}

// ---------------------------------------------------------------- finding a run's mesh study

/** A spec's identity for mesh studies: everything but its title and the study's refinement. */
/** Cells grow with the cube of the refinement, or its square for a 2D case (one cell deep). */
export const meshDims = (spec: SimulationSpec): 2 | 3 => (spec.geometry.kind === "plateInChannel" ? 2 : 3);

export function meshStudyKey(spec: SimulationSpec): string {
	const s = structuredClone(spec) as SimulationSpec & { title?: string };
	delete (s as { title?: string }).title;
	delete (s.mesh as { refinement?: number }).refinement;
	return createHash("sha256").update(stableJson(s)).digest("hex");
}

const stableJson = (v: unknown): string =>
	Array.isArray(v) ? `[${v.map(stableJson).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);

/** The temperature rises are measured from: the coldest inlet, fixed, ambient or opening temperature. */
export function referenceTemperatureC(spec: SimulationSpec): number {
	const t = spec.boundaries.flatMap((b) => {
		const c = b.condition as { kind: string; temperatureC?: number; ambientTemperatureC?: number };
		return c.kind === "inlet" || c.kind === "fixedTemperature" ? [c.temperatureC!] : c.kind === "convective" || c.kind === "opening" ? [c.ambientTemperatureC!] : [];
	});
	return t.length ? Math.min(...t) : spec.physics.initialTemperatureC;
}

/** The latest finished mesh study of this setup in the project, analysed; undefined if none. */
export function meshStudyFor(projectDir: string, spec: SimulationSpec): { study: Study; result: MeshStudyResult } | undefined {
	const dir = join(projectDir, ".thermal", "studies");
	if (!existsSync(dir)) return undefined;
	const key = meshStudyKey(spec);
	const studies = readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Study)
		.filter((s) => s.meshStudy?.baseSpecHash === key && s.state === "finished")
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	for (const study of studies) {
		const runs = study.variants.filter((v) => v.verified && v.cells && v.summary);
		if (runs.length !== 3) continue;
		try {
			const result = analyzeMeshStudy(runs.map((v) => ({ refinement: Number(v.changes.find((c) => c.path === "/mesh/refinement")?.value ?? 1), cells: v.cells!, summary: v.summary! })), study.meshStudy!.referenceC, study.meshStudy!.dims ?? 3);
			return { study, result };
		} catch {
			continue;
		}
	}
	return undefined;
}
