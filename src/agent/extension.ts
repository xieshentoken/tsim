/**
 * The app's single Pi extension: registers thermal/research tools and enforces the
 * run gates. Pi has no permission system of its own, so this hook is the policy.
 */
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createThermalTools, type ToolDeps } from "./tools.ts";
import { providerSafeTools } from "./tool-schema.ts";
import { continuationBlock, type ContinuationTurn, type SimulationContinuation } from "./simulation-continuation.ts";
import { createWebTools } from "./web-tools.ts";
import { isManagedRepairPath } from "../engine/cad/repair-path.ts";
import type { WebResearch } from "./research/service.ts";

function requiresWorkflowApproval(name: string, input: Record<string, unknown>): boolean {
	return ["review_spec", "generate_case", "mesh_case", "start_study", "optimize"].includes(name) ||
		(name === "run_solver" && (input.action === "start" || input.action === "stop")) ||
		(name === "compare_materials" && input.run !== false);
}

export function thermalExtension(deps: ToolDeps & {
	research?: WebResearch;
	additionalTools?: () => ToolDefinition[];
	simulationContinuation?: () => SimulationContinuation | undefined;
}): ExtensionFactory {
	return (pi) => {
		let turn: ContinuationTurn | undefined;
		const continuation = () => {
			const request = deps.simulationContinuation?.();
			if (turn?.request !== request) turn = request && { request };
			return turn;
		};
		// Every registered tool, also the web and additional ones, gets provider-safe schemas (tool-schema.ts).
		const tools = providerSafeTools([...createThermalTools(deps, continuation), ...(deps.research ? createWebTools(deps.research) : []), ...(deps.additionalTools?.() ?? [])]);
		const allowed = new Set(tools.map((t) => t.name));
		for (const tool of tools) pi.registerTool(tool);

		pi.on("tool_call", async (event) => {
			// Built-in tools are disabled at session creation; this also covers anything added later.
			if (!allowed.has(event.toolName)) {
				return { block: true, reason: `'${event.toolName}' is not available in this app.` };
			}
			const input = event.input as Record<string, unknown>;
			const current = continuation();
			if (!current && event.toolName === "review_spec" && deps.ui.openWorkflowSetupReview && deps.workflowDraft &&
				(deps.workflowDraft.get().revision > 0 || deps.workflowDraft.listModels().length > 0)) {
				return undefined; // Read-only handoff. The native setup confirmation still owns every execution gate.
			}
			const geometry = deps.state.draft.geometry as { kind?: unknown; file?: unknown } | undefined;
			if (geometry?.kind === "cad" && typeof geometry.file === "string" && isManagedRepairPath(geometry.file) &&
				requiresWorkflowApproval(event.toolName, input)) {
				try {
					if (!deps.cadWorkflow) throw new Error("Verify the adopted STEP mesh in the local CAD review before confirming a solver case.");
					await deps.cadWorkflow.verifyAppliedCandidate();
				} catch (error) {
					return { block: true, reason: error instanceof Error ? error.message : String(error) };
				}
			}
			if (!current && deps.workflowDraft && requiresWorkflowApproval(event.toolName, input) &&
				(deps.workflowDraft.get().revision > 0 || (await deps.workflowDraft.listModels()).length > 0)) {
				return { block: true, reason: "This action was not started. Open Simulation Setup in the assistant panel to review the current settings and any blockers. Confirmation, mesh preparation and solver controls are there." };
			}
			const reason = continuationBlock(current, event.toolName, input, deps.state) ?? deps.state.gate(event.toolName, input);
			return reason ? { block: true, reason } : undefined;
		});
	};
}
