import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export function browserStepProposalTool(propose: (instructions: string) => { requestId: string }) {
	return defineTool({
		name: "propose_chatgpt_step_handoff",
		label: "Propose ChatGPT STEP handoff",
		description: "Create a local draft for user review when the user asks to hand off the current STEP to ChatGPT. The user selects the conversation and approves sharing in ThermalSim. This tool does not start the browser, upload, publish, adopt or run a simulation.",
		parameters: Type.Object({ instructions: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }) }),
		async execute(_id, { instructions }, signal) {
			signal?.throwIfAborted();
			const details = propose(instructions);
			return { details, content: [{ type: "text" as const,
				text: "A local CAD handoff draft is ready. Open ChatGPT collaboration, review the draft and publish it before authorizing browser attachment transfer." }] };
		},
	});
}
