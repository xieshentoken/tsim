import type { CadExportFormat } from "../../shared/cad-export.ts";
import type { PairedReplacementSelection } from "../../../engine/cad/paired-replacement.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";

export interface CadExportSource {
	projectDir: string;
	file: string;
	sha256: string;
	name: string;
	format: CadExportFormat;
	exactStandaloneSolid?: true;
	pair?: PairedReplacementSelection;
	diagnostic?: boolean;
	pendingPatches?: string[];
	positiveGapPointsMm?: number[][];
}

export function cadGapPoints(spec: SimulationSpec | undefined, sha256: string) {
	const refinement = spec?.mesh.cadBoundaryRefinement;
	return refinement?.sourceSha256 === sha256 ? refinement.partitionWitnesses?.filter(w => !w.sourceRegions.length)
		.map(w => w.point.map(m => m * 1_000)) : undefined;
}
