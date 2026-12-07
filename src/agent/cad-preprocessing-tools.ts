import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AppUi } from "../engine/types.ts";
import { cadPreprocessingSummary } from "./cad-preprocessing-summary.ts";

export const CAD_PREPROCESSING_TOOL = "cad_preprocessing";
const identity = Type.String({ pattern: "^[a-f0-9]{64}$" });
const issueId = Type.String({ minLength: 1, maxLength: 256 });
const request = Type.Union([
	Type.Object({ action: Type.Literal("list"), identity: Type.Optional(identity) }, { additionalProperties: false }),
	Type.Object({ action: Type.Enum(["select", "prepare"]), identity, issueId }, { additionalProperties: false }),
]);

/** Only measured issues from the selected task can reach the native candidate flow. */
export function cadPreprocessingTools(ui: AppUi) {
	return [defineTool({
		name: CAD_PREPROCESSING_TOOL,
		label: "Review CAD preprocessing issues",
		description: "Read the current task's source-bound CAD issues with action list. Use the returned stable issueId and identity with select to locate an issue in the native model review, or prepare to stage its local or paired repair review. If an issue has pairedRepair, guide the user to Repair both solids in the native panel. Covers material ownership and protected positive air gaps. Preparation does not generate or adopt geometry. Native controls confirm the measured parameters and replacement. Only measured, task-bound issues are accepted. List again after a model, setup or task change. Mesh and solver acceptance are separate.",
		parameters: request,
		async execute(_id, input, signal) {
			signal?.throwIfAborted();
			if (!Value.Check(request, input)) throw new Error("Invalid CAD issue request. Use list, or select/prepare with the current identity and issueId. Confirmation and adoption require native user actions.");
			if (!ui.cadPreprocessing) throw new Error("CAD issue review requires the current ThermalSim desktop task.");
			const view = await ui.cadPreprocessing(input, signal);
			signal?.throwIfAborted();
			const summary = cadPreprocessingSummary(view);
			return { content: [{ type: "text" as const, text: JSON.stringify(summary) }], details: summary };
		},
	})];
}
