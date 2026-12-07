import type { FluidMaterial } from "./fluid-schema.ts";

export interface FluidProps {
	/** Density at the reference state, kg/m³ */
	rho: number;
	cp: number;
	mu: number;
	k: number;
	molWeight: number;
	idealGas: boolean;
}

export const PRESETS: Partial<Record<FluidMaterial["preset"], FluidProps & { label: string }>> = {
	// Air: ideal gas, so density follows temperature (needed for natural convection).
	air: { label: "Air", rho: 1.184, cp: 1007, mu: 1.849e-5, k: 0.02551, molWeight: 28.96, idealGas: true },
	water: { label: "Water", rho: 997.0, cp: 4181, mu: 8.9e-4, k: 0.607, molWeight: 18.02, idealGas: false },
	// Inhibited glycol coolants, % by volume in water: typical values at 25 °C from manufacturers'
	// tables (ethylene glycol: DOWTHERM SR-1; propylene glycol: DOWFROST), about ±5 %. Viscosity
	// changes about 2 % per kelvin, so validation warns when the inlet is far from 25 °C.
	ethyleneGlycol30: { label: "Ethylene glycol 30 % (vol.)", rho: 1040, cp: 3650, mu: 2.1e-3, k: 0.46, molWeight: 24.6, idealGas: false },
	ethyleneGlycol50: { label: "Ethylene glycol 50 % (vol.)", rho: 1068, cp: 3300, mu: 3.6e-3, k: 0.39, molWeight: 29.5, idealGas: false },
	propyleneGlycol30: { label: "Propylene glycol 30 % (vol.)", rho: 1027, cp: 3850, mu: 2.6e-3, k: 0.45, molWeight: 24.9, idealGas: false },
	propyleneGlycol50: { label: "Propylene glycol 50 % (vol.)", rho: 1041, cp: 3560, mu: 5.8e-3, k: 0.36, molWeight: 30.6, idealGas: false },
};

