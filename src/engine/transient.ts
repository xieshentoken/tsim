/**
 * Transient runs (chtMultiRegionFoam): power over time, the energy check over the run, and the
 * temperature histories that metrics and reports use.
 *
 * Energy over the run: what entered minus what left, integrated in time, must equal what the parts
 * and the coolant stored,
 *
 *   ∫(P_sources + Σ boundary heat flows) dt  −  ∫ net enthalpy outflow dt  =  Σ ρ·cp·V·(T̄_end − T̄_0)
 *
 * with the boundary heat flows from wallHeatFlux at every time step (trapezoidal rule, the first
 * sample held back to t = 0), the volume V of each region from its ∫T dV over its average T, and
 * T̄_0 the initial temperature. ρ·cp are the materials' constants (temperature-dependent fluids:
 * at the initial temperature, so the check is approximate for them, and says so).
 */
import type { FluidMaterial, SimulationSpec, SolidMaterial } from "../spec/schema.ts";
import { readDat, series, type DatTable } from "./results.ts";
import { fluidMaterialProperties } from "../spec/fluid-properties.ts";

type Profile = NonNullable<SimulationSpec["heatSources"][number]["profile"]>;

/** The factor of a power profile at time t: piecewise linear, constant beyond the first and last points. */
export function profileFactor(profile: Profile | undefined, t: number): number {
	if (!profile?.length) return 1;
	const p = [...profile].sort((a, b) => a.timeS - b.timeS);
	if (t <= p[0].timeS) return p[0].factor;
	for (let i = 1; i < p.length; i++) {
		if (t <= p[i].timeS) {
			const f = (t - p[i - 1].timeS) / (p[i].timeS - p[i - 1].timeS || 1);
			return p[i - 1].factor + f * (p[i].factor - p[i - 1].factor);
		}
	}
	return p.at(-1)!.factor;
}

/** ∫₀ᵀ factor dt of a profile, exactly (piecewise linear). */
export function profileIntegral(profile: Profile | undefined, T: number): number {
	if (!profile?.length) return T;
	const knots = [0, ...[...profile].map((x) => x.timeS).filter((x) => x > 0 && x < T), T].sort((a, b) => a - b);
	let s = 0;
	for (let i = 1; i < knots.length; i++) s += ((profileFactor(profile, knots[i - 1]) + profileFactor(profile, knots[i])) / 2) * (knots[i] - knots[i - 1]);
	return s;
}

/** ∫ y dt over [0, T] of a sampled series, the first sample held back to t = 0. */
export function integrateSeries(s: Array<[number, number]>, T?: number): number {
	if (!s.length) return 0;
	let total = s[0][1] * s[0][0];
	for (let i = 1; i < s.length; i++) total += ((s[i][1] + s[i - 1][1]) / 2) * (s[i][0] - s[i - 1][0]);
	if (T !== undefined && T > s.at(-1)![0]) total += s.at(-1)![1] * (T - s.at(-1)![0]);
	return total;
}

/** wallHeatFlux rows (time, patch, min, max, integral) as one series per patch, W. */
export function heatFlowSeries(t: DatTable | undefined): Map<string, Array<[number, number]>> {
	const out = new Map<string, Array<[number, number]>>();
	for (const r of t?.rows ?? []) {
		const s = out.get(String(r[1])) ?? [];
		s.push([Number(r[0]), Number(r[4])]);
		out.set(String(r[1]), s);
	}
	return out;
}

export interface TransientEnergy {
	inJ: number;
	outJ: number;
	storedJ: number;
	endTimeS: number;
	imbalancePercent: number;
	approximate: boolean;
}

interface MetaLike {
	spec: SimulationSpec;
	plan: { regions: Array<{ name: string; kind: "solid" | "fluid"; material: string; patches: string[] }> };
	monitors: { bulk: Array<{ name: string; region: string; patch: string }> };
}

