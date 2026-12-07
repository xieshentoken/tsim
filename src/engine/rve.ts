/**
 * Effective conductivity of a microstructure from an RVE: a cube of matrix with filler particles
 * (generated, worker.py rve), solved once per load direction with a temperature difference across
 * that pair of faces and the other faces insulated. The heat through the hot face gives
 *
 *   k_eff = Q · L / (ΔT · L²)
 *
 * which is the apparent conductivity under insulated lateral faces (a lower estimate of the
 * diagonal of the effective tensor; for statistically isotropic particles the off-diagonal terms
 * vanish). Each value is judged against the two-phase bounds that hold for any arrangement:
 * Wiener (series ≤ k ≤ parallel) and, for statistically isotropic composites, Hashin–Shtrikman,
 * whose lower bound is the Maxwell–Garnett estimate when the filler conducts better than the
 * matrix.
 */
import type { SimulationSpec, SolidMaterial } from "../spec/schema.ts";

export type Axis = "x" | "y" | "z";
const SIDES: Record<Axis, [string, string]> = { x: ["xMin", "xMax"], y: ["yMin", "yMax"], z: ["zMin", "zMax"] };

export interface RveBounds {
	series: number;
	parallel: number;
	hsLower: number;
	hsUpper: number;
	maxwell: number;
}

/** Wiener and Hashin–Shtrikman bounds for a two-phase isotropic composite; φ is the filler fraction. */
export function twoPhaseBounds(km: number, kf: number, phi: number): RveBounds {
	const series = 1 / ((1 - phi) / km + phi / kf);
	const parallel = (1 - phi) * km + phi * kf;
	const [k1, k2, f1, f2] = km <= kf ? [km, kf, 1 - phi, phi] : [kf, km, phi, 1 - phi];
	// HS: k_low = k1 + f2 / (1/(k2−k1) + f1/(3k1)), k_up = k2 + f1 / (1/(k1−k2) + f2/(3k2)).
	const hsLower = k2 === k1 ? k1 : k1 + f2 / (1 / (k2 - k1) + f1 / (3 * k1));
	const hsUpper = k2 === k1 ? k2 : k2 + f1 / (1 / (k1 - k2) + f2 / (3 * k2));
	const maxwell = km * (kf + 2 * km + 2 * phi * (kf - km)) / (kf + 2 * km - phi * (kf - km));
	return { series, parallel, hsLower, hsUpper, maxwell };
}

/**
 * Hasselman & Johnson (1987): spheres of radius a with an interface conductance h_c in a matrix,
 * k/k_m = [k_d(1+2α) + 2k_m + 2φ(k_d(1−α) − k_m)] / [k_d(1+2α) + 2k_m − φ(k_d(1−α) − k_m)],
 * α = k_m/(a h_c). α = 0 (perfect contact) is Maxwell–Garnett; h_c = 0 makes the spheres insulating.
 */
export function hasselmanJohnson(km: number, kd: number, phi: number, radiusM: number, hc: number): number {
	const alpha = hc > 0 ? (km / hc) / radiusM : Infinity;
	if (!Number.isFinite(alpha)) return (km * (2 - 2 * phi)) / (2 + phi);
	const D = kd * (1 - alpha) - km;
	const a = kd * (1 + 2 * alpha) + 2 * km;
	return (km * (a + 2 * phi * D)) / (a - phi * D);
}

/**
 * The setup for one load direction: the RVE's two faces at T and T + ΔT (matrix and, where it
 * reaches them, filler), the rest insulated. `fillerOnFaces` comes from the generator.
 */
