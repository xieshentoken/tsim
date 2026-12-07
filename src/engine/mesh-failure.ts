import type { MeshCheckEvidence } from "./foam/mesh-check-evidence.ts";
import { UnsupportedError } from "./templates/blockmesh.ts";
import type { MeshPartitionEvidence } from "./cad/mesh-partition-evidence.ts";
import type { GmshFailureEvidence } from "./cad/gmsh-failure.ts";

export interface RectilinearRegion {
	region: string;
	cadName: string;
	bodyIndices: number[];
	boundsMm: { min: [number, number, number]; max: [number, number, number] };
}

export class RectilinearGeometryError extends UnsupportedError {
	readonly regions: RectilinearRegion[];
	constructor(regions: RectilinearRegion[]) {
		super(`The rectilinear mesher needs box-shaped bodies; these have curved or slanted faces: ${regions.map(row => row.cadName).join(", ")}.`);
		this.regions = regions;
	}
}

export interface MeshFailureEvidence {
	phase: string;
	sourceShell?: import("./cad/source-shell-evidence.ts").SourceShellEvidence;
	ownedPatches?: import("./cad/owned-patch-evidence.ts").OwnedPatchEvidence;
	message: string;
	sourceSha256?: string;
	caseDirectory?: string;
	rectilinearRegions?: RectilinearRegion[];
	meshPartition?: MeshPartitionEvidence;
	gmsh?: GmshFailureEvidence;
	checks?: MeshCheckEvidence;
}
