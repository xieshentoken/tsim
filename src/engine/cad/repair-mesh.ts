import type { MeshReport } from "../types.ts";

export interface CadRepairMeshRequirements {
	expectedInterfaces: Array<[string, string]>;
	separatedRegions?: string[];
}

/** Every new case must satisfy the adopted repair's contact decision. */
export function repairedMeshProblems(mesh: MeshReport, requirements: CadRepairMeshRequirements): string[] {
	const { expectedInterfaces, separatedRegions } = requirements;
	const problems: string[] = [];
	for (const [a, b] of expectedInterfaces) {
		if (!mesh.conformalInterfaces?.some(link => link.faces > 0 && link.regions.includes(a) && link.regions.includes(b))) {
			problems.push(`The mesh has no verified conformal interface between ${a} and ${b}.`);
		}
	}
	if (separatedRegions) {
		const actual = mesh.quality?.regions.map(region => region.name) ?? [];
		const matches = actual.length === separatedRegions.length && new Set(actual).size === actual.length &&
			actual.every(region => separatedRegions.includes(region));
		if (!matches || !mesh.conformalInterfaces || mesh.conformalInterfaces.length) {
			problems.push("The checked regions no longer match the approved zero-shared-faces mesh.");
		}
	}
	return problems;
}
