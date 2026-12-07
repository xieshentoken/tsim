/**
 * Patch naming. Parametric shapes name their patches after their fixed faces
 * ("bottom", "inlet"); CAD cases name each patch after the boundary's id, and
 * outer faces no boundary claims go to EXTERIOR (an insulated wall).
 */
import type { Condition, SimulationSpec } from "../../spec/schema.ts";

export type PatchType = "patch" | "wall" | "symmetry" | "empty";

export const EXTERIOR = "exterior";

export function patchCondition(spec: SimulationSpec, patch: string): Condition | undefined {
	// Enclosure faces around a parametric shape are named after their boundary, as for CAD.
	const b =
		spec.geometry.kind === "cad"
			? spec.boundaries.find((x) => x.id === patch)
			: spec.boundaries.find((x) => (x.where.kind === "faceGroup" && x.where.id === patch) || (x.where.kind === "domainFace" && x.id === patch));
	return b?.condition;
}

/** Constraint and flow conditions need a matching mesh patch type. */
export function patchTypeFor(c: Condition | undefined): PatchType {
	switch (c?.kind) {
		case "symmetry":
			return "symmetry";
		case "inlet":
		case "outlet":
		case "opening":
			return "patch";
		default:
			return "wall";
	}
}
