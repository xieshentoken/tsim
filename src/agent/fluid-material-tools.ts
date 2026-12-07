/** Reusable liquid material authoring, separate from solid/mechanical inputs. */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { FluidMaterial } from "../spec/fluid-schema.ts";
import { fluidMaterialProperties } from "../spec/fluid-properties.ts";
import { materialId, type UserLibrary } from "../spec/user-library.ts";

export function fluidMaterialTools(library?: UserLibrary) {
	return [defineTool({
		name: "save_fluid_material", label: "Save fluid material",
		description: "Save the user's reviewed coolant data in the shared material library. Read back values/curves, units, source, composition and valid temperature range first; confirmedByUser must reflect their confirmation. Use preset custom with four SI constants or temperatureDependent curves. polynomial coefficients ascend in powers of (T°C − referenceTemperatureC); expPolynomial exponentiates that polynomial. Tables must cover the entire range. Never invent or silently extrapolate properties. Saving does not apply the fluid or run a solver: lookup_material returns its spec object for update_spec. Existing constants and built-in air remain supported.",
		parameters: Type.Object({
			id: Type.Optional(Type.String()), aliases: Type.Optional(Type.Array(Type.String())), material: FluidMaterial,
			provenance: Type.Object({ method: Type.String(), sourceUrl: Type.Optional(Type.String()), retrievedOn: Type.Optional(Type.String()), composition: Type.Optional(Type.String()), pressurePa: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), sample: Type.Optional(Type.String()), measuredOn: Type.Optional(Type.String()), temperatureRangeC: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 })), notes: Type.Optional(Type.String()) }),
			confirmedByUser: Type.Boolean(), acceptWarnings: Type.Optional(Type.Boolean()), replaceExisting: Type.Optional(Type.Boolean({ description: "Only true if the user explicitly approved replacing this existing fluid id. A solid id can never be replaced by a fluid." })),
		}),
		async execute(_id, p) {
			if (!library) throw new Error("The material library is unavailable.");
			if (!p.confirmedByUser) throw new Error("Read back the fluid properties and source, and ask the user to confirm before saving.");
			if (p.material.preset === "air") throw new Error("Use the built-in ideal-gas air material directly. This tool authors custom liquid data and must not convert air to a liquid.");
			const range = p.material.temperatureDependent?.temperatureRangeC ?? p.provenance.temperatureRangeC;
			const recordedRange = p.provenance.temperatureRangeC ?? range;
			const result = library.save({ id: p.id ?? materialId(p.material.name), names: p.aliases ?? [], material: p.material, provenance: { ...p.provenance, temperatureRangeC: recordedRange ? [recordedRange[0], recordedRange[1]] : undefined } }, p.acceptWarnings ?? false, p.replaceExisting);
			if (!result.saved) return { content: [{ type: "text" as const, text: `Not saved. ${result.issues.map(i => `${i.level}: ${i.field}: ${i.message}`).join("\n")}` }], details: result };
			const temperatures = range ? [range[0], (range[0] + range[1]) / 2, range[1]] : [25];
			const preview = temperatures.map(temperatureC => ({ temperatureC, ...fluidMaterialProperties(p.material, temperatureC) }));
			return { content: [{ type: "text" as const, text: `Saved fluid '${result.entry!.id}'. Source: ${p.provenance.method}${p.provenance.sourceUrl ? ` (${p.provenance.sourceUrl})` : ""}. ${range ? `Valid ${range[0]}–${range[1]} °C; no extrapolation.` : "Constant-property approximation."}\nProperty preview (SI): ${JSON.stringify(preview)}\nUse lookup_material then update_spec to apply it to the intended fluid slot; review_spec is required before a new solve.` }], details: { ...result, preview } };
		},
	})];
}
