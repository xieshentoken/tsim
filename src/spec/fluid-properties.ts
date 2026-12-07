/** Curve evaluation and acceptance shared by the material editor, spec validation and solver. */
import { Value } from "typebox/value";
import { FluidMaterial, type FluidPropertyCurve, type FluidTemperatureProperties } from "./fluid-schema.ts";
import { polyFit } from "./tables.ts";
import { PRESETS, type FluidProps } from "./fluid-presets.ts";
export { PRESETS } from "./fluid-presets.ts";
export type { FluidProps } from "./fluid-presets.ts";
export const PRESET_TEMPERATURE_C = 25;
export const FLUID_PROPERTY_KEYS = ["densityKgPerM3", "specificHeatJPerKgK", "conductivityWPerMK", "viscosityPaS"] as const;
export type FluidPropertyKey = typeof FLUID_PROPERTY_KEYS[number];
export interface FluidPropertyIssue { level: "error" | "warning"; field: string; message: string }
export const FLUID_FIT_TOLERANCE = 0.01;
const polynomial = (a: number[], x: number) => a.reduceRight((v, c) => v * x + c, 0);
// ESI Polynomial::value uses ascending powers, not Horner; cancellation differs materially.
const foamPolynomial = (a: number[], x: number) => { let value = 0, power = 1; for (const c of a) { value += c * power; power *= x; } return value; };

/** No extrapolation of tables. The enclosing model additionally bounds every curve. */
export function fluidPropertyValue(curve: FluidPropertyCurve, temperatureC: number): number {
	if (!Number.isFinite(temperatureC)) throw new Error("Temperature must be finite.");
	if (curve.kind === "constant") return curve.value;
	if (curve.kind === "polynomial" || curve.kind === "expPolynomial") {
		const value = polynomial(curve.coefficients, temperatureC - curve.referenceTemperatureC);
		return curve.kind === "expPolynomial" ? Math.exp(value) : value;
	}
	const pts = curve.points;
	if (temperatureC < pts[0].temperatureC || temperatureC > pts.at(-1)!.temperatureC) throw new Error(`Temperature ${temperatureC} °C is outside the property table.`);
	const right = pts.findIndex(p => p.temperatureC >= temperatureC);
	if (right === 0) return pts[0].value;
	const a = pts[right - 1], b = pts[right];
	return a.value + (b.value - a.value) * (temperatureC - a.temperatureC) / (b.temperatureC - a.temperatureC);
}
export function fluidPropertiesAt(properties: FluidTemperatureProperties, temperatureC: number) {
	const [lo, hi] = properties.temperatureRangeC;
	if (!Number.isFinite(temperatureC) || temperatureC < lo || temperatureC > hi) throw new Error(`Temperature ${temperatureC} °C is outside the fluid data range ${lo}–${hi} °C. Supply data covering this temperature; extrapolation is disabled.`);
	return Object.fromEntries(FLUID_PROPERTY_KEYS.map(k => [k, fluidPropertyValue(properties[k], temperatureC)])) as Record<FluidPropertyKey, number>;
}

function binomial(n: number, k: number) { let v = 1; for (let j = 1; j <= k; j++) v *= (n - j + 1) / j; return v; }
/** Expand Σ a[i] ((T_K-center)/scale)^i into kelvin powers. */
function expand(a: number[], center: number, scale: number): number[] {
	const out = new Array(8).fill(0);
	for (let i = 0; i < a.length; i++) for (let k = 0; k <= i; k++) out[k] += a[i] / scale ** i * binomial(i, k) * (-center) ** (i - k);
	return out;
}
function samples(curve: FluidPropertyCurve, lo: number, hi: number, count: number) {
	return [...new Set([...Array.from({ length: count + 1 }, (_, i) => lo + (hi - lo) * i / count), ...(curve.kind === "table" ? curve.points.map(p => p.temperatureC).filter(t => t >= lo && t <= hi) : [])])].sort((a, b) => a - b);
}
/** Stationary points as well as endpoints prevent narrow negative polynomial lobes being missed. */
function roots(a: number[], lo: number, hi: number): number[] {
	while (a.length > 1 && a.at(-1) === 0) a = a.slice(0, -1);
	if (a.length <= 1) return [];
	if (a.length === 2) { const x = -a[0] / a[1]; return x >= lo && x <= hi ? [x] : []; }
	const cuts = [lo, ...roots(a.slice(1).map((c, i) => c * (i + 1)), lo, hi), hi];
	const found: number[] = [];
	for (let i = 1; i < cuts.length; i++) {
		let l = cuts[i - 1], r = cuts[i], fl = polynomial(a, l), fr = polynomial(a, r);
		if (fl === 0) found.push(l);
		if (fr === 0) found.push(r);
		if ((fl > 0) === (fr > 0)) continue;
		for (let j = 0; j < 70; j++) { const m = (l + r) / 2, fm = polynomial(a, m); if ((fl > 0) === (fm > 0)) { l = m; fl = fm; } else r = m; }
		found.push((l + r) / 2);
	}
	return [...new Set(found)].sort((a, b) => a - b);
}
function extrema(curve: FluidPropertyCurve, lo: number, hi: number) {
	if (curve.kind !== "polynomial" && curve.kind !== "expPolynomial") return samples(curve, lo, hi, 16);
	return [lo, hi, ...roots(curve.coefficients.slice(1).map((c, i) => c * (i + 1)), lo - curve.referenceTemperatureC, hi - curve.referenceTemperatureC).map(t => t + curve.referenceTemperatureC)];
}

