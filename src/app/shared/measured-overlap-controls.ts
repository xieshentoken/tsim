/**
 * Source-bound overlap controls measured on one specific customer part are not
 * distributed with this repository, so no preset controls are offered.
 */
export const measuredJ6HeldoutOverlap = {
	sourceSha256: "0".repeat(64),
	receiptSha256: "0".repeat(64),
	label: "heldout-strip-1",
	pointMm: [0, 0, 0] as [number, number, number],
	sourceRegions: ["solid", "cover"] as string[],
};

export function measuredOverlapControls(
	_sourceSha256: string,
	_regions: string[],
): Array<{ label: string; pointMm: [number, number, number]; sourceRegions: string[] }> {
	return [];
}
