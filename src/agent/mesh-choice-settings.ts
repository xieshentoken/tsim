/** Shared by chat and the local guided workflow: selecting an option writes these exact engine parameters. */
import type { SimulationSpec } from "../spec/schema.ts";
import type { MeshOption } from "../engine/types.ts";
import type { SpecChange } from "./project-state.ts";

export function meshOptionChanges(spec: SimulationSpec, option: MeshOption, cloudMesh = false): SpecChange[] {
	if (!option.available || (cloudMesh ? option.scheme !== "rectilinear" : !option.fits) || !Number.isSafeInteger(option.cells) || option.cells < 1 ||
		!Number.isSafeInteger(option.cores) || option.cores < 1) throw new Error("Choose an available mesh within the resource budget.");
	const rationale = `The user chose '${option.label}' in the mesh options.`;
	const set = (path: string, value: unknown): SpecChange => ({ path, value, source: "user", rationale });
	return [set("/mesh/mesher", option.scheme), set("/mesh/resolution", option.level),
		set("/mesh/cellSizeMm", option.cellSizeMm), set("/mesh/layers", option.scheme === "extruded" || option.scheme === "extrudedHex" ? option.layers : undefined),
		set("/execution", { cores: option.cores }),
		...(option.cells > spec.mesh.maxCells ? [set("/mesh/maxCells", Math.ceil(option.cells * 1.3 / 1000) * 1000)] : [])];
}
