/**
 * Plausibility checks for the user's material values. They catch unit slips rather than judge the
 * material: cp entered in J/(g·K), E in MPa, CTE in 1/K, temperatures in kelvin. Errors block
 * saving; warnings are shown and must be accepted.
 */
import { Value } from "typebox/value";
import { SolidMaterial, type SolidMaterial as Solid } from "./schema.ts";

export interface MaterialIssue {
	level: "error" | "warning";
	field: string;
	message: string;
}

const outside = (x: number, lo: number, hi: number) => !(x >= lo && x <= hi);

function conductivityIssues(values: number[], out: MaterialIssue[]): void {
	const err = (field: string, message: string) => out.push({ level: "error", field, message });
	const warn = (field: string, message: string) => out.push({ level: "warning", field, message });
	for (const v of values) {
		if (outside(v, 1e-3, 5000)) err("conductivity", `k = ${v} W/(m·K) is outside anything solid (0.001–5000).`);
		else if (outside(v, 0.02, 2500)) warn("conductivity", `k = ${v} W/(m·K) is unusual (aerogels ~0.02, diamond ~2000). Check the unit: W/(m·K).`);
	}
}

function densityAndHeatIssues(density: number, specificHeat: number, out: MaterialIssue[]): void {
	const err = (field: string, message: string) => out.push({ level: "error", field, message });
	const warn = (field: string, message: string) => out.push({ level: "warning", field, message });
	if (outside(density, 10, 25000)) err("densityKgPerM3", `Density ${density} kg/m³ is not a solid's (10–25000). Check the unit: kg/m³ (g/cm³ × 1000).`);
	if (outside(specificHeat, 50, 5000)) err("specificHeatJPerKgK", `Specific heat ${specificHeat} J/(kg·K) is outside 50–5000. Values near 1 are usually J/(g·K): multiply by 1000.`);
	const rhoCp = density * specificHeat;
	if (out.every((i) => i.level !== "error") && outside(rhoCp, 3e5, 6e6)) {
		warn("specificHeatJPerKgK", `Density × specific heat = ${(rhoCp / 1e6).toPrecision(3)} MJ/(m³·K); solids lie between about 0.5 and 4.5. One of the two may be in the wrong unit (it matters only for transient runs).`);
	}
}

/** Check the SI constants without constructing a material or assigning it a source. */
export function solidConstantIssues(k: number, density: number, specificHeat: number): MaterialIssue[] {
	const out: MaterialIssue[] = [];
	conductivityIssues([k], out);
	densityAndHeatIssues(density, specificHeat, out);
	return out;
}

/** Issues with a solid material's values; empty when it looks right. */
export function materialIssues(m: Solid): MaterialIssue[] {
	const out: MaterialIssue[] = [];
	const err = (field: string, message: string) => out.push({ level: "error", field, message });
	const warn = (field: string, message: string) => out.push({ level: "warning", field, message });
	if (!Value.Check(SolidMaterial, m)) {
		const first = [...Value.Errors(SolidMaterial, m)].slice(0, 3);
		for (const e of first) err(e.instancePath || "/", e.message);
		return out;
	}
	const k = m.conductivity;
	const ks = k.kind === "isotropic" ? [k.wPerMK] : k.kind === "isotropicTable" ? k.wPerMK.map((p) => p.value) : k.kind === "orthotropic" ? [k.inPlaneWPerMK, k.throughPlaneWPerMK] : k.wPerMK.flat().filter((x) => x > 0);
	conductivityIssues(ks, out);
	if (k.kind === "isotropicTable") tableIssues(k.wPerMK.map((p) => p.temperatureC), "conductivity", out);
	densityAndHeatIssues(m.densityKgPerM3, m.specificHeatJPerKgK, out);
	const mech = m.mechanical;
	if (mech) {
		const E = (v: number, field: string) => {
			if (outside(v, 1e-5, 1300)) err(field, `E = ${v} GPa is outside 0.00001–1300 GPa. A value in MPa must be divided by 1000.`);
			else if (v > 1100) warn(field, `E = ${v} GPa is above diamond's (~1050).`);
		};
		const cte = (v: number, field: string) => {
			if (Math.abs(v) < 1e-3 && v !== 0) err(field, `CTE ${v} ppm/K looks like 1/K: multiply by 10⁶ (17e-6 /K = 17 ppm/K).`);
			else if (outside(v, -20, 500)) err(field, `CTE ${v} ppm/K is outside −20–500.`);
			else if (outside(v, -2, 300)) warn(field, `CTE ${v} ppm/K is unusual; soft polymers reach ~250.`);
		};
		E(mech.youngsModulusGPa, "mechanical.youngsModulusGPa");
		cte(mech.ctePpmPerK, "mechanical.ctePpmPerK");
		if (mech.yieldStrengthMPa !== undefined && mech.yieldStrengthMPa > 0.05 * mech.youngsModulusGPa * 1000) {
			warn("mechanical.yieldStrengthMPa", `Yield ${mech.yieldStrengthMPa} MPa is more than 5 % of E: very high for a metal. Check that E is in GPa and yield in MPa.`);
		}
		if (mech.tangentModulusGPa !== undefined && mech.tangentModulusGPa >= mech.youngsModulusGPa) err("mechanical.tangentModulusGPa", "The tangent modulus after yield must be below E.");
		const t = mech.temperatureTable;
		if (t) {
			tableIssues(t.map((r) => r.temperatureC), "mechanical.temperatureTable", out);
			t.forEach((r, i) => {
				E(r.youngsModulusGPa, `mechanical.temperatureTable[${i}].youngsModulusGPa`);
				cte(r.ctePpmPerK, `mechanical.temperatureTable[${i}].ctePpmPerK`);
			});
			const withYield = t.filter((r) => r.yieldStrengthMPa !== undefined).length;
			if (withYield > 0 && withYield < t.length) err("mechanical.temperatureTable", "Give a yield strength on every row of the table, or on none.");
		}
	}
	return out;
}

function tableIssues(temps: number[], field: string, out: MaterialIssue[]): void {
	for (let i = 1; i < temps.length; i++) {
		if (!(temps[i] > temps[i - 1])) {
			out.push({ level: "error", field, message: `Table temperatures must increase row by row (${temps[i - 1]} then ${temps[i]} °C).` });
			return;
		}
	}
	if (temps.some((t) => t < -273.15)) out.push({ level: "error", field, message: "A table temperature is below absolute zero: kelvin values must be converted to °C." });
	else if (temps[0] > 200 && temps.length > 1) out.push({ level: "warning", field, message: `The table starts at ${temps[0]} °C. If these are kelvin, subtract 273.15.` });
}