export function transientEnergyBalance(caseDir: string, meta: MetaLike): TransientEnergy | undefined {
	const { spec, plan } = meta;
	if (spec.physics.time.kind !== "transient") return undefined;
	const T0 = spec.physics.initialTemperatureC + 273.15;
	let end = 0;
	let inJ = 0;
	let outJ = 0;
	let storedJ = 0;
	let approximate = false;
	for (const region of plan.regions) {
		const avg = series(readDat(caseDir, region.name, `Tavg_${region.name}`));
		const int = series(readDat(caseDir, region.name, `Tint_${region.name}`));
		if (!avg.length || !int.length) return undefined;
		end = Math.max(end, avg.at(-1)![0]);
		const V = int.at(-1)![1] / avg.at(-1)![1];
		const m = spec.materials[region.material];
		let rhoCp: number;
		if (m.kind === "solid") rhoCp = (m as SolidMaterial).densityKgPerM3 * (m as SolidMaterial).specificHeatJPerKgK;
		else {
			const p = fluidMaterialProperties(m as FluidMaterial, spec.physics.initialTemperatureC);
			rhoCp = p.rho * p.cp;
			if ((m as FluidMaterial).temperatureDependent || p.idealGas) approximate = true;
		}
		storedJ += rhoCp * V * (avg.at(-1)![1] - T0);
	}
	for (const region of plan.regions) {
		const flows = heatFlowSeries(readDat(caseDir, region.name, `heatFlux_${region.name}`));
		for (const patch of region.patches) {
			const s = flows.get(patch);
			if (!s) continue;
			const q = integrateSeries(s, end);
			if (q > 0) inJ += q;
			else outJ -= q;
		}
		if (region.kind === "fluid") {
			// Enthalpy carried in and out by the flow: the bulk hFlux monitors, integrated in time.
			for (const b of meta.monitors.bulk.filter((x) => x.region === region.name)) {
				const s = series(readDat(caseDir, region.name, `${b.name}_hFlux`));
				const q = integrateSeries(s, end);
				if (q > 0) outJ += q;
				else inJ -= q;
			}
		}
	}
	for (const h of spec.heatSources) inJ += h.powerW * profileIntegral(h.profile, end);
	const scale = Math.max(Math.abs(inJ), Math.abs(storedJ), Math.abs(outJ), 1e-12);
	return { inJ, outJ, storedJ, endTimeS: end, imbalancePercent: (100 * Math.abs(inJ - outJ - storedJ)) / scale, approximate };
}

/** The hottest temperature over the run per solid region and when, from the min/max monitors (°C). */
export function peakTemperatures(caseDir: string, meta: { plan: { regions: Array<{ name: string; kind: string }> } }): Array<{ region: string; peakC: number; atS: number; finalC: number }> {
	const out = [];
	for (const r of meta.plan.regions.filter((x) => x.kind === "solid")) {
		const t = readDat(caseDir, r.name, `minMax_${r.name}`);
		if (!t?.rows.length) continue;
		const maxCol = t.columns.findIndex((h) => /^max$/i.test(h));
		const col = maxCol > 0 ? maxCol : 5;
		let peak = -Infinity;
		let at = 0;
		for (const row of t.rows) {
			const v = Number(row[col]);
			if (v > peak) (peak = v), (at = Number(row[0]));
		}
		out.push({ region: r.name, peakC: peak - 273.15, atS: at, finalC: Number(t.rows.at(-1)![col]) - 273.15 });
	}
	return out;
}

/** Each solid part's hottest temperature over time, °C, from the min/max monitors. */
export function maxTemperatureHistory(caseDir: string, meta: { plan: { regions: Array<{ name: string; kind: string }> } }): Array<{ region: string; points: Array<[number, number]> }> {
	const out = [];
	for (const r of meta.plan.regions.filter((x) => x.kind === "solid")) {
		const t = readDat(caseDir, r.name, `minMax_${r.name}`);
		if (!t?.rows.length) continue;
		const maxCol = t.columns.findIndex((h) => /^max$/i.test(h));
		const col = maxCol > 0 ? maxCol : 5;
		out.push({ region: r.name, points: t.rows.map((row) => [Number(row[0]), Number(row[col]) - 273.15] as [number, number]) });
	}
	return out;
}
