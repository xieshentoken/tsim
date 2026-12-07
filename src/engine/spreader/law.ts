/**
 * Material law of a particle composite for the graded-spreader designer (docs/graded-spreader.md §3):
 * conductivity, thermal expansion and volumetric heat capacity as functions of the filler volume
 * fraction φ, e.g. diamond particles in copper.
 *
 * Conductivity: Hasselman & Johnson (1987), spherical particles of radius a with an interface
 * conductance h_c between particle and matrix:
 *
 *   k/k_m = [k_d(1+2α) + 2k_m + 2φ(k_d(1−α) − k_m)] / [k_d(1+2α) + 2k_m − φ(k_d(1−α) − k_m)],
 *   α = k_m / (a h_c)   (the Kapitza radius over the particle radius).
 *
 * With α = 0 it is Maxwell–Garnett, the Hashin–Shtrikman lower bound. It is a dilute-type model, so
 * at the high loadings of diamond–copper (50–70 vol%) it is an extrapolation: the effective h_c is
 * therefore fitted to RVE runs (rve_study with the same interface conductance) or to measured
 * values, and the fit's error and the φ range it covers are reported with the law.
 *
 * Thermal expansion: Turner's model (bulk-modulus weighted), an estimate between the Kerner and
 * rule-of-mixtures values. Heat capacity per volume: rule of mixtures (exact).
 */
import { hasselmanJohnson, twoPhaseBounds } from "../rve.ts";

export { hasselmanJohnson };

export interface Phase {
	name: string;
	conductivityWPerMK: number;
	/** ppm/K */
	ctePpmK: number;
	/** GPa */
	bulkModulusGPa: number;
	densityKgM3: number;
	specificHeatJPerKgK: number;
}

export interface LawPoint {
	phi: number;
	kWPerMK: number;
	source: string;
	/** Relative standard uncertainty, e.g. the RVE's scatter between directions; default 5 %. */
	relUncertainty?: number;
}

export interface LawInput {
	name: string;
	matrix: Phase;
	filler: Phase;
	particleDiameterUm: number;
	/** Interface conductance, W/(m²·K): the starting value, replaced by the fit when points are given. */
	interfaceConductanceWPerM2K: number;
	points?: LawPoint[];
	/** Range the designer may use (the process's makeable compositions). */
	phiMin?: number;
	phiMax: number;
}

export interface Law {
	schemaVersion: 1;
	name: string;
	model: "hasselman-johnson";
	input: LawInput;
	/** h_c used in the table: fitted when points were given, else the input value. */
	interfaceConductanceWPerM2K: number;
	fitted: boolean;
	fit?: { rmsRel: number; maxRel: number; points: number; phiCovered: [number, number]; extrapolatedAbove?: number };
	table: { phi: number[]; k: number[]; cte: number[]; rhoCp: number[] };
	notes: string[];
}

/** Typical values. Every one is a starting assumption to replace with the user's data. */
export const PHASES: Record<string, Phase> = {
	copper: { name: "copper (sintered matrix, assumed)", conductivityWPerMK: 390, ctePpmK: 17.0, bulkModulusGPa: 140, densityKgM3: 8960, specificHeatJPerKgK: 385 },
	diamond: { name: "synthetic diamond particles (assumed)", conductivityWPerMK: 1500, ctePpmK: 1.0, bulkModulusGPa: 442, densityKgM3: 3520, specificHeatJPerKgK: 509 },
};


/** Turner: α = Σ φ_i K_i α_i / Σ φ_i K_i. */
export function turnerCte(m: Phase, f: Phase, phi: number): number {
	const wf = phi * f.bulkModulusGPa, wm = (1 - phi) * m.bulkModulusGPa;
	return (wf * f.ctePpmK + wm * m.ctePpmK) / (wf + wm);
}

export const rhoCp = (m: Phase, f: Phase, phi: number) => phi * f.densityKgM3 * f.specificHeatJPerKgK + (1 - phi) * m.densityKgM3 * m.specificHeatJPerKgK;

/** Filler mass fraction of a powder blend with filler volume fraction φ (for weighing the layers). */
export const massFraction = (m: Phase, f: Phase, phi: number) => (phi * f.densityKgM3) / (phi * f.densityKgM3 + (1 - phi) * m.densityKgM3);

