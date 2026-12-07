import { defineTool } from "@earendil-works/pi-coding-agent";
import { featureEnvelopeInput, surfacePatchInput } from "../engine/cad/feature-envelope.ts";
import type { SimulationEngine } from "../engine/types.ts";
import type { ProjectState } from "./project-state.ts";

export const FEATURE_ENVELOPE_TOOL = "measure_feature_envelope";
export const SURFACE_PATCH_TOOL = "preview_surface_patch";
export const FEATURE_TOOL_VERSION = 1;

function reply<T>(details: T) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
}

export function featureTools(engine: SimulationEngine, state: ProjectState) {
	return [
		defineTool({
			name: FEATURE_ENVELOPE_TOOL, label: "Measure pin array envelope",
			description: "Use the original project STEP to measure the complete XY projection of all verified straight pins and expand it by marginMm on each side. Returns exact CAD bounds within native precision, four extreme face references, floor/tip levels, source hash and a durable evidenceId. Works before the draft is complete. Requires an axis-aligned planar base and provable prismatic pins. Read-only; no spec change, mesh, or solver.",
			parameters: featureEnvelopeInput,
			async execute(_id, job, signal) {
				if (!engine.measureFeatureEnvelope) throw new Error("This engine does not provide native feature-envelope measurement.");
				try {
					const result = await engine.measureFeatureEnvelope(job, { signal, timeoutMs: 120_000 });
					state.clearFailure("pin envelope");
					return reply(result);
				} catch (error) {
					if (!signal?.aborted) state.recordFailure("pin envelope", String(error));
					throw error;
				}
			},
		}),
		defineTool({
			name: SURFACE_PATCH_TOOL, label: "Preview bottom heating patch",
			description: "Intersect the saved pin envelope plus its margin with the original plate bottom. Returns the actual area, nominal area and source binding. Use the returned where object verbatim with a surfacePower boundary via update_spec only when eligible is true and the user has supplied the heat load. If partial, report the bounds and uncovered area. The tool only saves evidence and does not apply a boundary or request approval.",
			parameters: surfacePatchInput,
			async execute(_id, job, signal) {
				if (!engine.previewSurfacePatch) throw new Error("This engine does not provide a CAD surface preview.");
				try {
					const result = await engine.previewSurfacePatch(job, { signal, timeoutMs: 120_000 });
					if (result.eligible) state.clearFailure("bottom heating patch");
					else state.recordFailure("bottom heating patch", `The rectangle on F${result.plate.bottomFaceIndex} at Z=${result.plate.bottomZMm} mm covers ${result.areaMm2} of ${result.nominalAreaMm2} mm².`);
					return reply(result);
				} catch (error) {
					if (!signal?.aborted) state.recordFailure("bottom heating patch", String(error));
					throw error;
				}
			},
		}),
	];
}
