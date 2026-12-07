/**
 * Material cards for CalculiX, shared by the box-grid and the CAD decks: conductivity (constant or
 * a k(T) table), elasticity and expansion (constant or temperature tables; CalculiX takes the mean
 * CTE from the stress-free temperature, converted here from instantaneous values), plasticity
 * (linear hardening, per temperature when the table gives yield strengths), and Norton creep with
 * Arrhenius temperature dependence (tabulated, CalculiX interpolates linearly between rows).
 */
import type { MechanicalProperties, SimulationSpec, SolidMaterial } from "../../spec/schema.ts";
import { secantCte } from "../../spec/tables.ts";
import { conductivityTensor } from "../../spec/anisotropy.ts";
import { UnsupportedError } from "../templates/blockmesh.ts";

const f = (v: number) => {
	const s = v.toPrecision(10);
	return s.includes("e") || s.includes(".") ? s : `${s}.`;
};

/** Temperatures (°C) at which creep rates are tabulated: every 5 K over the electronics range. */
export const CREEP_TEMPERATURES = Array.from({ length: 62 }, (_, i) => -55 + 5 * i);
const R = 8.314462618;

/** Plastic slope H = E·Et/(E − Et) for linear hardening (Pa); 0 for perfectly plastic. */
const plasticSlope = (E: number, Et: number) => (Et > 0 ? (E * Et) / (E - Et) : 0);

function plasticRows(sy: number, E: number, Et: number, T?: number): string[] {
	const t = T === undefined ? "" : `,${f(T)}`;
	const H = plasticSlope(E, Et);
	return H > 0 ? [`${f(sy)},0.${t}`, `${f(sy + H)},1.${t}`] : [`${f(sy)},0.${t}`];
}

/** *PLASTIC (with mechanics.plasticity and a yield strength): one curve, or one per table temperature. */
export function plasticLines(m: MechanicalProperties | undefined, spec: SimulationSpec): string[] {
	if (!spec.mechanics?.plasticity || !m) return [];
	const table = m.temperatureTable;
	if (table?.some((r) => r.yieldStrengthMPa !== undefined)) {
		if (table.some((r) => r.yieldStrengthMPa === undefined)) throw new UnsupportedError("A temperature table gives a yield strength on some rows only; give it on every row or none.");
		const Et = (m.tangentModulusGPa ?? 0) * 1e9;
		return ["*PLASTIC", ...[...table].sort((a, b) => a.temperatureC - b.temperatureC).flatMap((r) => plasticRows(r.yieldStrengthMPa! * 1e6, r.youngsModulusGPa * 1e9, Et, r.temperatureC))];
	}
	if (!m.yieldStrengthMPa) return [];
	return ["*PLASTIC", ...plasticRows(m.yieldStrengthMPa * 1e6, m.youngsModulusGPa * 1e9, (m.tangentModulusGPa ?? 0) * 1e9)];
}

/** Norton creep ε̇ = A·σⁿ·exp(−Q/RT) as CalculiX rows (A in Pa⁻ⁿ·s⁻¹, n, time exponent 0, T). */
export function creepLines(m: MechanicalProperties | undefined, spec: SimulationSpec): string[] {
	const c = m?.creep;
	if (!c || !hasCreep(spec)) return [];
	const aPa = c.aPerMPaNPerS * 1e-6 ** c.n;
	return ["*CREEP, LAW=NORTON", ...CREEP_TEMPERATURES.map((T) => `${f(aPa * Math.exp((-c.activationEnergyKJPerMol * 1e3) / (R * (T + 273.15))))},${f(c.n)},0.,${f(T)}`)];
}

/**
 * True when a solid part creeps and the spec gives a load history (creep needs time): the steps
 * are then time-dependent (*VISCO). Creep data without a cycle is ignored (validation says so).
 */
export const hasCreep = (spec: SimulationSpec) => !!spec.mechanics?.cycle && Object.values(spec.materials).some((m) => m.kind === "solid" && !!m.mechanical?.creep);

export function materialLines(spec: SimulationSpec, m: SolidMaterial, name: string, opts: { thermal: boolean; mechanical: boolean }): string[] {
	const lines = [`*MATERIAL, NAME=${name}`];
	if (opts.thermal) {
		const c = m.conductivity;
		if (c.kind === "isotropic") lines.push("*CONDUCTIVITY", f(c.wPerMK));
		else if (c.kind === "isotropicTable") lines.push("*CONDUCTIVITY", ...[...c.wPerMK].sort((a, b) => a.temperatureC - b.temperatureC).map((p) => `${f(p.value)},${f(p.temperatureC)}`));
		else {
			// The tensor in the model's axes (CalculiX order κ11, κ22, κ33, κ12, κ13, κ23), so no
			// *ORIENTATION is needed. Parametric parts have no body axis; CAD parts take their
			// temperatures from OpenFOAM and need no conductivity here.
			const K = conductivityTensor(c);
			lines.push("*CONDUCTIVITY, TYPE=ANISO", [K[0][0], K[1][1], K[2][2], K[0][1], K[0][2], K[1][2]].map((x) => f(Math.abs(x) < 1e-12 * K[2][2] ? 0 : x)).join(","));
		}
		lines.push("*SPECIFIC HEAT", f(m.specificHeatJPerKgK));
	}
	lines.push("*DENSITY", f(m.densityKgPerM3));
	if (!opts.mechanical) return lines;
	const mech = m.mechanical;
	if (!mech) throw new UnsupportedError(`'${m.name}' has no mechanical properties.`);
	const T0 = spec.mechanics!.referenceTemperatureC;
	const table = mech.temperatureTable && [...mech.temperatureTable].sort((a, b) => a.temperatureC - b.temperatureC);
	if (table) {
		lines.push("*ELASTIC", ...table.map((r) => `${f(r.youngsModulusGPa * 1e9)},${f(r.poissonRatio ?? mech.poissonRatio)},${f(r.temperatureC)}`));
		const inst = table.map((r) => ({ temperatureC: r.temperatureC, value: r.ctePpmPerK * 1e-6 }));
		lines.push(`*EXPANSION, ZERO=${f(T0)}`, ...table.map((r) => `${f(secantCte(inst, T0, r.temperatureC))},${f(r.temperatureC)}`));
	} else {
		lines.push("*ELASTIC", `${f(mech.youngsModulusGPa * 1e9)},${f(mech.poissonRatio)}`, `*EXPANSION, ZERO=${f(T0)}`, f(mech.ctePpmPerK * 1e-6));
	}
	lines.push(...plasticLines(mech, spec), ...creepLines(mech, spec));
	return lines;
}
