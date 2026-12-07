/** The comparison table's columns, shared by the study table (renderer) and the assistant's text. */
import type { Study, StudySummary } from "./study.ts";

export type SummaryKey = keyof StudySummary;

/** Every column a study can have; a table shows those its variants have values for. */
export const SUMMARY_COLUMNS: Array<{ key: SummaryKey; label: string; digits: number }> = [
	{ key: "maxSurfaceC", label: "Max surface °C", digits: 2 },
	{ key: "avgSurfaceC", label: "Avg surface °C", digits: 2 },
	{ key: "spreadK", label: "Spread K", digits: 2 },
	{ key: "coolantRiseK", label: "Coolant rise K", digits: 2 },
	{ key: "pressureDropPa", label: "Δp Pa", digits: 1 },
	{ key: "maxTemperatureC", label: "Tj °C", digits: 2 },
	{ key: "rJaKW", label: "R j-a K/W", digits: 2 },
	{ key: "rJcKW", label: "R j-c K/W", digits: 3 },
	{ key: "rTimKmm2W", label: "R TIM K·mm²/W", digits: 2 },
	{ key: "hEffWm2K", label: "h eff W/m²K", digits: 2 },
	{ key: "bltMeanUm", label: "BLT µm", digits: 2 },
	{ key: "warpageUm", label: "Warpage µm", digits: 3 },
	{ key: "maxVonMisesMPa", label: "σ vM (P99) MPa", digits: 1 },
	{ key: "residualWarpageUm", label: "Residual warpage µm", digits: 3 },
	{ key: "plasticStrainPct", label: "Plastic strain %", digits: 3 },
	{ key: "plasticPerCyclePct", label: "Δεp per cycle %", digits: 3 },
];

/** Columns with values in this study. Cold plates report surface temperatures, so Tj would repeat them. */
export function studyColumns(study: Study) {
	const has = (k: SummaryKey) => study.variants.some((v) => v.summary?.[k] !== undefined);
	return SUMMARY_COLUMNS.filter((c) => has(c.key) && !(c.key === "maxTemperatureC" && has("maxSurfaceC")));
}

/** The temperature a variant is judged by: the heated surface's maximum, or the junction. */
export function hotKey(study: Study): SummaryKey {
	return study.variants.some((v) => v.summary?.maxSurfaceC !== undefined) ? "maxSurfaceC" : "maxTemperatureC";
}