/** Compile bounded input curves to ESI's eight-coefficient polynomial thermo; reject inaccurate fits. */
export function fluidCurvePolynomial(curve: FluidPropertyCurve, range: number[], options: { enthalpy?: boolean } = {}): { coefficients: number[]; maxRelativeError: number } {
	const [lo, hi] = range, center = (lo + hi) / 2, scale = (hi - lo) / 2;
	if (!(hi > lo) || lo <= -273.15) throw new Error("The fluid range must be increasing and above absolute zero.");
	const check = [...new Set([...samples(curve, lo, hi, 1024), ...extrema(curve, lo, hi)])];
	const expected = check.map(t => fluidPropertyValue(curve, t));
	if (expected.some(v => !Number.isFinite(v) || v <= 0) || extrema(curve, lo, hi).some(t => !(fluidPropertyValue(curve, t) > 0) || !Number.isFinite(fluidPropertyValue(curve, t)))) throw new Error("Property values must remain finite and positive throughout the valid range.");
	const candidates: number[][] = [];
	if (curve.kind === "constant") candidates.push(expand([curve.value], 0, 1));
	else if (curve.kind === "polynomial") candidates.push(expand(curve.coefficients, curve.referenceTemperatureC + 273.15, 1));
	else {
		const training = samples(curve, lo, hi, 160);
		const x = training.map(t => (t - center) / scale), y = training.map(t => fluidPropertyValue(curve, t));
		for (let degree = 1; degree <= 7; degree++) candidates.push(expand(polyFit(x, y, degree), center + 273.15, scale));
	}
	let best = Infinity;
	for (const coefficients of candidates) {
		const actual = check.map(t => foamPolynomial(coefficients, t + 273.15));
		let error = Math.max(...actual.map((v, i) => Math.abs(v - expected[i]) / expected[i]), ...check.map((t, i) => Math.abs(polynomial(coefficients, t + 273.15) - expected[i]) / expected[i]));
		if (options.enthalpy) {
			const integrated = [0, ...coefficients.map((v, i) => v / (i + 1))];
			integrated[0] -= foamPolynomial(integrated, lo + 273.15);
			for (let i = 1; i <= 256; i++) {
				const t = lo + (hi - lo) * i / 256;
				const target = curveIntegral(curve, lo, t);
				const calculated = foamPolynomial(integrated, t + 273.15);
				error = Math.max(error, Math.abs(calculated - target) / Math.max(Math.abs(target), 1e-12));
			}
			// Energy iteration also resolves tiny local temperature changes at any point in the range.
			const delta = Math.min(0.001, (hi - lo) / 1024);
			for (let i = 0; i <= 32; i++) {
				const a = lo + (hi - lo - delta) * i / 32, b = a + delta;
				const target = curveIntegral(curve, a, b);
				const calculated = foamPolynomial(integrated, b + 273.15) - foamPolynomial(integrated, a + 273.15);
				error = Math.max(error, Math.abs(calculated - target) / Math.max(Math.abs(target), 1e-12));
			}
		}
		const fittedExtrema = [lo + 273.15, hi + 273.15, ...roots(coefficients.slice(1).map((v, i) => v * (i + 1)), lo + 273.15, hi + 273.15)];
		if (!coefficients.every(Number.isFinite) || actual.some(v => v <= 0 || !Number.isFinite(v)) || fittedExtrema.some(t => polynomial(coefficients, t) <= 0)) continue;
		best = Math.min(best, error);
		if (error <= FLUID_FIT_TOLERANCE) return { coefficients, maxRelativeError: error };
	}
	throw new Error(`The OpenFOAM polynomial cannot reproduce this curve within 1% over ${lo}–${hi} °C (best error ${Number.isFinite(best) ? (best * 100).toFixed(2) + '%' : 'not finite'}). Narrow the supported temperature interval or supply smoother data.`);
}
export function fluidTemperatureIssues(material: unknown): FluidPropertyIssue[] {
	if (!Value.Check(FluidMaterial, material)) return Value.Errors(FluidMaterial, material).map(e => ({ level: "error", field: e.instancePath || "material", message: e.message }));
	const m = material, issues: FluidPropertyIssue[] = [];
	const error = (field: string, message: string) => issues.push({ level: "error", field, message });
	if (!m.name.trim()) error("name", "Give the fluid a name.");
	if (m.custom && Object.values(m.custom).some(v => !Number.isFinite(v) || v <= 0)) error("custom", "All fluid constants must be finite and positive.");
	if (m.preset === "custom" && !m.custom && !m.temperatureDependent) error("custom", "Supply custom constants or temperature-dependent properties.");
	if (!m.temperatureDependent) return issues;
	if (m.preset !== "custom") error("preset", "Temperature-dependent curves require the custom preset; named presets must not silently change.");
	const props = m.temperatureDependent, [lo, hi] = props.temperatureRangeC;
	if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo) || lo <= -273.15) { error("temperatureDependent.temperatureRangeC", "Set an increasing finite range above absolute zero, in °C."); return issues; }
	for (const key of FLUID_PROPERTY_KEYS) {
		const c = props[key], field = `temperatureDependent.${key}`;
		if (c.kind === "table") {
			if (c.points.some((p, i) => !Number.isFinite(p.temperatureC) || !Number.isFinite(p.value) || (i > 0 && p.temperatureC <= c.points[i - 1].temperatureC))) { error(field, "Table temperatures must be finite and strictly increasing; values must be finite."); continue; }
			if (c.points[0].temperatureC > lo || c.points.at(-1)!.temperatureC < hi) { error(field, "The table must cover the entire declared fluid temperature range."); continue; }
		}
		if ((c.kind === "polynomial" || c.kind === "expPolynomial") && (!Number.isFinite(c.referenceTemperatureC) || c.coefficients.some(v => !Number.isFinite(v)))) { error(field, "Polynomial coefficients and reference temperature must be finite."); continue; }
		try { fluidCurvePolynomial(c, props.temperatureRangeC, { enthalpy: key === "specificHeatJPerKgK" }); } catch (e) { error(field, (e as Error).message); }
	}
	return issues;
}
/** Cp integral in J/kg between two temperatures; does not extrapolate. */
export function fluidEnthalpyChange(properties: FluidTemperatureProperties, fromC: number, toC: number): number {
	fluidPropertiesAt(properties, fromC); fluidPropertiesAt(properties, toC);
	return curveIntegral(properties.specificHeatJPerKgK, fromC, toC);
}
function curveIntegral(c: FluidPropertyCurve, fromC: number, toC: number): number {
	if (c.kind === "constant") return c.value * (toC - fromC);
	if (c.kind === "polynomial") return c.coefficients.reduce((sum, a, i) => sum + a / (i + 1) * ((toC - c.referenceTemperatureC) ** (i + 1) - (fromC - c.referenceTemperatureC) ** (i + 1)), 0);
	if (c.kind === "table") {
		const sign = toC >= fromC ? 1 : -1, lo = Math.min(fromC, toC), hi = Math.max(fromC, toC);
		const points = [lo, ...c.points.map(p => p.temperatureC).filter(t => t > lo && t < hi), hi];
		return sign * points.slice(1).reduce((sum, b, i) => sum + (b - points[i]) * (fluidPropertyValue(c, b) + fluidPropertyValue(c, points[i])) / 2, 0);
	}
	const n = 512, h = (toC - fromC) / n;
	let sum = fluidPropertyValue(c, fromC) + fluidPropertyValue(c, toC);
	for (let i = 1; i < n; i++) sum += (i % 2 ? 4 : 2) * fluidPropertyValue(c, fromC + i * h);
	return sum * h / 3;
}

