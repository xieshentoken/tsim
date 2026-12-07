import type { ThermalDomainFace } from "../../../engine/cad/thermal-domain-preview.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
/** Only native openings of this fluid can be remapped; assigned walls/loads stay protected. */
export function portFaceCandidates(faces: ThermalDomainFace[], port: ThermalDomainFace, spec?: SimulationSpec): ThermalDomainFace[] {
	return faces.filter(face => {
		if (face.id === port.id || face.regionId !== port.regionId || face.role === "interface") return false;
		if (face.role === "inlet" || face.role === "outlet") return face.role !== port.role;
		if (!face.selector || !["port", "domainFace"].includes(face.selector.kind)) return false;
		const selector = JSON.stringify(face.selector);
		if (spec?.boundaries.some(row => JSON.stringify(row.where) === selector)) return false;
		if (spec?.heatSources.some(row => "where" in row && JSON.stringify(row.where) === selector)) return false;
		return true;
	});
}