export function rveDirectionSpec(base: SimulationSpec, axis: Axis, deltaTK: number, fillerOnFaces: Record<string, boolean> = {}): SimulationSpec {
	const [cold, hot] = SIDES[axis];
	const T0 = base.physics.initialTemperatureC;
	const face = (id: string, body: string, side: string, temperatureC: number) => ({ id, where: { kind: "bodyFace", body, side }, condition: { kind: "fixedTemperature", temperatureC } });
	return {
		...structuredClone(base),
		title: `${base.title} - ${axis}`,
		boundaries: [
			face("hot", "matrix", hot, T0 + deltaTK),
			face("cold", "matrix", cold, T0),
			...(fillerOnFaces[hot] ? [face("hotFiller", "filler", hot, T0 + deltaTK)] : []),
			...(fillerOnFaces[cold] ? [face("coldFiller", "filler", cold, T0)] : []),
		],
	} as SimulationSpec;
}

/** Heat into the RVE through its hot face: the matrix's and the filler's part. */
export function rveHeat(flows: { matrix: Record<string, number>; filler: Record<string, number> }): number {
	return (flows.matrix.hot ?? 0) + (flows.filler.hotFiller ?? 0);
}

/** Sensor points on two planes across the load direction at L/4 and 3L/4: an n × n grid on each. */
export function rvePlanes(axis: Axis, sizeMm: number, n = 12): Array<{ name: string; pointMm: [number, number, number] }> {
	const k = { x: 0, y: 1, z: 2 }[axis];
	const others = [0, 1, 2].filter((i) => i !== k);
	const out: Array<{ name: string; pointMm: [number, number, number] }> = [];
	for (const [label, at] of [["low", 0.25], ["high", 0.75]] as const) {
		for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
			const p = [0, 0, 0] as [number, number, number];
			p[k] = at * sizeMm;
			p[others[0]] = ((i + 0.5) / n) * sizeMm;
			p[others[1]] = ((j + 0.5) / n) * sizeMm;
			out.push({ name: `${label}_${i}_${j}`, pointMm: p });
		}
	}
	return out;
}

/**
 * k from the interior: the heat through the RVE over the mean temperature difference between the
 * planes at L/4 and 3L/4 (k = Q·(L/2) / (ΔT·L²)), the homogenised ⟨q⟩/⟨∇T⟩ away from the faces,
 * where a particle-free skin would otherwise add a series resistance.
 */
export function rveInteriorConductivity(heatW: number, sizeMm: number, readings: Array<{ name: string; valueC?: number }>): { kWPerMK: number; deltaTK: number; sampled: number } {
	const mean = (prefix: string) => {
		const v = readings.filter((r) => r.name.startsWith(prefix) && r.valueC !== undefined).map((r) => r.valueC!);
		return { T: v.reduce((a, b) => a + b, 0) / v.length, n: v.length };
	};
	const lo = mean("low_");
	const hi = mean("high_");
	const deltaTK = Math.abs(hi.T - lo.T);
	const L = sizeMm * 1e-3;
	return { kWPerMK: (Math.abs(heatW) * (L / 2)) / (deltaTK * L * L), deltaTK, sampled: lo.n + hi.n };
}

/** k_eff from the heat entering through the hot face. */
export const rveConductivity = (heatW: number, sizeMm: number, deltaTK: number) => (Math.abs(heatW) * (sizeMm * 1e-3)) / (deltaTK * (sizeMm * 1e-3) ** 2);

export interface RveDirectionResult {
	axis: Axis;
	runId: string;
	heatW: number;
	kWPerMK: number;
}

export interface RveInfo {
	file: string;
	sizeMm: number;
	diameterMm: number;
	volumeFraction: number;
	particles: number;
	deltaTK: number;
	directions: Axis[];
	matrix: string;
	filler: string;
	kMatrix: number;
	kFiller: number;
	/** Particle–matrix interface conductance, W/(m²·K); absent: perfect contact. */
	interfaceConductanceWPerM2K?: number;
	results: RveDirectionResult[];
	ended?: string;
}