function misfit(input: LawInput, hc: number) {
	const r = input.particleDiameterUm * 0.5e-6;
	const rel = (input.points ?? []).map((p) => (hasselmanJohnson(input.matrix.conductivityWPerMK, input.filler.conductivityWPerMK, p.phi, r, hc) - p.kWPerMK) / p.kWPerMK);
	const w = (input.points ?? []).map((p) => 1 / (p.relUncertainty ?? 0.05) ** 2);
	const sw = w.reduce((a, b) => a + b, 0);
	return { wrms: Math.sqrt(rel.reduce((s, e, i) => s + w[i] * e * e, 0) / sw), rms: Math.sqrt(rel.reduce((s, e) => s + e * e, 0) / Math.max(1, rel.length)), max: Math.max(0, ...rel.map(Math.abs)) };
}

/** h_c that best matches the points (weighted least squares on the relative error, golden section in log h). */
export function fitInterfaceConductance(input: LawInput): number {
	let lo = Math.log(1e5), hi = Math.log(1e11);
	const g = (Math.sqrt(5) - 1) / 2;
	let a = hi - g * (hi - lo), b = lo + g * (hi - lo);
	let fa = misfit(input, Math.exp(a)).wrms, fb = misfit(input, Math.exp(b)).wrms;
	for (let i = 0; i < 120; i++) {
		if (fa < fb) { hi = b; b = a; fb = fa; a = hi - g * (hi - lo); fa = misfit(input, Math.exp(a)).wrms; }
		else { lo = a; a = b; fa = fb; b = lo + g * (hi - lo); fb = misfit(input, Math.exp(b)).wrms; }
	}
	return Math.exp((lo + hi) / 2);
}

export function validateLawInput(input: LawInput): string[] {
	const out: string[] = [];
	const pos = (v: number, what: string) => { if (!(Number.isFinite(v) && v > 0)) out.push(`${what} must be a positive number.`); };
	for (const [p, label] of [[input.matrix, "matrix"], [input.filler, "filler"]] as const) {
		pos(p.conductivityWPerMK, `${label} conductivity`); pos(p.bulkModulusGPa, `${label} bulk modulus`);
		pos(p.densityKgM3, `${label} density`); pos(p.specificHeatJPerKgK, `${label} specific heat`);
		if (!Number.isFinite(p.ctePpmK)) out.push(`${label} CTE must be a number.`);
	}
	pos(input.particleDiameterUm, "particle diameter"); pos(input.interfaceConductanceWPerM2K, "interface conductance");
	const lo = input.phiMin ?? 0;
	if (!(lo >= 0 && input.phiMax > lo && input.phiMax <= 0.95)) out.push("Need 0 ≤ phiMin < phiMax ≤ 0.95.");
	for (const p of input.points ?? []) {
		if (!(p.phi >= 0 && p.phi < 1) || !(p.kWPerMK > 0)) out.push(`Point φ=${p.phi}, k=${p.kWPerMK}: need 0 ≤ φ < 1 and k > 0.`);
	}
	return out;
}

