import { Type, type Static } from "typebox";
import { candidateSubmission, proposal, recordId, requestBinding, strictObject } from "../../../collaboration/contracts.ts";
import { automaticCadSubmission, browserStepIdentity, manualCadSubmission } from "../../../collaboration/cad.ts";
import { browserStepNonce } from "../../../collaboration/browser-step.ts";
import { checkJson } from "../../../collaboration/json.ts";

const binding = requestBinding.properties;
const submission = candidateSubmission.properties;
const [material, setup, note, cad] = proposal.anyOf;
const fileReference = strictObject({
	download_url: Type.String({ minLength: 1, maxLength: 8192 }),
	file_id: Type.String({ pattern: "^[A-Za-z0-9_-]{1,256}(?![\\s\\S])" }),
	mime_type: Type.Optional(Type.String({ maxLength: 100 })),
	file_name: Type.Optional(Type.String({ maxLength: 128 })),
});

// Use the sidecar's exact proposal schemas so the protocol and storage agree on accepted fields.
export const toolInputSchemas = {
	list_handoffs: strictObject({}),
	get_handoff: requestBinding,
	read_handoff_reference: strictObject({
		...binding,
		referenceId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
		excerptIndex: Type.Integer({ minimum: 0, maximum: 63 }),
	}),
	submit_material_proposal: strictObject({ ...submission, proposal: material }),
	submit_setup_proposal: strictObject({ ...submission, proposal: setup }),
	submit_handoff_note: strictObject({ ...submission, proposal: note }),
	submit_cad_proposal: strictObject({ ...submission, proposal: strictObject({ ...cad.properties, cad: manualCadSubmission }) }),
	get_handoff_result: strictObject({ ...binding, resultId: recordId }),
	get_handoff_step: requestBinding,
	submit_handoff_step: strictObject({
		...submission,
		proposal: strictObject({ ...cad.properties, cad: automaticCadSubmission }),
		file: fileReference,
	}),
	submit_browser_step: strictObject({ binding: requestBinding, nonce: browserStepNonce, source: browserStepIdentity,
		candidate: browserStepIdentity, file: fileReference }),
	get_browser_step_status: strictObject({ binding: requestBinding, nonce: browserStepNonce }),
};

type ToolSchemas = typeof toolInputSchemas;
export type MCPToolName = keyof ToolSchemas;
export type ToolCall = {
	[K in MCPToolName]: { name: K; input: Static<ToolSchemas[K]> };
}[MCPToolName];

export type AutomaticStepCall = Extract<ToolCall, { name: "get_handoff_step" | "submit_handoff_step" }>;
export type BrowserStepCall = Extract<ToolCall, { name: "submit_browser_step" | "get_browser_step_status" }>;
export type StandardHandoffCall = Exclude<ToolCall, AutomaticStepCall | BrowserStepCall>;
export function isBrowserStepCall(call: ToolCall): call is BrowserStepCall {
	return call.name === "submit_browser_step" || call.name === "get_browser_step_status";
}
export function isAutomaticStepCall(call: ToolCall): call is AutomaticStepCall {
	return call.name === "get_handoff_step" || call.name === "submit_handoff_step";
}

export function isSubmissionTool(name: MCPToolName): boolean {
	return name === "submit_material_proposal" || name === "submit_setup_proposal" || name === "submit_handoff_note" || name === "submit_cad_proposal" || name === "submit_handoff_step" || name === "submit_browser_step";
}

export function parseToolInput<K extends MCPToolName>(name: K, args: unknown): Extract<ToolCall, { name: K }> | undefined;
export function parseToolInput(name: string, args: unknown): ToolCall | undefined;
export function parseToolInput(name: string, args: unknown): ToolCall | undefined {
	if (!Object.hasOwn(toolInputSchemas, name)) return undefined;
	const key = name as MCPToolName;
	try {
		const input = checkJson(toolInputSchemas[key], key === "list_handoffs" && args === undefined ? {} : args);
		// Both the input and its discriminant come from the same schema key.
		return { name: key, input } as ToolCall;
	} catch {
		return undefined;
	}
}

