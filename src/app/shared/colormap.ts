/**
 * Colour maps for temperature, shared by the 3D viewer and the figure snapshots
 * so both show the same thing. Control points are sampled from the published
 * maps (matplotlib's inferno, viridis and plasma; Moreland's cool–warm).
 */
export type Stops = Array<[number, [number, number, number]]>;

const hex = (...colors: string[]): Stops =>
	colors.map((c, i) => [i / (colors.length - 1), [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16) / 255) as [number, number, number]]);

export const COLORMAPS = {
	inferno: { label: "Inferno", note: "dark to bright; readable in greyscale print", stops: hex("#000004", "#160b39", "#420a68", "#6a176e", "#932667", "#bc3754", "#dd513a", "#f37819", "#fca50a", "#f6d746", "#fcffa4") },
	viridis: { label: "Viridis", note: "colour-blind safe", stops: hex("#440154", "#482475", "#414487", "#355f8d", "#2a788e", "#21918c", "#22a884", "#44bf70", "#7ad151", "#bddf26", "#fde725") },
	plasma: { label: "Plasma", note: "colour-blind safe", stops: hex("#0d0887", "#41049d", "#6a00a8", "#8f0da4", "#b12a90", "#cc4778", "#e16462", "#f2844b", "#fca636", "#fcce25", "#f0f921") },
	coolwarm: { label: "Cool–warm", note: "blue to red through grey", stops: hex("#3b4cc0", "#6282ea", "#8db0fe", "#b8d0f9", "#dddddd", "#f5c4ad", "#f49a7b", "#de604d", "#b40426") },
	rainbow: { label: "Rainbow", note: "blue–green–red, as in most CFD tools; uneven brightness can suggest false edges", stops: hex("#0000ff", "#00ffff", "#00ff00", "#ffff00", "#ff0000") },
	jet: { label: "Jet", note: "classic; uneven brightness", stops: hex("#00007f", "#0000ff", "#007fff", "#00ffff", "#7fff7f", "#ffff00", "#ff7f00", "#ff0000", "#7f0000") },
	greys: { label: "Greyscale", note: "black to white", stops: hex("#000000", "#ffffff") },
} satisfies Record<string, { label: string; note: string; stops: Stops }>;

export type ColormapId = keyof typeof COLORMAPS;
export const DEFAULT_COLORMAP: ColormapId = "inferno";

export const THERMAL_STOPS = COLORMAPS[DEFAULT_COLORMAP].stops;

/** RGB in 0..1 for a value in [lo, hi]. */
export function thermalColor(value: number, lo: number, hi: number, stops: Stops = THERMAL_STOPS): [number, number, number] {
	const t = hi > lo ? Math.min(1, Math.max(0, (value - lo) / (hi - lo))) : 0.5;
	for (let i = 1; i < stops.length; i++) {
		const [t1, c1] = stops[i];
		if (t <= t1) {
			const [t0, c0] = stops[i - 1];
			const f = (t - t0) / (t1 - t0);
			return [0, 1, 2].map((k) => c0[k] + f * (c1[k] - c0[k])) as [number, number, number];
		}
	}
	return stops.at(-1)![1];
}

/** Round tick values for a legend between lo and hi. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
	const span = hi - lo || 1;
	const raw = span / (count - 1);
	const mag = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
	const ticks: number[] = [];
	for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9 * span; v += step) ticks.push(Number(v.toPrecision(12)));
	return ticks;
}
