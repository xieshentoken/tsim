import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { CasePreparationControl, CasePreparationReceipt } from "../app/shared/case-preparation.ts";

const reply = (details: CasePreparationReceipt | { stage: "not_started" } | { stage: "blocked"; message: string }) =>
	({ content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details });

export function casePreparationTools(control: CasePreparationControl) {
	return [defineTool({
		name: "prepare_openfoam_case",
		label: "Prepare checked OpenFOAM Case",
		description: "Start the local task when the user requests a checked OpenFOAM Case for the selected STEP and complete thermal setup. The task checks geometry and proceeds after each relevant desktop approval. It follows a matching CAD review through candidate creation, adoption and strict mesh checks. Mesh failures return saved evidence and an executable retry proposal when a built-in rule applies. Status returns the actual stage, pending approval, blocker or checked Case. Cancel requires the current preparation ID. Preparation stops at a checked mesh.",
		parameters: Type.Union([
			Type.Object({ action: Type.Literal("start") }, { additionalProperties: false }),
			Type.Object({ action: Type.Literal("status") }, { additionalProperties: false }),
			Type.Object({ action: Type.Literal("cancel"), id: Type.String({ minLength: 36, maxLength: 36 }) }, { additionalProperties: false }),
		]),
		async execute(_id, input, signal) {
			try {
				signal?.throwIfAborted();
				const details = input.action === "start" ? await control.start(signal)
					: input.action === "cancel" ? control.cancel(input.id) : control.status() ?? { stage: "not_started" };
				signal?.throwIfAborted();
				return reply(details);
			} catch (error) {
				signal?.throwIfAborted();
				return reply({ stage: "blocked", message: error instanceof Error ? error.message : String(error) });
			}
		},
	})];
}
