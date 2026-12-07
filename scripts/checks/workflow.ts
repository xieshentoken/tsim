/**
 * Offline checks for the workflow stages (src/workflow/stages.ts), the decision log
 * (src/workflow/decisions.ts) and the agent tools that read and write them.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, realpathSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectState } from "../../src/agent/project-state.ts";
import { createThermalTools } from "../../src/agent/tools.ts";
import { stageInputFromState, taskStages } from "../../src/agent/workflow-tools.ts";
import { DecisionLog } from "../../src/workflow/decisions.ts";
import { workflowStages, type StageInput } from "../../src/workflow/stages.ts";
import type { SimulationSpec } from "../../src/spec/schema.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;

const statusOf = (r: ReturnType<typeof workflowStages>) => Object.fromEntries(r.stages.map((s) => [s.id, s.status]));
const base = (over: Partial<StageInput> = {}): StageInput => ({ specErrors: [], confirmed: false, meshed: false, decisions: [], reportSupported: false, ...over });
const call = async (tool: { execute: (...a: never[]) => unknown }, params: object) =>
	(await (tool.execute as (...a: unknown[]) => Promise<{ content: Array<{ text: string }>; details: unknown }>)("1", params, undefined, undefined, undefined));

export function workflowChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("workflow stages: a built-in shape needs no CAD; the setup waits for confirmation; an open plan is advisory", () => {
		const spec = tutorial("01-tim-stack");
		const r = workflowStages(base({ spec, specHash: "abc" }));
		assert.deepEqual(statusOf(r), { plan: "open", geometry: "notApplicable", mapping: "active", mesh: "open", solve: "open", verify: "open", report: "unavailable" });
		assert.equal(r.current, "mapping");
		const empty = workflowStages(base());
		assert.equal(statusOf(empty).geometry, "open");
		assert.equal(statusOf(empty).mapping, "open");
	});

	check("workflow stages: a verified run completes solve and verify; a failed check blocks verify and names it; goals complete the plan", () => {
		const spec = { ...tutorial("01-tim-stack"), goals: { objective: { quantity: "maxSurfaceC" as const, sense: "minimize" as const }, limits: [] } };
		const ok = workflowStages(base({ spec, confirmed: true, meshed: true, run: { runId: "r1", state: "converged", checks: [{ name: "Energy balance", status: "pass" }, { name: "Mesh resolution", status: "warning" }] } }));
		assert.deepEqual(statusOf(ok), { plan: "done", geometry: "notApplicable", mapping: "done", mesh: "done", solve: "done", verify: "done", report: "unavailable" });
		assert.equal(ok.current, undefined, "nothing left that the app can do yet");
		assert.match(ok.stages.find((s) => s.id === "verify")!.detail, /with notes: Mesh resolution/);
		const failed = workflowStages(base({ spec, confirmed: true, meshed: true, run: { runId: "r1", state: "converged", checks: [{ name: "Energy balance", status: "fail" }] } }));
		assert.equal(statusOf(failed).verify, "blocked");
		assert.equal(failed.current, "verify");
		assert.match(failed.stages.find((s) => s.id === "verify")!.detail, /Energy balance.*Do not report/);
		const unread = workflowStages(base({ spec, confirmed: true, meshed: true, run: { runId: "r1", state: "converged" } }));
		assert.equal(statusOf(unread).verify, "active", "a finished run whose checks were not read is not verified");
		const diverged = workflowStages(base({ spec, confirmed: true, meshed: true, run: { runId: "r1", state: "diverged" } }));
		assert.equal(statusOf(diverged).solve, "blocked");
		const report = workflowStages(base({ spec, confirmed: true, meshed: true, reportSupported: true, run: { runId: "r1", state: "converged", checks: [] } }));
		assert.equal(report.current, "report");
	});

	check("workflow stages: a CAD review sets the geometry stage; a mesh failure blocks the mesh stage with its reason", () => {
		assert.equal(statusOf(workflowStages(base({ draftGeometryKind: "cad" }))).geometry, "active");
		const blocked = workflowStages(base({ draftGeometryKind: "cad", cadStage: "blocked", cadMessage: "Self-intersection in BASE (face 12)." }));
		assert.equal(statusOf(blocked).geometry, "blocked");
		assert.match(blocked.stages[1].detail, /face 12/);
		assert.equal(statusOf(workflowStages(base({ draftGeometryKind: "cad", cadStage: "adopted" }))).geometry, "done");
		const mesh = workflowStages(base({ draftGeometryKind: "cad", meshFailure: "checkMesh refused the mesh: 14 bad cells" }));
		assert.equal(statusOf(mesh).mesh, "blocked");
	});

	check("workflow stages from the agent's state: confirmation and runs count only for the current setup", () => {
		const state = new ProjectState("/tmp/project", "v2512");
		state.draft = tutorial("01-tim-stack") as never;
		state.markConfirmed();
		state.noteRun("r1", "converged");
		state.noteChecks("r1", [{ name: "Energy balance", status: "pass" }]);
		let r = workflowStages(stageInputFromState(state));
		assert.equal(statusOf(r).mapping, "done");
		assert.equal(statusOf(r).verify, "done");
		state.applyChanges([{ path: "/heatSources", value: [], source: "user", rationale: "test" }]);
		(state.draft as { boundaries: Array<{ condition: { wPerM2?: number } }> }).boundaries[0].condition.wPerM2 = 1e5;
		r = workflowStages(stageInputFromState(state));
		assert.equal(statusOf(r).mapping, "active", "a changed setup needs a new confirmation");
		assert.equal(statusOf(r).solve, "open", "the earlier run belongs to the earlier setup");
	});

	check("decision log: agent entries need evidence and a rationale, only the app records the user's confirmations, torn lines are skipped", () => {
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "decisions-"));
		try {
			const log = new DecisionLog(dir, "task-1");
			assert.throws(() => log.append({ stage: "mesh", kind: "decision", by: "agent", summary: "Prism mesh", evidence: [] }), /evidence/);
			assert.throws(() => log.append({ stage: "mesh", kind: "decision", by: "agent", summary: "Prism mesh", evidence: ["run r1"] }), /rationale/);
			assert.throws(() => log.append({ stage: "mesh", kind: "user-confirmation", by: "agent", summary: "Approved", evidence: ["x"] }), /Only the app/);
			assert.throws(() => log.append({ stage: "nope" as never, kind: "finding", by: "agent", summary: "x", evidence: ["x"] }), /Unknown stage/);
			assert.throws(() => new DecisionLog(dir, "../escape"), /Invalid task ID/);
			const a = log.append({ stage: "mesh", kind: "decision", by: "agent", summary: "Extruded prisms, 3 cells per pin gap", rationale: "Pins are straight prisms; tetrahedra need 5× the cells.", alternatives: ["tetrahedra"], evidence: ["layer analysis 4f2c"] });
			log.append({ stage: "mapping", kind: "user-confirmation", by: "user", summary: "The user confirmed the setup.", evidence: ["spec abc"] });
			appendFileSync(log.file, '{"id":"torn","stage":"me');
			const listed = new DecisionLog(dir, "task-1").list();
			assert.deepEqual(listed.map((d) => d.id), [a.id, listed[1].id]);
			assert.equal(listed[0].alternatives?.[0], "tetrahedra");
			assert.ok(existsSync(join(dir, ".thermal", "decisions", "task-1.jsonl")));
			assert.equal(log.note({ stage: "mesh", kind: "decision", by: "agent", summary: "", evidence: [] }), undefined, "note() never throws");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	check("workflow tools: record_decision logs with the spec hash, workflow_status lists stages and decisions, review confirmations are logged", async () => {
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "wf-tools-"));
		try {
			const state = new ProjectState(dir, "v2512");
			state.draft = tutorial("01-tim-stack") as never;
			const decisions = new DecisionLog(dir, "task-1");
			const link = { decisions, stageExtras: async () => ({}) };
			const ui = { reviewSpec: async () => ({ confirmed: true }) } as never;
			const tools = new Map(createThermalTools({ engine: {} as never, ui, state, workflow: link }).map((t) => [t.name, t]));
			assert.ok(tools.has("workflow_status") && tools.has("record_decision"));
			const recorded = await call(tools.get("record_decision")!, { stage: "plan", kind: "decision", summary: "Target: heated-face temperature within 1 K", rationale: "The user compares TIMs by junction temperature.", evidence: ["user message: 'which TIM keeps the chip coolest'"] });
			assert.match(recorded.content[0].text, /Recorded plan\/decision/);
			assert.equal(decisions.list()[0].specHash, state.hash());
			await call(tools.get("review_spec")!, { summary: "TIM stack, 100 W" });
			const logged = decisions.list().at(-1)!;
			assert.deepEqual([logged.stage, logged.kind, logged.by], ["mapping", "user-confirmation", "user"]);
			const status = await call(tools.get("workflow_status")!, {});
			assert.match(status.content[0].text, /DONE\s+Plan: Agreed: Target/);
			assert.match(status.content[0].text, /DONE\s+Mapping/);
			assert.match(status.content[0].text, /user-confirmation by user: The user confirmed the setup/);
			const r = await taskStages(state, link);
			assert.equal(r.current, "mesh");
			// Without a task workflow the tools still answer, from the agent's state alone.
			const bare = new Map(createThermalTools({ engine: {} as never, ui, state }).map((t) => [t.name, t]));
			await assert.rejects(call(bare.get("record_decision")!, { stage: "plan", kind: "finding", summary: "x", evidence: ["y"] }), /no decision log/);
			assert.match((await call(bare.get("workflow_status")!, {})).content[0].text, /No decision log/);
			assert.ok(!readFileSync(decisions.file, "utf8").includes("undefined"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
