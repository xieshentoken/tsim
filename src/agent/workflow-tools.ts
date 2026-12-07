/**
 * Where the analysis stands and why: workflow_status reports the stages (src/workflow/stages.ts)
 * and the latest decisions; record_decision logs one of the agent's judgement calls with its
 * evidence. Neither changes the spec or opens a gate.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ProjectState } from "./project-state.ts";
import { decisionsText, type DecisionLog } from "../workflow/decisions.ts";
import { STAGES, stagesText, workflowStages, type StageInput } from "../workflow/stages.ts";
import type { AnalysisWorkflowControl } from "../app/shared/analysis-workflow.ts";
import { ReportStore } from "../report/store.ts";
import { PlanStore } from "../workflow/analysis-plan.ts";

function planSummary(projectDir: string, taskId?: string): Pick<StageInput, "plan"> {
	try {
		const p = new PlanStore(projectDir, taskId).latest();
		return p ? { plan: { version: p.version, question: p.question, targets: p.targets.length } } : {};
	} catch {
		return {};
	}
}

/** The task's link to the workflow host: its decision log and the state the agent does not hold. */
export interface TaskWorkflowLink {
	decisions: DecisionLog;
	taskId?: string;
	adoptSimplified?: (input: import("../engine/cad/simplify.ts").SimplifiedAdoption, ui: import("../engine/types.ts").AppUi, signal?: AbortSignal) => Promise<{ adopted: boolean; feedback?: string; model?: string; notes?: string[] }>;
	verifiedRunId?: () => Promise<string | undefined>;
	/** CAD review, case preparation and execution state of the task's STEP workflow. */
	stageExtras: () => Promise<Partial<StageInput>>;
	caseId?: () => string | null | undefined | Promise<string | null | undefined>;
	analysis?: AnalysisWorkflowControl;
}

/** The stage input the agent's own state supplies. */
export function stageInputFromState(state: ProjectState, taskId?: string): StageInput {
	const spec = state.spec();
	const geometry = state.draft.geometry as { kind?: unknown } | undefined;
	const meshFailure = state.currentMeshFailure();
	const run = state.lastRun && state.lastRun.specHash === state.hash() ? state.lastRun : undefined;
	return {
		spec,
		draftGeometryKind: typeof geometry?.kind === "string" ? geometry.kind : undefined,
		specHash: state.hash(),
		specErrors: state.issues().filter((i) => i.level === "error").map((i) => `${i.path} ${i.message}`),
		confirmed: state.isConfirmed(),
		meshed: state.isMeshed(),
		...(meshFailure ? { meshFailure: `checkMesh refused the mesh: ${meshFailure.slice(0, 3).join("; ")}` } : {}),
		...(run ? { run: { runId: run.runId, state: run.state, checks: run.checks } } : {}),
		decisions: [],
		...planSummary(state.projectDir, taskId),
		reportSupported: true,
	};
}

/** The stages from the agent's state, the task's decisions and the workflow host's extras. */
export async function taskStages(state: ProjectState, link?: TaskWorkflowLink) {
	const base = stageInputFromState(state, link?.taskId);
	const extras: Partial<StageInput> = link ? await link.stageExtras().catch(() => ({})) : {};
	const run = Object.hasOwn(extras, "run") ? extras.run : extras.savedMeshCaseId ? undefined : base.run;
	const report = run?.runId ? new ReportStore(state.projectDir).latestFor({ runId: run.runId }) : undefined;
	return workflowStages({ ...base, ...extras, run, decisions: link?.decisions.list() ?? [], ...(report ? { report: { id: report.id, runId: run!.runId } } : {}) });
}

function analysisTool(control: AnalysisWorkflowControl) {
	return defineTool({
		name: "run_analysis_workflow", label: "Full simulation analysis",
		description: "Start, check or cancel this task's full local analysis. Start checks the selected STEP and setup, records a plan, and connects to existing native CAD, setup and solver approval cards. No action here approves those cards.",
		parameters: Type.Union([
			Type.Object({ action: Type.Literal("start") }, { additionalProperties: false }),
			Type.Object({ action: Type.Literal("status") }, { additionalProperties: false }),
			Type.Object({ action: Type.Literal("cancel"), id: Type.String() }, { additionalProperties: false }),
		]),
		async execute(_id, input, signal) {
			const details = input.action === "start" ? await control.start(signal)
				: input.action === "cancel" ? await control.cancel(input.id)
				: await control.status() ?? { stage: "not_started" };
			return { content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }], details };
		},
	});
}

export function workflowTools(state: ProjectState, link?: TaskWorkflowLink) {
	return [
		...(link?.analysis ? [analysisTool(link.analysis)] : []),
		defineTool({
			name: "workflow_status",
			label: "Workflow status",
			description: [
				"Where this analysis stands: the stages Plan → Geometry → Mapping → Mesh → Solve → Verify → Report, each done, active, blocked, open, not applicable or not yet available, with the reason and evidence, plus the latest recorded decisions.",
				"Read-only. Use it to orient at the start of a turn, after a long pause, or before summarising progress for the user.",
			].join(" "),
			parameters: Type.Object({}),
			async execute() {
				const stages = await taskStages(state, link);
				const decisions = link?.decisions.list() ?? [];
				return {
					content: [{ type: "text" as const, text: `${stagesText(stages)}\n\nDecisions:\n${link ? decisionsText(decisions) : "No decision log in this session."}` }],
					details: { ...stages, decisions: decisions.slice(-12) },
				};
			},
		}),

		defineTool({
			name: "record_decision",
			label: "Record decision",
			description: [
				"Log one judgement call so the user and the report can trace it: a decision between alternatives (physics model, mesh scheme, a simplification, which source value to use), an assumption taken without proof, or a finding that shapes later steps.",
				"Give the stage, one-sentence summary, the rationale, the alternatives considered, and the evidence it rests on: evidence IDs, file hashes, run IDs, the user's message, or source URLs.",
				"Record decisions the user should be able to question later; do not log routine tool calls. The user's own confirmations are logged by the app. This tool changes nothing in the setup.",
			].join(" "),
			parameters: Type.Object({
				stage: Type.Enum([...STAGES]),
				kind: Type.Enum(["decision", "assumption", "finding"]),
				summary: Type.String({ minLength: 1, maxLength: 500, description: "One sentence, e.g. 'Laminar flow: Re ≈ 900 in the pin gaps'" }),
				rationale: Type.Optional(Type.String({ maxLength: 4000, description: "Why; required for decisions and assumptions" })),
				alternatives: Type.Optional(Type.Array(Type.String({ maxLength: 400 }), { maxItems: 32 })),
				evidence: Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { minItems: 1, maxItems: 32, description: "Evidence IDs, file hashes, run IDs, 'user message: <quote>', source URLs" }),
			}),
			async execute(_id, input) {
				if (!link) throw new Error("This session has no decision log (it belongs to a task's workflow).");
				const entry = link.decisions.append({ ...input, by: "agent", specHash: state.hash() });
				return { content: [{ type: "text" as const, text: `Recorded ${entry.stage}/${entry.kind} ${entry.id}: ${entry.summary}` }], details: entry };
			},
		}),
	];
}
