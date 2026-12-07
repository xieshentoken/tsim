import type { FlowSlicePatch } from "./flow-slices.ts";
import type { SliceAxis, SliceRequest } from "./slices.ts";

export type FlowContinuity = "standard" | "long";
export interface FlowSamplingOptions { spacingMm?: number; continuity?: FlowContinuity }
export interface FlowSliceRequest extends SliceRequest, FlowSamplingOptions {}
export interface FlowSamplingSettings {
	spacingMm: number;
	autoSpacingMm: number;
	/** Candidate-grid bound; point, work and worker limits are checked during integration. */
	minSpacingMm: number;
	/** Recommended upper bound for newly edited values. */
	maxSpacingMm: number;
	/** Compatibility bound: existing coarser settings remain readable without clamping. */
	legacyMaxSpacingMm: number;
	continuity: FlowContinuity;
}

export const FLOW_SEED_CANDIDATE_LIMIT = 500_000;

export function validateFlowOptions(options: FlowSamplingOptions): void {
	if (options.spacingMm !== undefined && (!Number.isFinite(options.spacingMm) || options.spacingMm <= 0)) throw new Error("Streamline seed spacing must be a positive finite number in mm.");
	if (options.continuity !== undefined && options.continuity !== "standard" && options.continuity !== "long") throw new Error("Invalid streamline continuity mode.");
}

/** Counts use the same cell-centred lattice as the integrator, including narrow strips. */
export function flowSeedGrid(width: number, height: number, spacing: number): { nx: number; ny: number; count: number } {
	const nx = Math.max(1, Math.ceil(width / spacing)), ny = Math.max(1, Math.ceil(height / spacing));
	return { nx, ny, count: nx * ny };
}

function engineeringCeiling(value: number): number {
	const power = 10 ** Math.floor(Math.log10(value));
	for (const factor of [1, 2, 2.5, 5, 10]) {
		const rounded = factor * power;
		if (rounded >= value) return rounded;
	}
	return 10 * power;
}

/** Two-dimensional seed budget, with a usable mm floor that also scales to small sections. */
export function flowSamplingSettings(patch: FlowSlicePatch, axis: SliceAxis, options: FlowSamplingOptions = {}): FlowSamplingSettings | null {
	validateFlowOptions(options);
	const axes = ({ x: [1, 2], y: [0, 2], z: [0, 1] } as const)[axis];
	const bounds = [Infinity, -Infinity, Infinity, -Infinity];
	for (let i = 0; i < patch.positionsMm.length; i += 3) for (let k = 0; k < 2; k++) {
		bounds[k * 2] = Math.min(bounds[k * 2], patch.positionsMm[i + axes[k]]);
		bounds[k * 2 + 1] = Math.max(bounds[k * 2 + 1], patch.positionsMm[i + axes[k]]);
	}
	const width = bounds[1] - bounds[0], height = bounds[3] - bounds[2];
	if (!(width > 0 && height > 0)) return null;
	const longest = Math.max(width, height), shortest = Math.min(width, height);
	let lower = 0, upper = longest;
	for (let i = 0; i < 64; i++) {
		const middle = (lower + upper) / 2;
		if (flowSeedGrid(width, height, middle).count > FLOW_SEED_CANDIDATE_LIMIT) lower = middle;
		else upper = middle;
	}
	const minSpacingMm = engineeringCeiling(Math.max(upper, Math.min(.1, longest / 1000, shortest / 100)));
	const maxSpacingMm = Number((longest / 12).toPrecision(7)), legacyMaxSpacingMm = longest;
	const autoSpacingMm = longest / 48;
	const spacingMm = options.spacingMm ?? autoSpacingMm;
	if (spacingMm < minSpacingMm || spacingMm > legacyMaxSpacingMm) throw new Error(`Streamline seed spacing for this section must be between ${minSpacingMm} and ${legacyMaxSpacingMm} mm (recommended maximum ${maxSpacingMm} mm).`);
	return { spacingMm, autoSpacingMm, minSpacingMm, maxSpacingMm, legacyMaxSpacingMm, continuity: options.continuity ?? "standard" };
}
