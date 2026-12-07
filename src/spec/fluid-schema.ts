/** Explicit liquid property curves. Property values use the SI unit in the field name. */
import { Type, type Static } from "typebox";
const Positive = (description: string) => Type.Number({ exclusiveMinimum: 0, description });
const Coefficients = Type.Array(Type.Number(), { minItems: 1, maxItems: 8, description: "Ascending powers of (T in °C − referenceTemperatureC). For expPolynomial the polynomial is the natural logarithm of the SI value." });
export const FluidPropertyCurve = Type.Union([
	Type.Object({ kind: Type.Literal("constant"), value: Positive("Property value in SI units") }),
	Type.Object({ kind: Type.Literal("polynomial"), coefficients: Coefficients, referenceTemperatureC: Type.Number() }),
	Type.Object({ kind: Type.Literal("expPolynomial"), coefficients: Coefficients, referenceTemperatureC: Type.Number() }),
	Type.Object({ kind: Type.Literal("table"), points: Type.Array(Type.Object({ temperatureC: Type.Number(), value: Positive("Property value in SI units") }), { minItems: 2, maxItems: 1000 }) }),
]);
export type FluidPropertyCurve = Static<typeof FluidPropertyCurve>;
export const FluidTemperatureProperties = Type.Object({
	temperatureRangeC: Type.Array(Type.Number(), { minItems: 2, maxItems: 2, description: "Inclusive valid range [minimum, maximum], °C. No extrapolation." }),
	densityKgPerM3: FluidPropertyCurve,
	specificHeatJPerKgK: FluidPropertyCurve,
	conductivityWPerMK: FluidPropertyCurve,
	viscosityPaS: FluidPropertyCurve,
});
export type FluidTemperatureProperties = Static<typeof FluidTemperatureProperties>;
export const FluidMaterial = Type.Object({
	kind: Type.Literal("fluid"), name: Type.String(),
	preset: Type.Enum(["air", "water", "ethyleneGlycol30", "ethyleneGlycol50", "propyleneGlycol30", "propyleneGlycol50", "custom"], { description: "Glycol concentration is volume %. Custom liquids supply constants or temperatureDependent curves." }),
	custom: Type.Optional(Type.Object({ densityKgPerM3: Positive("Density, kg/m³"), specificHeatJPerKgK: Positive("Specific heat, J/(kg·K)"), conductivityWPerMK: Positive("Thermal conductivity, W/(m·K)"), viscosityPaS: Positive("Dynamic viscosity, Pa·s") })),
	temperatureDependent: Type.Optional(FluidTemperatureProperties),
	/** Evidence snapshot travels with the case, even after the library entry changes. */
	source: Type.Optional(Type.Object({ kind: Type.Literal("measured"), method: Type.String(), libraryId: Type.Optional(Type.String()), url: Type.Optional(Type.String()), retrievedOn: Type.Optional(Type.String()), composition: Type.Optional(Type.String()), pressurePa: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), temperatureRangeC: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 })), note: Type.Optional(Type.String()) })),
});
export type FluidMaterial = Static<typeof FluidMaterial>;
