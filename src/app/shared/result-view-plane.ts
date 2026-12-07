import type { SliceAxis } from "./slices.ts";

/** The cutting-plane sampler accepts any non-zero normal parallel to a coordinate axis. */
export function sectionAxis(normal: readonly number[]): SliceAxis {
	const axes = ["x", "y", "z"] as const;
	const active = axes.filter((_, index) => normal[index] !== 0);
	if (normal.length !== 3 || !normal.every(Number.isFinite) || active.length !== 1) {
		throw new Error("Choose a section normal parallel to X, Y or Z.");
	}
	return active[0];
}
