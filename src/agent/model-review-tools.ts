import { InterfaceProposal } from "../app/shared/interface-repair.ts";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AppUi } from "../engine/types.ts";

const request = Type.Object({
	step: Type.Enum(["inspection", "domains", "ports", "interfaces", "mesh"]),
	identity: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
	targetId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
}, { additionalProperties: false });

/** Pi can direct attention to the native review, but cannot perform any approval through this tool. */
export function modelReviewTools(ui: AppUi) {
	return [defineTool({
		name:"propose_local_interface",label:"Review local material interface",
		description:"Stage a source-bound local CAD junction repair, a two-sided contact mapping window, or a CAD boundary mesh refinement in the current right-side model review. Use measured source coordinates in mm. Select two configured solids for a junction or contact, or two configured material regions for boundary refinement. Junction witnesses come from source geometry. The overlap owner only applies inside the selected box. The user confirms the displayed parameters before computation or applying mesh settings.",
		parameters:Type.Object({proposal:InterfaceProposal},{additionalProperties:false}),
		async execute(_id,{proposal},signal){
			signal?.throwIfAborted();
			if(!ui.proposeInterfaceRepair)throw new Error("Local interface review requires the ThermalSim desktop.");
			const review=await ui.proposeInterfaceRepair(proposal);
			return {content:[{type:"text" as const,text:"Local interface parameters are ready for confirmation in the preview."}],details:review};
		},
	}),defineTool({
		name: "open_model_review",
		label: "Open native model review",
		description: "Open the current task's right-side model review at inspection, domains, ports, interfaces or mesh. Optionally target a configured body/region ID, port or boundary ID, or interface pair 'regionA:regionB'. To open the selectable CAD preprocessing tools at inspection, use targetId occt-inspect, occt-heal or occt-reconstruct. After the user has read the assembly inventory, occt-heal:0 preselects the measured zero-based body index 0. Use get_spec for configured IDs. Optional identity binds a previously returned review revision. Navigation does not inspect, repair, approve, mesh or solve. The user confirms native actions.",
		parameters: request,
		async execute(_id, input, signal) {
			signal?.throwIfAborted();
			if (!Value.Check(request, input)) throw new Error("Invalid native model review request. Only step, identity and targetId are supported; approvals are native user actions.");
			const review = await ui.openWorkflowModelReview?.(input);
			signal?.throwIfAborted();
			const details = review ? { status: review.available ? "awaiting_user" as const : "blocked" as const,
				confirmed: false as const, requested: true, ...review } : { status: "unavailable" as const, confirmed: false as const, requested: false,
				message: "Select a STEP in the current desktop task before opening its native model review." };
			return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
		},
	})];
}