export function buildLaw(input: LawInput, samples = 141): Law {
	const problems = validateLawInput(input);
	if (problems.length) throw new Error(problems.join(" "));
	const pts = input.points ?? [];
	const fitted = pts.length > 0;
	const hc = fitted ? fitInterfaceConductance(input) : input.interfaceConductanceWPerM2K;
	const r = input.particleDiameterUm * 0.5e-6;
	const km = input.matrix.conductivityWPerMK, kd = input.filler.conductivityWPerMK;
	const lo = input.phiMin ?? 0;
	// The table always starts at φ = 0 (the matrix itself: a copper base plate); the designer's range is phiMin..phiMax.
	const phi = Array.from({ length: samples }, (_, i) => (input.phiMax * i) / (samples - 1));
	const k = phi.map((p) => hasselmanJohnson(km, kd, p, r, hc));
	const notes: string[] = [];
	const alpha = km / (r * hc);
	notes.push(`Hasselman–Johnson, particle ${input.particleDiameterUm} µm, interface conductance ${hc.toExponential(2)} W/(m²·K)${fitted ? ` (fitted to ${pts.length} point${pts.length > 1 ? "s" : ""})` : " (input value, not fitted)"}; Kapitza radius / particle radius α = ${alpha.toFixed(3)}.`);
	if (alpha >= 1 - 1e-9) notes.push("α ≥ 1: the particles conduct no better than the matrix once the interface is included, so adding filler cannot raise k. Check the particle size and the interface conductance (a carbide-forming interlayer such as Cr, Ti, B or Zr raises it).");
	const kmax = k.at(-1)!;
	const b = twoPhaseBounds(km, kd, input.phiMax);
	if (kmax < b.hsLower) notes.push(`At φ = ${input.phiMax} the law gives ${kmax.toFixed(0)} W/(m·K), below the Hashin–Shtrikman lower bound for perfect interfaces (${b.hsLower.toFixed(0)}): the interface resistance is what holds it down.`);
	let fit: Law["fit"];
	if (fitted) {
		const m = misfit(input, hc);
		const covered: [number, number] = [Math.min(...pts.map((p) => p.phi)), Math.max(...pts.map((p) => p.phi))];
		fit = { rmsRel: m.rms, maxRel: m.max, points: pts.length, phiCovered: covered, ...(input.phiMax > covered[1] + 1e-9 ? { extrapolatedAbove: covered[1] } : {}) };
		if (fit.extrapolatedAbove !== undefined) notes.push(`The points cover φ ${covered[0]}–${covered[1]}; above ${covered[1]} the law is extrapolated (Hasselman–Johnson tends to underestimate k at high loading, where particles touch). Add a measured point near φ = ${input.phiMax} to close this.`);
		if (m.max > 0.1) notes.push(`The fit misses a point by ${(100 * m.max).toFixed(0)} %: the one-parameter law may not describe this material; check the points.`);
	} else {
		notes.push("No RVE or measured points: the law rests on the input interface conductance alone. Run rve_study at two or three loadings with the same interface conductance, or add measured values, and rebuild the law.");
	}
	return {
		schemaVersion: 1, name: input.name, model: "hasselman-johnson", input, interfaceConductanceWPerM2K: hc, fitted, ...(fit ? { fit } : {}),
		table: { phi, k, cte: phi.map((p) => turnerCte(input.matrix, input.filler, p)), rhoCp: phi.map((p) => rhoCp(input.matrix, input.filler, p)) },
		notes: [...notes, `CTE: Turner's estimate (bulk moduli ${input.matrix.bulkModulusGPa}/${input.filler.bulkModulusGPa} GPa); measured CTE of the composite replaces it when available.`, ...(lo > 0 ? [`Designable compositions: φ ${lo}–${input.phiMax}; φ = 0 is the matrix (base plate).`] : [])],
	};
}

export const lawAt = (law: Law, phi: number, what: "k" | "cte" | "rhoCp" = "k") => {
	const t = law.table;
	if (phi <= t.phi[0]) return t[what][0];
	for (let i = 1; i < t.phi.length; i++) {
		if (phi <= t.phi[i]) {
			const w = (phi - t.phi[i - 1]) / (t.phi[i] - t.phi[i - 1]);
			return t[what][i - 1] * (1 - w) + t[what][i] * w;
		}
	}
	return t[what].at(-1)!;
};

export function lawText(law: Law): string[] {
	const pts = [0, 0.3, 0.5, law.input.phiMax].filter((p, i, a) => p <= law.input.phiMax && a.indexOf(p) === i);
	return [
		`Law '${law.name}': ${law.input.filler.name} in ${law.input.matrix.name}.`,
		`k: ${pts.map((p) => `φ ${p}: ${lawAt(law, p).toFixed(0)}`).join(", ")} W/(m·K); CTE ${pts.map((p) => `${lawAt(law, p, "cte").toFixed(1)}`).join("/")} ppm/K.`,
		...(law.fit ? [`Fit: ${law.fit.points} points, RMS error ${(100 * law.fit.rmsRel).toFixed(1)} %, largest ${(100 * law.fit.maxRel).toFixed(1)} %.`] : []),
		...law.notes,
	];
}
