import { McpServer, type CallToolResult, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { maxBrowserStepMiB } from "../../../collaboration/cad.ts";
import { CollaborationError } from "../../../collaboration/contracts.ts";
import { isSubmissionTool, parseToolInput, toolInputSchemas, type MCPToolName, type ToolCall } from "./contracts.ts";
import type { ToolResult, WorkerConfig } from "./rpc.ts";

const descriptions: Record<MCPToolName, string> = {
	list_handoffs: "Find the published ThermalSim handoff selected for this connection and its exact binding. Returns no other projects or tasks.",
	get_handoff: "Read the selected request's instructions, settings, materials, and reference index. Supply the exact binding returned by list_handoffs.",
	read_handoff_reference: "Read one excerpt from a shared reference. Use the referenceId from get_handoff and a zero-based excerptIndex below excerptCount.",
	submit_material_proposal: "Save a candidate set of solid thermal constants and evidence for shared material slots. This creates a result for local review. Reuse the same idempotency key and content after an uncertain reply.",
	submit_setup_proposal: "Save a candidate change to shared heat source, boundary temperature, or material slot values for local review. Reuse the same idempotency key and content after an uncertain reply.",
	submit_handoff_note: "Save a Markdown explanation and evidence as a local candidate result for review. Reuse the same idempotency key and content after an uncertain reply.",
	submit_cad_proposal: "For a CAD handoff, propose a single axis-plane STEP split (position in millimetres, optional zero-based body indices) or register a generated STEP manifest (file name, exact size in bytes, SHA-256 of the actual file bytes). For a manifest, give the user the downloadable STEP from this chat and ask them to use Manual import in ThermalSim. This tool receives no file bytes, paths, URLs, or scripts and cannot validate, adopt or solve. Reuse the same idempotency key and content after an uncertain reply.",
	get_handoff_result: "Look up a result ID returned by submission to see its receipt, validation, and local review status.",
	get_handoff_step: "Retrieve the original STEP for the selected CAD revision if the user explicitly allowed automatic STEP transfer in ThermalSim. Use the exact binding. In Python decode gzipBase64 with gzip.decompress(base64.b64decode(...)), and independently verify sizeBytes and sha256 before editing.",
	submit_handoff_step: "Send the actual new STEP generated in ChatGPT for local review, up to 64 KiB. Pass the native ChatGPT file reference via the top-level file field. Use the exact handoff binding and proposal.cad.kind downloadedStep, with the generated file name, actual byte size and SHA-256, plus proposal.cad.automatic with the independently verified source size and SHA-256. Never invent a file ID or URL. Reuse the same idempotency key and proposal after an uncertain reply. ThermalSim verifies and retains the bytes; the user validates and adopts them locally.",
	submit_browser_step: `Send one revised self-contained STEP up to ${maxBrowserStepMiB} MiB for the browser attachment job. Use the exact binding and nonce from the attached request, source and candidate objects containing their independently measured sizeBytes and sha256, and the actual native ChatGPT STEP in file. The initial response can be receiving. Poll get_browser_step_status with the same binding and nonce. ThermalSim validates and adopts only after local review.`,
	get_browser_step_status: "Read the receive status for the exact browser STEP handoff binding and nonce. A received file is a candidate awaiting local geometry validation.",
};

function modernizeTuples(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(modernizeTuples);
	if (!node || typeof node !== "object") return node;
	const schema = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, modernizeTuples(value)]));
	// TypeBox's tuple layout uses draft-07. The SDK publishes draft-2020-12.
	if (schema.type === "array" && Array.isArray(schema.items) && schema.additionalItems === false) {
		schema.prefixItems = schema.items;
		schema.items = false;
		delete schema.additionalItems;
	}
	return schema;
}

const advertisedSchemas = Object.fromEntries(Object.entries(toolInputSchemas).map(([name, schema]) =>
	[name, modernizeTuples(schema)])) as Record<MCPToolName, Record<string, unknown>>;

function toolInputSchema(name: MCPToolName): StandardSchemaWithJSON<unknown, ToolCall["input"]> {
	return {
		"~standard": {
			version: 1,
			vendor: "thermalsim",
			validate: value => {
				const call = parseToolInput(name, value);
				return call ? { value: call.input } : { issues: [{ message: "Input does not match the handoff tool schema." }] };
			},
			jsonSchema: {
				input: () => advertisedSchemas[name],
				output: () => advertisedSchemas[name],
			},
		},
	};
}

export function authChallenge(metadata: string, scopes: string[], error?: "invalid_token" | "insufficient_scope"): string {
	const params = [`resource_metadata="${metadata}"`, `scope="${scopes.join(" ")}"`];
	if (error) params.push(`error="${error}"`);
	return `Bearer ${params.join(", ")}`;
}

export function toolResult(result: ToolResult, scopes: string[]): CallToolResult {
	if (result.ok) {
		return { structuredContent: result.value, content: [{ type: "text", text: JSON.stringify(result.value) }] };
	}
	const { code } = result;
	const detail = code === "UNAVAILABLE" ? "Check the connection in ThermalSim. Retry a submission with its original idempotency key."
		: code === "INVALID_TOKEN" ? "Reconnect the ThermalSim app in ChatGPT."
		: code === "INSUFFICIENT_SCOPE" ? "Authorize the handoff submission scope to use this tool."
		: new CollaborationError(code).detail;
	const output: CallToolResult = { isError: true, content: [{ type: "text", text: JSON.stringify({ code, detail }) }] };
	if (code === "INVALID_TOKEN" || code === "INSUFFICIENT_SCOPE") {
		const error = code === "INVALID_TOKEN" ? "invalid_token" : "insufficient_scope";
		// Use the metadata discovered on the HTTP challenge. The tunnel only
		// documents URL rewriting at that boundary, not inside tool responses.
		output._meta = {
			"mcp/www_authenticate": [`Bearer scope="${scopes.join(" ")}", error="${error}", error_description="${detail}"`],
		};
	}
	return output;
}

export function handoffServer(
	config: WorkerConfig,
	dispatch: (call: ToolCall, signal: AbortSignal) => Promise<ToolResult>,
): McpServer {
	const server = new McpServer({ name: "thermalsim-chatgpt-handoffs", version: "1.0.0" }, {
		instructions: "Start with list_handoffs to find the request selected in ThermalSim. Use its binding to read the request and submit a candidate. The user reviews and applies candidates in ThermalSim.",
	});
	for (const name of Object.keys(toolInputSchemas) as MCPToolName[]) {
		const writes = isSubmissionTool(name);
		const fileSubmission = name === "submit_handoff_step" || name === "submit_browser_step";
		const scopes = writes ? config.scopes : [config.scopes[0]];
		server.registerTool(name, {
			description: descriptions[name],
			inputSchema: toolInputSchema(name),
			annotations: { readOnlyHint: !writes, destructiveHint: false, idempotentHint: true, openWorldHint: fileSubmission },
			_meta: { securitySchemes: [{ type: "oauth2", scopes }], ...(fileSubmission ? { "openai/fileParams": ["file"] } : {}) },
		}, async (input, context) => {
			// The validator above supplies the input type for this tool's name.
			const call = { name, input } as ToolCall;
			return toolResult(await dispatch(call, context.mcpReq.signal), scopes);
		});
	}
	return server;
}
