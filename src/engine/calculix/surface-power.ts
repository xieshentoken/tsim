import type { SimulationSpec } from "../../spec/schema.ts";
import { UnsupportedError } from "../templates/blockmesh.ts";
import type { SurfacePowerEvidence } from "../surface-power.ts";
import type { HexMesh } from "./mesh.ts";

/** Sum all selected exterior faces once; splitting the mesh must not multiply total power. */
export function calculixSurfacePower(spec: SimulationSpec, mesh: HexMesh): { spec: SimulationSpec; evidence: SurfacePowerEvidence[] } {
	const evidence: SurfacePowerEvidence[] = [];
	const boundaries = spec.boundaries.map(b => {
		if (b.condition.kind !== "surfacePower") return b;
		if (b.where.kind !== "faceGroup") throw new UnsupportedError(`Surface power '${b.id}' must select a named solid face for CalculiX.`);
		const group = b.where.id;
		const faces = mesh.exterior.filter(face => face.group === group);
		const areaM2 = faces.reduce((sum, face) => sum + face.areaMm2, 0) * 1e-6;
		if (!Number.isFinite(areaM2) || areaM2 <= 0) throw new UnsupportedError(`Surface power '${b.id}' has no finite positive selected mesh area.`);
		const fluxWPerM2 = b.condition.powerW / areaM2;
		const regions = [...new Set(faces.map(face => mesh.parts[mesh.elementPart[face.elem - 1]]))];
		evidence.push({ boundaryId: b.id, region: regions.join(", "), patch: group, powerW: b.condition.powerW, areaM2, fluxWPerM2, areaSource: "resolved mesh" });
		return { ...b, condition: { kind: "heatFlux" as const, wPerM2: fluxWPerM2 } };
	});
	return { spec: { ...spec, boundaries }, evidence };
}
