import type { ReviewMeshProgress } from "../app/shared/current-review-grid.ts";
/**
 * The analysis workflow as explicit stages: Plan → Geometry → Mapping → Mesh → Solve → Verify →
 * Report. Derived read-only from the state the app already keeps (spec and its gates, the
 * conversation's draft, the CAD review, case preparation, execution, the decision log); it adds no
 * gate of its own. Pure: shared by the agent tools, the main process and the renderer.
 */
import type { SimulationSpec } from "../spec/schema.ts";
import type { CloudJobView, CloudResidentMesh } from "../app/shared/cloud-job.ts";
import type { RunState, VerificationCheck } from "../engine/types.ts";
import type { DecisionEntry } from "./decisions.ts";

export const STAGES = ["plan", "geometry", "mapping", "mesh", "solve", "verify", "report"] as const;
export type StageId = (typeof STAGES)[number];

export const STAGE_LABELS: Record<StageId, string> = {
	plan: "Plan",
	geometry: "Geometry",
	mapping: "Mapping",
	mesh: "Mesh",
	solve: "Solve",
	verify: "Verify",
	report: "Report",
};

/**
 * done: finished for the current setup. active: work in progress. blocked: stopped on evidence that
 * needs a decision. open: not started. notApplicable: nothing to do for this setup (a built-in
 * shape needs no CAD repair). unavailable: the app cannot do it yet.
 */
export type StageStatus = "done" | "active" | "blocked" | "open" | "notApplicable" | "unavailable";

export interface StageState {
	id: StageId;
	label: string;
	status: StageStatus;
	/** One sentence: why this status, in the user's words. */
	detail: string;
	/** Identifiers that back the status (spec hash, evidence IDs, run IDs, decision IDs). */
	evidence: string[];
	progressLabel?:string;
}

export interface StageInput {
	/** The complete spec, when the draft validates. */
	spec?: SimulationSpec;
	/** Geometry kind of the draft, even when incomplete ("cad", "layeredStack", …). */
	draftGeometryKind?: string;
	specHash?: string;
	specErrors: string[];
	/** The user confirmed this exact spec. */
	confirmed: boolean;
	/** A mesh passed checkMesh for this exact spec. */
	meshed: boolean;
	savedMeshCaseId?: string;
	residentCloud?: { mesh: CloudResidentMesh; solve?: Pick<CloudJobView, "id" | "status" | "disconnected" | "message"> };
	/** The conversation's operating-conditions draft (fields by category and status). */
	draftFields?: Array<{ label: string; category?: string; status: string; candidates: unknown[] }>;
	/** The CAD review's stage, when the task has one. */
	cadStage?: string;
	cadMessage?: string;
	/** Strict case preparation (STEP workflow). */
	preparation?: { stage: string; message: string; meshFailed?: boolean };
	/** The latest run of this task: from the workflow's execution or the agent's solver tool. */
	run?: { runId?: string; state: RunState | "preparing" | "starting" | "uncertain"; checks?: Array<Pick<VerificationCheck, "name" | "status">> };
	meshFailure?: string;
	/** Diagnostic review grid; never implies meshed/accepted or solver readiness. */
	reviewMesh?:ReviewMeshProgress;
	decisions: DecisionEntry[];
	/** The latest analysis plan agreed with the user (analysis-plan.ts). */
	plan?: { version: number; question: string; targets: number };
	/** A report exists for the latest verified run (phase 1). */
	report?: { id: string; runId?: string };
	reportSupported: boolean;
}

const CAD_ACTIVE = new Set(["review", "repairing", "candidate", "meshing"]);
const CAD_DONE = new Set(["adopted", "mesh_verified"]);
const CAD_BLOCKED = new Set(["blocked", "mesh_failed", "interrupted"]);

export function residentMeshStage(mesh: CloudResidentMesh): StageState {
	return { id: "mesh", label: STAGE_LABELS.mesh, status: "done",
		detail: `${mesh.cells.toLocaleString("en")} cells passed strict checkMesh. The accepted mesh stays on ${mesh.targetLabel} for in-place solving.`,
		evidence: [mesh.jobId, `receipt SHA-256 ${mesh.receiptSha256}`] };
}

