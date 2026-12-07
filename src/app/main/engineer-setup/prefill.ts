import type { GeometryReport } from "../../../engine/types.ts";
import { cadNameMatches } from "../../../engine/cad/plan.ts";
import type { SimulationSpec } from "../../../spec/schema.ts";
import type { EngineerAssignment } from "../../shared/engineer-setup.ts";
import { inventory } from "./compile.ts";

/** Caller first proves the native draft validates and uses the identical STEP bytes. */
export function prefillNativeMaterials(spec: SimulationSpec, report: GeometryReport): EngineerAssignment[] {
	if (spec.geometry.kind !== "cad") return inventory(report);
	const geometry = spec.geometry;
	return inventory(report).map(a => {
		const matches = geometry.bodies.filter(body => cadNameMatches(body.cadName, a.cadName));
		if (matches.length !== 1) return a;
		const body = matches[0];
		if (body?.role === "ignore") return { ...a, status: "ignored" };
		const material = body && spec.materials[body.material];
		// A fluid is never silently converted to a conductive region based on its name.
		return body?.role === "solid" && material?.kind === "solid" ? { ...a, status: "assigned", material: structuredClone(material) } : a;
	});
}
