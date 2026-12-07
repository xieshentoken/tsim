/** Resolve total-power areas on the actual mesh at time zero, without advancing the solver. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SimulationSpec } from "../spec/schema.ts";
import type { MeshPlan } from "./templates/blockmesh.ts";
import { UnsupportedError } from "./templates/blockmesh.ts";
import { dictionary, type FoamDict } from "./foam/dict.ts";
import { readDat } from "./results.ts";
import { shellQuote, type RuntimeAdapter } from "./runtime.ts";
import { surfacePowerEvidence, type SurfacePowerEvidence } from "./surface-power.ts";

export async function reviewSurfacePowerOnMesh(
	caseDir: string, spec: SimulationSpec, plan: Pick<MeshPlan, "regions" | "cadPatchAreasM2">,
	runtime: RuntimeAdapter, signal?: AbortSignal,
): Promise<SurfacePowerEvidence[]> {
	const loads = surfacePowerEvidence(spec, plan);
	if (!loads.length) return [];
	const areas = new Map<string, number>();
	const bounded = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
	for (const region of new Set(loads.map(load => load.region))) {
		bounded.throwIfAborted();
		const functions: FoamDict = {};
		const selected = loads.filter(load => load.region === region);
		for (const load of selected) functions[`surfacePowerArea_${load.patch}`] = {
			type: "surfaceFieldValue", libs: ["fieldFunctionObjects"], region,
			writeControl: "timeStep", writeInterval: 1, log: "false", writeFields: "false",
			regionType: "patch", name: load.patch, operation: "areaAverage", fields: ["T"],
		};
		const file = `surface-power-review-${region}`;
		writeFileSync(join(caseDir, "system", file), dictionary("system", file, { functions }));
		const result = await runtime.run(`postProcess -region ${shellQuote(region)} -dict ${shellQuote(`system/${file}`)} -time 0`, {
			cwd: caseDir, logFile: join(caseDir, `log.${file}`), signal: bounded,
		});
		if (result.code !== 0) throw new UnsupportedError(`Surface-power area review failed for '${region}': ${result.output.slice(-1800)}`);
		for (const load of selected) {
			const area = Number(readDat(caseDir, region, `surfacePowerArea_${load.patch}`)?.header.Area);
			if (!Number.isFinite(area) || area <= 0) throw new UnsupportedError(`Surface power '${load.boundaryId}' has no measured positive mesh area; inspect log.${file}.`);
			areas.set(`${region}/${load.patch}`, area);
		}
	}
	const evidence = surfacePowerEvidence(spec, plan, (region, patch) => areas.get(`${region}/${patch}`));
	for (const row of evidence) {
		const boundary = spec.boundaries.find(b => b.id === row.boundaryId);
		if (boundary?.where.kind !== "cadPatch") continue;
		const expected = plan.cadPatchAreasM2?.[row.boundaryId];
		if (!Number.isFinite(expected) || !expected || expected <= 0 || row.areaM2 === undefined) {
			throw new UnsupportedError(`Surface power '${row.boundaryId}' has no CAD and mesh area comparison.`);
		}
		if (Math.abs(row.areaM2 - expected) > Math.max(1e-10, expected * 1e-5)) {
			throw new UnsupportedError(`Heating patch '${row.boundaryId}' has ${row.areaM2 * 1e6} mm² on the mesh and ${expected * 1e6} mm² in the CAD preview.`);
		}
		row.cadAreaM2 = expected;
	}
	writeFileSync(join(caseDir, "surface-power.json"), JSON.stringify(evidence, null, 2) + "\n");
	return evidence;
}
