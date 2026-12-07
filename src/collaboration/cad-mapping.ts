import { Type, type Static } from "typebox";
import type { Side as FaceSide } from "../engine/templates/blockmesh.ts";
import { Side } from "../spec/schema.ts";
import { strictObject } from "./contracts.ts";

const cadName = Type.String({ minLength: 1, maxLength: 240 });
const materialId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-z][a-zA-Z0-9_]*$" });

/** Selections made in ThermalSim against the inspected inventory of one candidate. */
export const cadMapping = strictObject({
	bodies: Type.Array(strictObject({ cadName, materialId }), { minItems: 1, maxItems: 8 }),
	boundaries: Type.Array(strictObject({ cadName, side: Side, temperatureC: Type.Number({ exclusiveMinimum: -273.15 }) }), { minItems: 1, maxItems: 48 }),
	heatSources: Type.Array(strictObject({ cadName, powerW: Type.Number({ exclusiveMinimum: 0 }) }), { maxItems: 8 }),
	interfaces: Type.Array(strictObject({ between: Type.Tuple([cadName, cadName]) }), { maxItems: 28 }),
});

export type CadMapping = Static<typeof cadMapping>;

const axes = [0, 1, 2];
const sides: [FaceSide, FaceSide][] = [["xMin", "xMax"], ["yMin", "yMax"], ["zMin", "zMax"]];

/** Contact inventory for rectangular solid bounds already checked against CAD volume. */
export function cadContacts(bodies: readonly { cadName: string; minMm: readonly number[]; maxMm: readonly number[] }[]) {
	// Use the rectilinear grid's coordinate merge tolerance, in mm.
	const tolerance = 1e-9 * Math.max(...axes.map(axis =>
		Math.max(...bodies.map(body => body.maxMm[axis])) - Math.min(...bodies.map(body => body.minMm[axis]))));
	const pairs: [string, string][] = [];
	const faces: { cadName: string; side: FaceSide }[] = [];
	for (const [index, a] of bodies.entries()) {
		for (const b of bodies.slice(index + 1)) {
			const shared = axes.map(axis => Math.min(a.maxMm[axis], b.maxMm[axis]) - Math.max(a.minMm[axis], b.minMm[axis]));
			if (shared.every(length => length > tolerance)) throw new Error(`'${a.cadName}' and '${b.cadName}' overlap.`);
			for (const axis of axes) {
				if (!shared.every((length, dimension) => dimension === axis || length > tolerance)) continue;
				const aBeforeB = Math.abs(a.maxMm[axis] - b.minMm[axis]) <= tolerance;
				const bBeforeA = Math.abs(b.maxMm[axis] - a.minMm[axis]) <= tolerance;
				if (!aBeforeB && !bBeforeA) continue;
				pairs.push([a.cadName, b.cadName]);
				faces.push({ cadName: a.cadName, side: sides[axis][aBeforeB ? 1 : 0] }, { cadName: b.cadName, side: sides[axis][aBeforeB ? 0 : 1] });
			}
		}
	}
	return { pairs, faces };
}