/** The RVE's result in words: each direction against the bounds, and the mean. */
export function rveText(info: RveInfo, km: number, kf: number): string[] {
	const b = twoPhaseBounds(km, kf, info.volumeFraction);
	const g = (x: number) => Number(x.toPrecision(4));
	const lines = [
		`RVE ${info.sizeMm} mm cube, ${info.particles} particles of ${info.diameterMm} mm (${g(100 * info.volumeFraction)} vol%), ${info.matrix} k = ${km} with ${info.filler} k = ${kf} W/(m·K).`,
		`Bounds: Wiener ${g(b.series)}–${g(b.parallel)}, Hashin–Shtrikman ${g(b.hsLower)}–${g(b.hsUpper)} W/(m·K); Maxwell–Garnett ${g(b.maxwell)}.`,
	];
	const hc = info.interfaceConductanceWPerM2K;
	if (hc) {
		// The bounds assume perfect contact; an interface resistance may take k below them, legitimately.
		const hj = hasselmanJohnson(km, kf, info.volumeFraction, info.diameterMm * 0.5e-3, hc);
		lines.push(`Interface conductance ${hc.toExponential(2)} W/(m²·K) between particles and matrix: the bounds above assume perfect contact and do not apply; Hasselman–Johnson with this interface gives ${g(hj)} W/(m·K).`);
		lines.push(...info.results.map((r) => `${r.axis}: k = ${g(r.kWPerMK)} W/(m·K) (${g(r.heatW)} W through the hot face), ${g((100 * (r.kWPerMK - hj)) / hj)} % from Hasselman–Johnson${r.kWPerMK <= b.hsUpper ? "" : "; ABOVE the Hashin–Shtrikman upper bound, which no interface can explain: check the run"}.`));
	} else {
		lines.push(...info.results.map((r) => `${r.axis}: k = ${g(r.kWPerMK)} W/(m·K) (${g(r.heatW)} W through the hot face) ${r.kWPerMK >= b.hsLower * (1 - 1e-3) && r.kWPerMK <= b.hsUpper ? "within" : "OUTSIDE"} the Hashin–Shtrikman bounds.`));
	}
	if (info.results.length) {
		const mean = info.results.reduce((s, r) => s + r.kWPerMK, 0) / info.results.length;
		const spread = Math.max(...info.results.map((r) => r.kWPerMK)) - Math.min(...info.results.map((r) => r.kWPerMK));
		lines.push(`Mean ${g(mean)} W/(m·K)${info.results.length > 1 ? `, directions differ by ${g((100 * spread) / mean)} %${spread / mean > 0.05 ? " (more than 5 %: a larger RVE or more particles averages better)" : ""}` : ""}.`);
	}
	return lines;
}

/**
 * The material an RVE result is saved as: isotropic at the directions' mean. Randomly placed
 * spheres make a statistically isotropic material, so differences between the directions are the
 * RVE's sampling scatter (reported with the result), not anisotropy.
 */
export function rveMaterial(info: RveInfo, matrix: SolidMaterial, filler: SolidMaterial, name: string, runId: string): SolidMaterial {
	const phi = info.volumeFraction;
	const mean = info.results.reduce((s, r) => s + r.kWPerMK, 0) / info.results.length;
	const rho = (1 - phi) * matrix.densityKgPerM3 + phi * filler.densityKgPerM3;
	return {
		kind: "solid",
		name,
		densityKgPerM3: Number(rho.toPrecision(5)),
		// Heat capacity per volume mixes linearly; divided by the mixed density.
		specificHeatJPerKgK: Number((((1 - phi) * matrix.densityKgPerM3 * matrix.specificHeatJPerKgK + phi * filler.densityKgPerM3 * filler.specificHeatJPerKgK) / rho).toPrecision(5)),
		conductivity: { kind: "isotropic", wPerMK: Number(mean.toPrecision(4)) },
		source: { kind: "rveResult", runId },
	};
}

/** The directions' scatter, relative to the mean. */
export const rveScatter = (info: RveInfo) => {
	const ks = info.results.map((r) => r.kWPerMK);
	const mean = ks.reduce((a, b) => a + b, 0) / ks.length;
	return (Math.max(...ks) - Math.min(...ks)) / mean;
};

export { SIDES as RVE_SIDES };
