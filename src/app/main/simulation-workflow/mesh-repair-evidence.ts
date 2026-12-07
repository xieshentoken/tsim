import type { SimulationSpec } from "../../../spec/schema.ts";
import { generatedMeshDomain } from "../../../engine/foam/mesh-check-evidence.ts";
import type { MeshReport } from "../../../engine/types.ts";
import type { MeshRepairComparison, MeshRepairPreview, MeshRepairProposal } from "../../shared/case-preparation.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";

const supportedSets = new Set(["lowQualityTetFaces", "smallDeterminantCells", "skewFaces", "nonOrthoFaces", "zeroVolumeCells", "zeroAreaFaces", "concaveCells", "concaveFaces"]);
const tuple = (values: number[]) => values as [number, number, number];

/** A bounded native bad set supports a sizing experiment, never a claim that sizing fixes CAD. */
export function qualitySizingProposal(spec: SimulationSpec, result: SimulationExecutionReceipt):
	{ sizing: NonNullable<MeshRepairProposal["sizing"]>; preview: MeshRepairPreview } | undefined {
	if (spec.geometry.kind !== "cad" || spec.mesh.mesher !== "gmsh" || result.meshFailure?.phase !== "mesh-check" ||
		!result.mesh?.quality || result.mesh.quality.passed || !result.meshFailure.checks) return;
	const failed = result.mesh.quality.regions.filter(region => region.status === "failed");
	if (!failed.length || failed.length > 6 || result.mesh.quality.regions.some(region => region.status === "incomplete")) return;
	if (spec.interfaces.some(item => !result.mesh?.conformalInterfaces?.some(link => link.faces > 0 &&
		item.between.every(name => link.regions.includes(name))))) return;
	const zones: NonNullable<SimulationSpec["mesh"]["refinementZones"]> = [];
	const targets: MeshRepairPreview["targets"] = [];
	const parameters: MeshRepairPreview["parameters"] = [];
	for (const region of failed) {
		const evidence = result.meshFailure.checks.regions.find(row => row.name === region.name);
		const body = spec.geometry.bodies.find(row => row.id === region.name && row.role !== "ignore");
		const set = evidence?.sets.find(row => supportedSets.has(row.name) && row.count > 0 && row.geometry &&
			row.geometry.boundsMm.min.every((min, i) => Number.isFinite(min) && Number.isFinite(row.geometry!.boundsMm.max[i]) && min <= row.geometry!.boundsMm.max[i]));
		if (!evidence || !set?.geometry) return;
		if (body) {
			if (evidence.sourceCadPattern !== body.cadName) return;
		} else {
			const generated = generatedMeshDomain(spec, region.name);
			if (!generated || evidence.generatedDomain !== generated || !result.mesh.regions.some(r => r.name === region.name && r.kind === "fluid")) return;
		}
		const bounds = set.geometry.boundsMm;
		const extent = Math.max(...bounds.max.map((max, i) => max - bounds.min[i]));
		if (!(extent > 1e-6)) return;
		const size = Math.min(extent / 4, spec.mesh.cellSizeMm ? spec.mesh.cellSizeMm / 2 : Infinity);
		if (!(size >= 1e-4) || !Number.isFinite(size)) return;
		const id = `repair_${region.name}`;
		if (spec.mesh.refinementZones?.some(zone => zone.id === id)) return;
		zones.push({ id, minMm: tuple(bounds.min.map(min => min - size)), maxMm: tuple(bounds.max.map(max => max + size)),
			cellSizeMm: size, reason: `Native checkMesh ${set.name}: ${set.count} ${set.kind}(s) in ${region.name}; one reviewed retry` });
		targets.push({ region: region.name, ...(body && { cadName: body.cadName }), setName: set.name, kind: set.kind, count: set.count, boundsMm: bounds });
		parameters.push({ path: `/mesh/refinementZones/${id}/cellSizeMm`, to: size, min: size / 2, max: size * 2, unit: "mm" });
	}
	if ((spec.mesh.refinementZones?.length ?? 0) + zones.length > 20) return;
	return { sizing: { zones }, preview: { targets, parameters, resourceCheck: "required-before-generation", originalRetained: true } };
}

export function meshSnapshot(mesh?: MeshReport): MeshRepairComparison["before"] {
	if (!mesh) return;
	const { cells, regions, quality, conformalInterfaces, checkMeshPassed, problems } = mesh;
	return structuredClone({ cells, regions, quality, conformalInterfaces, checkMeshPassed, problems });
}
