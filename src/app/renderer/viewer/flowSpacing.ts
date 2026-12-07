import type { FlowSamplingSettings } from "../../shared/flow-slices.ts";

export interface FlowSamplingInfo { region: string; settings: FlowSamplingSettings }

/** Inputs and boundary labels share the exact same round-trippable numbers. */
export function flowSpacingRange(sampled: FlowSamplingInfo[]) {
	let minimum = 0, maximum = Infinity;
	for (const {settings} of sampled) {
		minimum = Math.max(minimum, settings.minSpacingMm);
		maximum = Math.min(maximum, settings.maxSpacingMm);
	}
	return {minimum, maximum, available:sampled.length > 0 && minimum > 0 && maximum >= minimum && Number.isFinite(maximum)};
}

/** A stable denser preset, based on automatic spacing rather than the last custom value. */
export function fineFlowSpacing(sampled: FlowSamplingInfo[]): number | undefined {
	const {minimum, maximum, available} = flowSpacingRange(sampled);
	if (!available) return undefined;
	let target = Infinity;
	for (const {settings} of sampled) target = Math.min(target, (settings.autoSpacingMm ?? settings.maxSpacingMm / 4) / 4);
	return Math.max(minimum, Math.min(maximum, target));
}

export function validFlowSpacing(value: number, text: string, sampled: FlowSamplingInfo[], current?: number): boolean {
	if (!text.trim() || !Number.isFinite(value) || value <= 0 || value > 1e9) return false;
	// An existing valid coarse view remains savable; editing uses the current recommended range.
	if (value === current) return true;
	const {minimum, maximum, available} = flowSpacingRange(sampled);
	return !sampled.length || available && value >= minimum && value <= maximum;
}
