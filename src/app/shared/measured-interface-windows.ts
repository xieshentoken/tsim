import type { InterfaceWindow, JunctionRequest } from "./interface-repair.ts";

/**
 * Measured presets for one specific customer part are not distributed with this
 * repository. Every STEP therefore gets no preset: the local CAD review flow
 * builds its windows from the user's own selection.
 */
export const measuredStep = "0".repeat(64);

/** Original native faces recorded for the withdrawn example part. */
export function measuredMatingFaceProtection(
	_sourceSha256: string,
): { region: string; originalBrepSha256: string; faces: number[] } | undefined {
	return undefined;
}

const emptyWindow = (regions: [string, string]): InterfaceWindow => ({
	regions,
	minMm: [0, 0, 0],
	maxMm: [0, 0, 0],
});

const emptyRequest = (regions: [string, string]): JunctionRequest => ({
	window: emptyWindow(regions),
	owner: regions[0],
	meshSizeMm: 0.1,
	witnesses: [],
});

export const measuredContactWindows: Array<{ label: string; window: InterfaceWindow }> = [];

export const measuredJunction: JunctionRequest = emptyRequest(["solid", "cover"]);
export const measuredJ2Junction: JunctionRequest = emptyRequest(["solid", "cover"]);

export function measuredPartitionWitnesses(
	_sourceSha256: string,
): Array<{ label: string; point: [number, number, number]; sourceRegions: string[]; expectedRegion: string }> {
	return [];
}

export function measuredOwnedPatch(
	_joint: "J2" | "J6",
	_siteType: "overlap" | "false-air" | "other-interior" = "overlap",
): JunctionRequest {
	return emptyRequest(["solid", "cover"]);
}

export const measuredJunctionPresets: Array<{ id: string; label: string; request: JunctionRequest }> = [];
