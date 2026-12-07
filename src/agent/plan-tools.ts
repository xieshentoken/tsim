/**
 * Analysis plan tools (roadmap phase 6): set_analysis_plan records the user's requirements as the
 * plan every run is judged by; advise_setup reviews the draft against the plan; check_acceptance
 * judges a finished run with the evidence at hand (mesh study, uncertainty study, sensors).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SimulationSpec } from "../spec/schema.ts";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SimulationEngine } from "../engine/types.ts";
import { acceptanceFor } from "../workflow/acceptance.ts";
import { REPORT_METRICS, completedReportRun } from "../report/collect.ts";
import { acceptanceText, PLAN_QUANTITIES, planText, PlanStore, readRunPlan, type Acceptance } from "../workflow/analysis-plan.ts";
import type { DecisionLog } from "../workflow/decisions.ts";
import { adviceText, adviseSetup } from "./judgement.ts";
import type { TaskWorkflowLink } from "./workflow-tools.ts";
import type { ProjectState } from "./project-state.ts";

const text = (t: string, details?: unknown) => ({ content: [{ type: "text" as const, text: t }], details });

/** The acceptance verdict of a run against the latest plan, with the setup's studies. */
export async function runAcceptance(engine: SimulationEngine, state: ProjectState, runId: string, taskId?: string): Promise<Acceptance | undefined> {
	const caseEngine = engine as SimulationEngine & { caseDirOf?(id: string): string };
	const source = { projectDir: state.projectDir, engine: { ...engine, caseDirOf: (id: string) => {
		if (!caseEngine.caseDirOf) throw new Error("The local solver Case is unavailable.");
		return caseEngine.caseDirOf(id);
	}, verify: engine.verify.bind(engine), metrics: engine.metrics.bind(engine), runStatus: engine.runStatus.bind(engine) } };
	const saved = taskId ? completedReportRun(runId, source) : undefined;
	const spec = saved ? JSON.parse(readFileSync(join(saved.caseDir, ".thermal", "case.json"), "utf8")).spec as SimulationSpec : state.spec();
	if (!spec) return undefined;
	const plan = saved && taskId ? readRunPlan(saved.caseDir, taskId, createHash("sha256").update(JSON.stringify(spec)).digest("hex")) : undefined;
	if (saved && !plan) throw new Error("The completed run has no bound analysis plan in this conversation.");
	const [metrics, checks] = await Promise.all([engine.metrics(runId, [...REPORT_METRICS]), engine.verify(runId)]);
	if (saved && (!checks.some(check => check.status === "pass" || check.status === "warning") || !metrics.length ||
		metrics.some(metric => !Number.isFinite(metric.value)))) throw new Error("The saved run lacks a verifiable result.");
	const readings = engine.sensors ? await engine.sensors(runId).catch(() => []) : [];
	if (saved) {
		const current = completedReportRun(runId, source);
		if (current.runSha256 !== saved.runSha256 || current.caseSha256 !== saved.caseSha256 ||
			current.meshSha256 !== saved.meshSha256 || current.coupledSha256 !== saved.coupledSha256)
			throw new Error("The saved result changed during acceptance.");
	}
	return acceptanceFor(state.projectDir, spec, metrics, checks, readings, plan)?.acceptance;
}

