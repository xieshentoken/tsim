/** Bodies and named faces for every geometry kind, so validation and templates share one view. */
import { lidLayout } from "./lidstack.ts";
import type { Geometry } from "./schema.ts";

export interface BodyInfo {
	id: string;
	role: "solid" | "fluid";
	material: string;
}

export function bodiesOf(g: Geometry): BodyInfo[] {
	switch (g.kind) {
		case "cad":
			return g.bodies.flatMap((b) => (b.role === "ignore" ? [] : [{ id: b.id, role: b.role, material: b.material }]));
		case "layeredStack":
			return g.layers.map((l) => ({ id: l.id, role: "solid" as const, material: l.material }));
		case "plateInChannel":
			return [
				{ id: g.plate.id, role: "solid", material: g.plate.material },
				{ id: g.fluid.id, role: "fluid", material: g.fluid.material },
			];
		case "lidStack":
			return lidLayout(g).parts.map(([id, material]) => ({ id, role: "solid" as const, material }));
	}
}

/**
 * Fixed face names of the parametric shapes. undefined for CAD, whose face
 * groups are picked by the user in the viewer and resolved by the engine.
 */
export function faceGroupsOf(g: Geometry): readonly string[] | undefined {
	switch (g.kind) {
		case "cad":
			return undefined;
		case "layeredStack":
			return ["bottom", "top", "sides"];
		case "plateInChannel":
			return ["inlet", "outlet", "channelTop", "floorUpstream", "floorDownstream", "plateBottom", "plateEnds"];
		case "lidStack":
			return lidLayout(g).groups;
	}
}
