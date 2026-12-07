/**
 * Material data → thermophysicalProperties.
 *
 * Fluid presets are constant-property values at about 25 °C and 1 atm. Presets
 * without reviewed data are refused rather than guessed. molWeight only matters
 * for air (ideal gas); for liquids it is the mixture's, for completeness.
 */
import { num, type FoamDict } from "../foam/dict.ts";
import { kNominal, kPolynomial } from "../../spec/tables.ts";
import type { FluidMaterial, SolidMaterial } from "../../spec/schema.ts";
import { UnsupportedError } from "./blockmesh.ts";
import { principalAxes, type V3 } from "../../spec/anisotropy.ts";

export { PRESETS, PRESET_TEMPERATURE_C, fluidMaterialProperties as fluidProps } from "../../spec/fluid-properties.ts";
export type { FluidProps } from "../../spec/fluid-presets.ts";
import { fluidMaterialProperties as fluidProps, fluidCurvePolynomial, fluidTemperatureIssues } from "../../spec/fluid-properties.ts";
import type { FluidProps } from "../../spec/fluid-presets.ts";

export const prandtl = (p: FluidProps) => (p.mu * p.cp) / p.k;

export function fluidThermo(m: FluidMaterial): FoamDict {
	const issues = fluidTemperatureIssues(m);
	if (issues.some(i => i.level === "error")) throw new UnsupportedError(issues.map(i => `${i.field}: ${i.message}`).join(" "));
	if (m.temperatureDependent) {
		const data = m.temperatureDependent;
		const coeffs = (key: "densityKgPerM3" | "specificHeatJPerKgK" | "conductivityWPerMK" | "viscosityPaS") => `(${fluidCurvePolynomial(data[key], data.temperatureRangeC, { enthalpy: key === "specificHeatJPerKgK" }).coefficients.map(c => String(c)).join(" ")})`;
		return {
			thermoType: { type: "heRhoThermo", mixture: "pureMixture", transport: "polynomial", thermo: "hPolynomial", equationOfState: "icoPolynomial", specie: "specie", energy: "sensibleEnthalpy" },
			mixture: {
				specie: { molWeight: 100 },
				equationOfState: { "rhoCoeffs<8>": coeffs("densityKgPerM3") },
				thermodynamics: { Hf: 0, Sf: 0, Tref: data.temperatureRangeC[0] + 273.15, Href: 0, "CpCoeffs<8>": coeffs("specificHeatJPerKgK") },
				transport: { "muCoeffs<8>": coeffs("viscosityPaS"), "kappaCoeffs<8>": coeffs("conductivityWPerMK") },
			},
		};
	}
	const p = fluidProps(m);
	return {
		thermoType: {
			type: "heRhoThermo",
			mixture: "pureMixture",
			transport: "const",
			thermo: "hConst",
			equationOfState: p.idealGas ? "perfectGas" : "rhoConst",
			specie: "specie",
			energy: "sensibleEnthalpy",
		},
		mixture: {
			specie: { molWeight: p.molWeight },
			equationOfState: p.idealGas ? undefined : { rho: p.rho },
			thermodynamics: { Cp: p.cp, Hf: 0 },
			transport: { mu: p.mu, Pr: prandtl(p) },
		},
	};
}

/** One conductivity for isotropic materials (a k(T) table at 25 °C); anisotropic ones: use anisotropy.ts. */
export function solidConductivity(m: SolidMaterial): number {
	if (m.conductivity.kind === "isotropicTable") return kNominal(m.conductivity);
	if (m.conductivity.kind !== "isotropic") throw new UnsupportedError(`'${m.name}' has ${m.conductivity.kind} conductivity, which has no single value here.`);
	return m.conductivity.wPerMK;
}

/** Axis components without rounding noise (1e-17 → 0), for readable dictionaries. */
const clean = (x: number) => (Math.abs(x) < 1e-12 ? 0 : Number(x.toPrecision(12)));

/** `cp` replaces the material's specific heat (implicit coupling, steady runs only; see buildCase). */
export function solidThermo(m: SolidMaterial, cp = m.specificHeatJPerKgK, axis?: V3): FoamDict {
	const principal = principalAxes(m.conductivity, axis);
	if (principal) {
		// ESI's constAnIso: kappa holds the principal values along e1, e2 = e3 × e1, e3 of the region's
		// coordinate system (chtMultiRegion* rotate it into the model's axes per cell).
		return {
			thermoType: {
				type: "heSolidThermo",
				mixture: "pureMixture",
				transport: "constAnIso",
				thermo: "hConst",
				equationOfState: "rhoConst",
				specie: "specie",
				energy: "sensibleEnthalpy",
			},
			coordinateSystem: { type: "cartesian", origin: [0, 0, 0], rotation: { type: "axes", e1: principal.e1.map(clean), e3: principal.e3.map(clean) } },
			mixture: {
				specie: { molWeight: 50 },
				transport: { kappa: principal.k.map(clean) },
				thermodynamics: { Hf: 0, Cp: cp },
				equationOfState: { rho: m.densityKgPerM3 },
			},
		};
	}
	if (m.conductivity.kind === "isotropicTable") {
		// k(T): ESI's polynomial solid transport (8 coefficients in kelvin), compiled only with the
		// polynomial enthalpy; Cp as its constant term, constant density.
		const kappa = kPolynomial(m.name, m.conductivity.wPerMK);
		return {
			thermoType: {
				type: "heSolidThermo",
				mixture: "pureMixture",
				transport: "polynomial",
				thermo: "hPolynomial",
				equationOfState: "rhoConst",
				specie: "specie",
				energy: "sensibleEnthalpy",
			},
			mixture: {
				specie: { molWeight: 50 },
				transport: { "kappaCoeffs<8>": `(${kappa.map((c) => num(c)).join(" ")})` },
				thermodynamics: { Hf: 0, Sf: 0, "CpCoeffs<8>": `(${[cp, 0, 0, 0, 0, 0, 0, 0].map((c) => num(c)).join(" ")})` },
				equationOfState: { rho: m.densityKgPerM3 },
			},
		};
	}
	return {
		thermoType: {
			type: "heSolidThermo",
			mixture: "pureMixture",
			transport: "constIso",
			thermo: "hConst",
			equationOfState: "rhoConst",
			specie: "specie",
			energy: "sensibleEnthalpy",
		},
		mixture: {
			specie: { molWeight: 50 },
			transport: { kappa: solidConductivity(m) },
			thermodynamics: { Hf: 0, Cp: cp },
			equationOfState: { rho: m.densityKgPerM3 },
		},
	};
}
