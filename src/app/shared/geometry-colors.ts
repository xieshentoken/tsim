/** Stable component identification colours; they encode no material or result field. */
export type GeometryColorIdentity = { id: string; bodyIndex: number };
export type GeometryRgb = [number, number, number];

function fallbackIndex(id: string): number {
	let hash = 2166136261;
	for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
	return hash >>> 0;
}

export function geometryPartColor(part: GeometryColorIdentity): GeometryRgb {
	const index = Number.isSafeInteger(part.bodyIndex) && part.bodyIndex >= 0 ? part.bodyIndex : fallbackIndex(part.id);
	// A golden-angle hue step separates successive CAD bodies. Lightness and
	// saturation vary slowly so large assemblies do not repeat a short palette.
	const hue = ((216 + index * 137.50776405003785) % 360) / 60;
	const saturation = [0.66, 0.77, 0.59, 0.72, 0.82, 0.63, 0.7][Math.floor(index / 7) % 7];
	const lightness = [0.53, 0.63, 0.45, 0.57, 0.49][Math.floor(index / 11) % 5];
	const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
	const second = chroma * (1 - Math.abs(hue % 2 - 1));
	const offset = lightness - chroma / 2;
	const rgb = hue < 1 ? [chroma, second, 0] : hue < 2 ? [second, chroma, 0] : hue < 3 ? [0, chroma, second] : hue < 4 ? [0, second, chroma] : hue < 5 ? [second, 0, chroma] : [chroma, 0, second];
	return rgb.map(value => Math.round((value + offset) * 255)) as GeometryRgb;
}

export const geometryPartColorCss = (part: GeometryColorIdentity): string => `rgb(${geometryPartColor(part).join(", ")})`;
