/** Optional per-run residual gate, used alongside the normal temperature settling criteria. */
import type { CaseMeta } from "./analysis.ts";
import { latestResiduals, type DatTable } from "./results.ts";

export interface RunStartOptions {
	/** Require all monitored energy and flow fields, across every region, below this value. */
	maxFieldResidual?: number;
}

export function validateRunStartOptions(options: RunStartOptions): void {
	if (options.maxFieldResidual !== undefined && (!Number.isFinite(options.maxFieldResidual) || options.maxFieldResidual <= 0 || options.maxFieldResidual > 1))
		throw new Error("The per-run maximum field residual must be positive and at most 1.");
}

/** Only the native 3D cover-plate contract requires all three velocity components.
 * Empty patches identify true 2D cases, which may legitimately omit a component. */
export function plannedResidualFields(meta: CaseMeta, region: string): string[] {
	const fluid = meta.plan.regions.find(r => r.name === region)?.kind === "fluid";
	if (fluid && meta.spec.geometry.kind === "cad" && meta.spec.fluidDomain?.kind === "coverPlate" &&
		!Object.values(meta.plan.patchTypes).includes("empty"))
		return ["Ux", "Uy", "Uz", "p_rgh", "h", ...(meta.turbulent ? ["k", "omega"] : [])];
	return ["h"];
}

/** Missing fields/regions or partial latest iterations cannot satisfy a strict launch contract. */
export function fullIterationResidualsPassed(expectedRegions: string[], monitors: Array<{ region: string; table?: DatTable; requiredFields?: readonly string[] }>, maximum: number): boolean {
	if (!expectedRegions.length || monitors.length !== expectedRegions.length || new Set(monitors.map(m => m.region)).size !== expectedRegions.length ||
		expectedRegions.some(region => !monitors.some(m => m.region === region))) return false;
	let iteration: number | undefined;
	for (const { table, requiredFields = ["h"] } of monitors) {
		const last = table?.rows.at(-1), time = Number(last?.[0]);
		if (!last || !Number.isFinite(time) || time <= 0 || iteration !== undefined && time !== iteration) return false;
		iteration = time;
		const fields = latestResiduals(table);
		if (requiredFields.some(field => !(field in fields)) || Object.values(fields).some(value => !Number.isFinite(value) || value < 0 || value > maximum)) return false;
	}
	return true;
}
