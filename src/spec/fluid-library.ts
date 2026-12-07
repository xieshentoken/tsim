/** Built-in fluid entries share the solver's reference-state properties. */
import { PRESETS, fluidMaterialProperties } from "./fluid-properties.ts";
import type { FluidMaterial } from "./fluid-schema.ts";

export const FLUID_LIBRARY = Object.entries(PRESETS).map(([preset, p]) => ({
	id: preset,
	material: { kind: "fluid", name: p!.label, preset } as FluidMaterial,
	note: preset === "air" ? "Ideal-gas air; constant heat capacity and transport properties at 25 °C." : "Typical constant properties at 25 °C. Glycol concentrations are volume %. Check against the supplier's data for your operating range.",
}));

export function lookupFluid(query: string) {
	const q = query.trim().toLowerCase();
	return FLUID_LIBRARY.filter(e => !q || e.id.toLowerCase().includes(q) || e.material.name.toLowerCase().includes(q) || /^(fluid|coolant|liquid)s?$/.test(q));
}

/** Only liquids can become custom liquid entries; preserve the air equation of state. */
export function customFluidFrom(m: FluidMaterial): FluidMaterial {
	if (m.preset === "air" || m.preset === "custom") return structuredClone(m);
	const p = fluidMaterialProperties(m);
	return { kind: "fluid", name: m.name, preset: "custom", custom: { densityKgPerM3: p.rho, specificHeatJPerKgK: p.cp, conductivityWPerMK: p.k, viscosityPaS: p.mu } };
}
