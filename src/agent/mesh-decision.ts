/** Validate custom choices at the tool boundary, independently of renderer controls. */
import { extrudedEstimate, memoryGB, recommendedCores } from "../engine/estimate.ts";
import type { MeshOptionsReport, MeshScheme } from "../engine/types.ts";

export function customMeshChoice(report: MeshOptionsReport, input: { scheme: MeshScheme; cellSizeMm: number; layers?: number }) {
	if (!report.extruded || !["extruded", "extrudedHex"].includes(input.scheme) || !report.options.some(o => o.available && o.scheme === input.scheme)) throw new Error("This geometry does not offer the requested custom meshing scheme.");
	if (!Number.isFinite(input.cellSizeMm) || input.cellSizeMm <= 0 || typeof input.layers !== "number" || !Number.isInteger(input.layers) || input.layers < 4 || input.layers > 60) throw new Error("Custom mesh requires a finite positive cell size and 4–60 whole layers.");
	const cells = extrudedEstimate(report.extruded, input.cellSizeMm / 1000, input.layers, input.scheme === "extrudedHex").total;
	const cores = recommendedCores(cells, report.timing.speedup.length);
	const memory = memoryGB(cells, cores);
	if (!Number.isFinite(cells) || cells <= 0 || !Number.isFinite(memory) || memory > report.memoryBudgetGB) throw new Error("Custom mesh exceeds the solver memory budget. Diagnose alternatives before choosing again.");
	return { cells, cores, memoryGB: memory };
}
