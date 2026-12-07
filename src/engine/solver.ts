/**
 * Which solver a spec needs. OpenFOAM: heat transfer with fluids (and solid-only heat
 * conduction it was validated on). CalculiX: warpage and stress (a `mechanics` block) of solids
 * with film coefficients, and the lid stack alone, which is solid-only. Coupled: warpage and
 * stress with a fluid region, of CAD parts, or with `mechanics.temperatures: 'openfoam'`:
 * OpenFOAM first, then CalculiX at the mapped solid temperatures.
 */
import { bodiesOf } from "../spec/bodies.ts";
import type { SimulationSpec } from "../spec/schema.ts";

export type SolverKind = "openfoam" | "calculix" | "coupled";

export const hasFluidRegion = (spec: Pick<SimulationSpec, "geometry" | "fluidDomain">) =>
	spec.fluidDomain !== undefined || bodiesOf(spec.geometry).some((b) => b.role === "fluid");

export function solverFor(spec: Pick<SimulationSpec, "geometry" | "mechanics" | "fluidDomain">): SolverKind {
	const fluid = hasFluidRegion(spec);
	// CAD parts: CalculiX uses OpenFOAM's solid mesh, so OpenFOAM always solves the temperatures first.
	if (spec.mechanics) return fluid || spec.mechanics.temperatures === "openfoam" || spec.geometry.kind === "cad" ? "coupled" : "calculix";
	if (spec.geometry.kind === "lidStack" && !fluid) return "calculix";
	return "openfoam";
}