export function residentSolveStage(cloud: NonNullable<StageInput["residentCloud"]>): StageState {
	const { mesh, solve } = cloud;
	const base = { id: "solve" as const, label: STAGE_LABELS.solve, evidence: [solve?.id ?? mesh.jobId] };
	if (!solve || solve.status === "awaiting-approval" || solve.status === "cancelled")
		return { ...base, status: "open", detail: "Prepare and separately approve an in-place solver job on the original runtime." };
	if (solve.status === "succeeded" || solve.status === "downloading")
		return { ...base, status: "done", detail: "The remote solve finished. Manually retrieve the full result for local verification." };
	if (solve.status === "failed" || solve.status === "timed-out" || solve.disconnected)
		return { ...base, status: "blocked", detail: solve.message };
	return { ...base, status: "active", detail: solve.message };
}

export function workflowStages(input: StageInput): { stages: StageState[]; current?: StageId } {
	const s = (id: StageId, status: StageStatus, detail: string, evidence: string[] = []): StageState => ({ id, label: STAGE_LABELS[id], status, detail, evidence });
	const decided = (stage: StageId) => input.decisions.filter((d) => d.stage === stage);
	const spec = input.spec;

	// Plan: the question, target quantities and acceptance criteria are agreed.
	const goals = spec?.goals;
	const acceptance = input.draftFields?.filter((f) => f.category === "acceptance" && f.status !== "missing" && f.candidates.length > 0) ?? [];
	const planDecisions = decided("plan").filter((d) => d.kind === "decision" || d.kind === "user-confirmation");
	const plan = input.plan
		? s("plan", "done", `Plan v${input.plan.version} agreed: ${input.plan.question} (${input.plan.targets} target${input.plan.targets === 1 ? "" : "s"}; check_acceptance judges runs by it).`, [`analysis plan v${input.plan.version}`, ...planDecisions.map((d) => d.id)])
		: goals || acceptance.length || planDecisions.length
		? s("plan", "done", goals ? "Goals are set: the objective and limits every run is judged by." : acceptance.length ? `Acceptance criteria recorded: ${acceptance.map((f) => f.label).join(", ")}.` : `Agreed: ${planDecisions.at(-1)!.summary}`, [...planDecisions.map((d) => d.id)])
		: s("plan", "open", "Agree the engineering question, the target quantities and how good the answer must be.");

	// Geometry: built-in shapes need none; CAD follows its review, else the bodies listed in a valid spec.
	const kind = spec?.geometry.kind ?? input.draftGeometryKind;
	let geometry: StageState;
	if (kind && kind !== "cad") geometry = s("geometry", "notApplicable", "A built-in parametric shape: no CAD to inspect or repair.");
	else if (input.cadStage && CAD_BLOCKED.has(input.cadStage)) geometry = s("geometry", "blocked", input.cadMessage ?? `The CAD review stopped (${input.cadStage}).`);
	else if (input.cadStage && CAD_ACTIVE.has(input.cadStage)) geometry = s("geometry", "active", input.cadMessage ?? `The CAD review is at '${input.cadStage}'.`);
	else if (input.cadStage && CAD_DONE.has(input.cadStage)) geometry = s("geometry", "done", "The reviewed CAD candidate is adopted.");
	else if (spec?.geometry.kind === "cad") geometry = s("geometry", "done", `${spec.geometry.file}: every body is mapped in a valid setup.`);
	else if (kind === "cad") geometry = s("geometry", "active", "The STEP is selected; inspection and body mapping are not complete.");
	else geometry = s("geometry", "open", "No geometry chosen yet.");

	// Mapping: materials, roles, heat and boundaries are complete and the user confirmed them.
	let mapping: StageState;
	if (spec && input.confirmed) mapping = s("mapping", "done", "Materials, heat loads and boundaries are complete and confirmed.", input.specHash ? [`spec ${input.specHash.slice(0, 12)}`] : []);
	else if (spec) mapping = s("mapping", "active", "The setup is complete and waits for the user's confirmation.");
	else if (input.specErrors.length && (kind || input.draftFields?.length)) mapping = s("mapping", "active", `Still missing or inconsistent: ${input.specErrors.slice(0, 3).join("; ")}${input.specErrors.length > 3 ? ` (+${input.specErrors.length - 3} more)` : ""}.`);
	else mapping = s("mapping", "open", "Assign materials, heat loads and boundaries to the model's parts and faces.");

	// Mesh.
	const prep = input.preparation;
	let mesh: StageState;
	if (input.residentCloud) mesh = residentMeshStage(input.residentCloud.mesh);
	else if (input.savedMeshCaseId) mesh = s("mesh", "done", "The checked Case passed strict checkMesh for the current setup.", [input.savedMeshCaseId]);
	else if (input.meshed || prep?.stage === "mesh_ready" || ["mesh_ready", "starting", "running", "verified"].includes(input.run?.state ?? "")) mesh = s("mesh", "done", "The mesh passed checkMesh for the current setup.");
	else if(input.reviewMesh)mesh={...s("mesh",["failed","stale"].includes(input.reviewMesh.phase)?"blocked":"active",input.reviewMesh.detail,input.reviewMesh.evidence),progressLabel:input.reviewMesh.label};
	else if (input.meshFailure || prep?.meshFailed) mesh = s("mesh", "blocked", input.meshFailure ?? prep!.message);
	else if (prep && prep.stage !== "cancelled") mesh = s("mesh", prep.stage === "blocked" ? "blocked" : "active", prep.message);
	else mesh = s("mesh", "open", "No mesh for the current setup.");

	// Solve and verify.
	const run = input.run;
	const runEvidence = run?.runId ? [run.runId] : [];
	let solve: StageState;
	let verify: StageState;
	if (input.residentCloud && !run) {
		solve = residentSolveStage(input.residentCloud);
		verify = s("verify", "open", solve.status === "done" ? "Download and verify the full result before reporting." : "Checks follow a finished run.",
			solve.status === "done" ? solve.evidence : []);
	} else if (!run) {
		solve = input.reviewMesh&&!input.meshed&&!input.savedMeshCaseId?s("solve","blocked","The review grid is not an accepted solver/export mesh. Resolve CAD fidelity, contact physics and final mesh acceptance through the existing gates."):s("solve", "open", "No run yet.");
		verify = s("verify", "open", "Checks follow a finished run.");
	} else if (["converged", "stopped", "verified"].includes(run.state) || (run.state === "uncertain" && run.checks)) {
		solve = s("solve", "done", run.state === "stopped" ? "The run was stopped; its last state is kept." : "The run settled.", runEvidence);
		const checks = run.checks;
		if (!checks) verify = s("verify", "active", "The run finished; its checks have not been read yet.", runEvidence);
		else {
			const failed = checks.filter((c) => c.status === "fail");
			const notes = checks.filter((c) => c.status === "warning");
			verify = failed.length
				? s("verify", "blocked", `Checks failed: ${failed.map((c) => c.name).join(", ")}. Do not report these numbers as results.`, runEvidence)
				: s("verify", "done", notes.length ? `Checks pass, with notes: ${notes.map((c) => c.name).join(", ")}.` : "Every check passes.", runEvidence);
		}
	} else if (["diverged", "failed"].includes(run.state)) {
		solve = s("solve", "blocked", `The run ${run.state}.`, runEvidence);
		verify = s("verify", "open", "Checks follow a finished run.");
	} else {
		solve = s("solve", "active", `The run is ${run.state}.`, runEvidence);
		verify = s("verify", "open", "Checks follow a finished run.");
	}

	const report = !input.reportSupported
		? s("report", "unavailable", "Report generation is the next development phase.")
		: input.report
			? s("report", "done", "A report exists for the latest verified run.", [input.report.id])
			: s("report", "open", verify.status === "done" ? "Ready: the latest run is verified." : "A report follows a verified run.");

	const stages = [plan, geometry, mapping, mesh, solve, verify, report];
	// The stage to work on: the first one, after the plan, that is neither done nor not applicable;
	// an open plan is advisory and does not hold the others back.
	const current = input.residentCloud && !run ? (solve.status === "done" ? "verify" : "solve") : stages.slice(1).find((x) => x.status !== "done" && x.status !== "notApplicable" && x.status !== "unavailable")?.id ?? (plan.status === "open" ? "plan" : undefined);
	return { stages, current };
}

/** Plain text for the assistant. */
export function stagesText(result: ReturnType<typeof workflowStages>): string {
	const mark: Record<StageStatus, string> = { done: "DONE", active: "ACTIVE", blocked: "BLOCKED", open: "OPEN", notApplicable: "N/A", unavailable: "NOT YET" };
	return [
		...result.stages.map((x) => `${mark[x.status].padEnd(7)} ${x.label}: ${x.detail}${x.evidence.length ? ` [${x.evidence.join(", ")}]` : ""}${x.id === result.current ? "  ← current" : ""}`),
	].join("\n");
}
