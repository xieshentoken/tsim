/** Total surface power is a different physical input from body heat or heat-flux density. */
import type { SimulationSpec } from "../spec/schema.ts";
import type { MeshPlan } from "./templates/blockmesh.ts";
import { UnsupportedError } from "./templates/blockmesh.ts";
import { patchCondition } from "./templates/patches.ts";

export interface SurfacePowerEvidence {
	boundaryId: string;
	region: string;
	patch: string;
	powerW: number;
	areaM2?: number;
	fluxWPerM2?: number;
	cadAreaM2?: number;
	areaSource: "resolved mesh" | "parametric geometry" | "pending mesh";
}

/** Also guard direct engine callers, which may not have visited the agent's schema gate. */
export function assertBodyHeatSources(spec: SimulationSpec): void {
	for (const source of spec.heatSources) {
		const unknown = Object.keys(source).filter(key => !["id", "body", "powerW", "profile"].includes(key));
		if (unknown.length) throw new UnsupportedError(`Heat source '${source.id}' has unsupported fields: ${unknown.join(", ")}. Body power is distributed throughout its volume; use a surfacePower boundary with where for surface heating.`);
	}
}

/** Exact areas for simple named surfaces; never approximate a CAD face by its bounding box. */
export function parametricSurfaceAreaM2(spec: SimulationSpec, patch: string): number | undefined {
	const g = spec.geometry;
	if (g.kind === "layeredStack") {
		if (patch === "bottom" || patch === "top") return g.footprintMm.x * g.footprintMm.y * 1e-6;
		if (patch === "sides" && g.layers.length === 1) return 2 * (g.footprintMm.x + g.footprintMm.y) * g.layers[0].thicknessMm * 1e-6;
	}
	if (g.kind === "plateInChannel" && patch === "plateBottom") return g.plate.lengthMm * g.widthMm * 1e-6;
	return undefined;
}

/**
 * One Q belongs to one resolved solid patch. A shared name across regions would apply Q
 * repeatedly in OpenFOAM, so refuse it instead of guessing a distribution.
 */
export function surfacePowerEvidence(
	spec: SimulationSpec,
	plan: Pick<MeshPlan, "regions">,
	areaOf?: (region: string, patch: string) => number | undefined,
): SurfacePowerEvidence[] {
	return spec.boundaries.filter(b => b.condition.kind === "surfacePower").map(b => {
		const targets = plan.regions.flatMap(r => r.patches.filter(p => patchCondition(spec, p) === b.condition).map(p => ({ region: r, patch: p })));
		if (targets.length !== 1 || targets[0].region.kind !== "solid") {
			throw new UnsupportedError(`Surface power '${b.id}' must resolve to exactly one solid-region patch; found ${targets.length}${targets.some(t => t.region.kind !== "solid") ? " including fluid" : ""}. Split the selection and explicitly allocate the total power, or select an exposed solid face.`);
		}
		const { region, patch } = targets[0];
		const measured = areaOf?.(region.name, patch);
		const areaM2 = measured ?? parametricSurfaceAreaM2(spec, patch);
		if (areaM2 !== undefined && (!Number.isFinite(areaM2) || areaM2 <= 0)) throw new UnsupportedError(`Surface power '${b.id}' has no finite positive selected area.`);
		const powerW = (b.condition as { powerW: number }).powerW;
		return { boundaryId: b.id, region: region.name, patch, powerW, areaM2, fluxWPerM2: areaM2 === undefined ? undefined : powerW / areaM2,
			areaSource: measured !== undefined ? "resolved mesh" : areaM2 !== undefined ? "parametric geometry" : "pending mesh" };
	});
}

/** Resolve known surfaces for analytical references; unknown geometry remains explicitly unsupported. */
export function surfacePowerAsFlux(spec: SimulationSpec, areaOf: (patch: string) => number | undefined = p => parametricSurfaceAreaM2(spec, p)): SimulationSpec | undefined {
	let unresolved = false;
	const boundaries = spec.boundaries.map(b => {
		if (b.condition.kind !== "surfacePower") return b;
		const patch = spec.geometry.kind === "cad" || b.where.kind !== "faceGroup" ? b.id : b.where.id;
		const area = areaOf(patch);
		if (area === undefined || !Number.isFinite(area) || area <= 0) { unresolved = true; return b; }
		return { ...b, condition: { kind: "heatFlux" as const, wPerM2: b.condition.powerW / area } };
	});
	return unresolved ? undefined : { ...spec, boundaries };
}