/** Complete library/spec validation; legacy name retained for curve callers. */
export const fluidMaterialIssues = fluidTemperatureIssues;
/** Uses supplied temperature; omitted temperature is a nominal in-range display value. */
export function fluidMaterialProperties(m: FluidMaterial, temperatureC?: number): FluidProps {
	if (m.temperatureDependent) {
		const [lo, hi] = m.temperatureDependent.temperatureRangeC;
		const p = fluidPropertiesAt(m.temperatureDependent, temperatureC ?? Math.max(lo, Math.min(25, hi)));
		return { rho: p.densityKgPerM3, cp: p.specificHeatJPerKgK, mu: p.viscosityPaS, k: p.conductivityWPerMK, molWeight: 100, idealGas: false };
	}
	if (m.preset === "custom") {
		if (!m.custom) throw new Error(`Fluid '${m.name}' needs custom constants or temperature-dependent curves.`);
		const p = m.custom;
		return { rho: p.densityKgPerM3, cp: p.specificHeatJPerKgK, mu: p.viscosityPaS, k: p.conductivityWPerMK, molWeight: 100, idealGas: false };
	}
	const p = PRESETS[m.preset];
	if (!p) throw new Error(`No property data for '${m.preset}'. Supply custom data.`);
	const { label: _label, ...props } = p;
	return props;
}

/** SIMPLE density bounds cover the supplied model, rather than silently clipping dense liquids. */
export function fluidDensityBounds(material: FluidMaterial): [number, number] {
	if (material.temperatureDependent) {
		const data = material.temperatureDependent, [lo, hi] = data.temperatureRangeC;
		const values = extrema(data.densityKgPerM3, lo, hi).map(t => fluidPropertyValue(data.densityKgPerM3, t));
		return [Math.min(...values) * 0.9, Math.max(...values) * 1.1];
	}
	if (material.preset === "air") return [0.2, 2000];
	const rho = fluidMaterialProperties(material).rho;
	return [rho * 0.9, rho * 1.1];
}