export function planTools(deps: { engine: SimulationEngine; state: ProjectState; decisions?: DecisionLog; workflow?: TaskWorkflowLink }) {
	const { engine, state, decisions, workflow } = deps;
	const store = () => new PlanStore(state.projectDir, workflow?.taskId);
	return [
		defineTool({
			name: "set_analysis_plan",
			label: "Analysis plan",
			description: [
				"Record the analysis plan agreed with the user: the engineering question, the decision it informs, the target quantities with their limits (max/min) and required accuracy, and the evidence needed before the numbers count (mesh study, uncertainty study, agreement with measured sensors).",
				"Draft it from the user's requirements, show it to them in plain words and call this only after they agree (agreedWithUser). A new call makes a new version for this task. Desktop runs retain the version bound at solver approval. The plan does not change the setup.",
				`Quantities: ${PLAN_QUANTITIES.join(", ")}.`,
			].join(" "),
			parameters: Type.Object({
				question: Type.String({ minLength: 3, description: "The engineering question, e.g. 'Does the chip stay below 85 °C at 15 W with pad B?'" }),
				decision: Type.Optional(Type.String({ description: "What the answer decides" })),
				targets: Type.Array(Type.Object({
					quantity: Type.Enum(PLAN_QUANTITIES),
					max: Type.Optional(Type.Number()),
					min: Type.Optional(Type.Number()),
					accuracy: Type.Optional(Type.Object({ abs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), rel: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "% (of the rise for temperatures)" })) })),
					why: Type.Optional(Type.String()),
				}), { minItems: 1, maxItems: 12 }),
				evidence: Type.Object({
					meshStudy: Type.Enum(["required", "auto", "no"], { description: "auto: when a target has an accuracy" }),
					uncertainty: Type.Enum(["required", "ifClose", "no"], { description: "ifClose: when a limit's margin is small" }),
					validation: Type.Optional(Type.Object({ maxRmsK: Type.Number({ exclusiveMinimum: 0 }) })),
				}),
				agreedWithUser: Type.Literal(true),
				notes: Type.Optional(Type.String()),
			}),
			async execute(_id, p) {
				const plan = store().save(p);
				decisions?.note({ stage: "plan", kind: "decision", summary: `Plan v${plan.version} agreed with the user: ${plan.question}`.slice(0, 500), rationale: planText(plan).slice(1).join(" ").slice(0, 4000), evidence: [`${store().evidencePath} v${plan.version}`], by: "agent", specHash: state.hash() });
				return text([...planText(plan), "", adviceText(adviseSetup(state.draft, plan))].join("\n"), plan);
			},
		}),
		defineTool({
			name: "advise_setup",
			label: "Review the setup",
			description: "Review the current draft against the analysis plan: physics the question needs (buoyancy, radiation, turbulence, transient, contact resistances), the mesh (resolution for the required accuracy, boundary layers, hexahedra for box-shaped parts) and the evidence still to produce (mesh study, uncertainty, sensors). Each item says required / recommended / consider, why, and the spec change. Read-only. Call it before review_spec and when the user asks whether the setup is right; discuss the items with the user before changing anything and record_decision for the ones you follow or set aside.",
			parameters: Type.Object({ boxShaped: Type.Optional(Type.Boolean({ description: "inspect_geometry found every body box-shaped" })) }),
			async execute(_id, p) {
				const plan = store().latest();
				const advice = adviseSetup(state.draft, plan, { boxShaped: p.boxShaped });
				return text(`${plan ? planText(plan)[0] : "No analysis plan yet."}\n${adviceText(advice)}`, { advice, planVersion: plan?.version });
			},
		}),
		defineTool({
			name: "check_acceptance",
			label: "Judge against the plan",
			description: "Judge a finished run against the analysis plan: each target's value with its uncertainty band (from the setup's uncertainty study, else its mesh study), the limit passed / failed / too close to call, the accuracy met or not shown, the evidence still missing, and an overall verdict (accepted, fails, inconclusive, incomplete, rejected when checks failed). Use it before telling the user whether a design passes, and quote its verdict rather than the bare numbers.",
			parameters: Type.Object({ runId: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_.-]+@[0-9]+$" })) }),
			async execute(_id, p) {
				const runId = p.runId ?? (workflow?.verifiedRunId ? await workflow.verifiedRunId() : state.lastRun?.runId);
				if (!runId) throw new Error("No run to judge yet.");
				if (!workflow?.taskId && !store().latest()) throw new Error("No analysis plan: agree one with the user first (set_analysis_plan).");
				const a = await runAcceptance(engine, state, runId, workflow?.taskId);
				if (!a) throw new Error("The setup is incomplete; the run cannot be judged against it.");
				return text(acceptanceText(a).join("\n"), a);
			},
		}),
	];
}
