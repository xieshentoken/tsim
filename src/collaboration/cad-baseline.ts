import { Value } from "typebox/value";
import { Execution, Mesh, type Assumption, type SimulationSpec } from "../spec/schema.ts";
import { CollaborationError, type FingerprintBasis } from "./contracts.ts";
import { hashBasis } from "./service.ts";
import { object } from "./validation/targets.ts";

export function cadAdoptionMesh(): SimulationSpec["mesh"] {
	return { mesher: "auto", resolution: "coarse", maxCells: 100_000, boundaryLayers: false };
}

export function cadAdoptionMeshBudget(): Assumption {
	return { path: "/mesh/maxCells", source: "default", rationale: "The initial mesh budget is 100,000 cells." };
}

/** Undo only edits the native mesh chooser can make, for comparison with the durable adoption hash. */
export function reconstructedCadAdoptionBasis(current: FingerprintBasis): FingerprintBasis {
	const { mesh, execution, assumptions, ...draft } = current.draft;
	const defaults = cadAdoptionMesh();
	const assumption = cadAdoptionMeshBudget();
	if (object(draft.geometry)?.kind !== "cad" || !Value.Check(Mesh, mesh) || !Value.Check(Execution, execution) ||
		Object.keys(execution).length !== 1 || mesh.maxCells < defaults.maxCells || !Array.isArray(assumptions)) {
		throw new CollaborationError("REVISION_CONFLICT");
	}
	const { mesher: _mesher, resolution: _resolution, maxCells: _maxCells, cellSizeMm: _cellSize, layers: _layers, ...rest } = mesh;
	const preMeshAssumptions = [...assumptions];
	if (mesh.maxCells > defaults.maxCells) {
		if (mesh.maxCells % 1000 !== 0 || assumptions.some(value => object(value)?.path === assumption.path)) {
			throw new CollaborationError("REVISION_CONFLICT");
		}
		// Adoption records physics and initial temperature before the budget and retained material assumptions.
		preMeshAssumptions.splice(2, 0, assumption);
	}
	return { ...current, draft: { ...draft, mesh: { ...defaults, ...rest }, assumptions: preMeshAssumptions } };
}

export function assertContinuationBasis(current: FingerprintBasis, expected: string, allowCadCorrection: boolean): void {
	if (hashBasis(current) === expected) return;
	if (allowCadCorrection && hashBasis(reconstructedCadAdoptionBasis(current)) === expected) return;
	throw new CollaborationError("REVISION_CONFLICT");
}
