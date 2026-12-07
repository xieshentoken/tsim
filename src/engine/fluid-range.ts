/** A fitted fluid model must never turn an out-of-range solve into an accepted result. */
import type { CaseMeta } from "./analysis.ts";
import type { VerificationCheck } from "./types.ts";
import { readDat } from "./results.ts";
export function fluidRangeChecks(caseDir: string, meta: CaseMeta): VerificationCheck[] {
	return meta.plan.regions.flatMap(region => {
		const m = meta.spec.materials[region.material];
		if (region.kind !== "fluid" || m.kind !== "fluid" || !m.temperatureDependent) return [];
		const [lo, hi] = m.temperatureDependent.temperatureRangeC;
		const rows = readDat(caseDir, region.name, `minMax_${region.name}`)?.rows;
		const name = `Fluid property range (${region.name})`;
		if (!rows?.length) return [{ name, status: "fail" as const, detail: "No fluid temperature range was recorded; validity of the temperature-dependent data cannot be established." }];
		const bad = rows.find(row => {
			const min = Number(row[2]) - 273.15, max = Number(row[4]) - 273.15;
			return !Number.isFinite(min) || !Number.isFinite(max) || min < lo - 1e-6 || max > hi + 1e-6;
		});
		return [{ name, status: bad ? "fail" as const : "pass" as const, detail: bad ? `At iteration ${bad[0]}, fluid temperatures ${(Number(bad[2]) - 273.15).toFixed(3)}–${(Number(bad[4]) - 273.15).toFixed(3)} °C left the valid data range ${lo}–${hi} °C. Results are invalid; supply data covering the temperatures and run again.` : `All recorded fluid temperatures remained inside the valid data range ${lo}–${hi} °C.` }];
	});
}
/** Missing monitors are expected at startup; an actual recorded violation stops the process. */
export function fluidRangeViolation(caseDir: string, meta: CaseMeta): string | undefined {
	return fluidRangeChecks(caseDir, meta).find(c => c.status === "fail" && c.detail.startsWith("At iteration"))?.detail;
}
