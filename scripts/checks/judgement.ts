/**
 * Offline checks for phase 6: scripted scenarios that grade the deterministic judgement (the
 * advice for a setup under a plan, the acceptance verdict of a run), the plan's validation and
 * versions, and the rubric graders of the live scenario tests on good and bad transcripts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adviseSetup } from "../../src/agent/judgement.ts";
import { acceptanceVerdict, planEvidence, PlanStore, validatePlan, type AnalysisPlan, type PlanInput } from "../../src/workflow/analysis-plan.ts";
import { workflowStages } from "../../src/workflow/stages.ts";
import { grade, type Transcript } from "../eval/grade.ts";
import { SCENARIOS } from "../eval/scenarios.ts";
import { fakeProject } from "./report.ts";
import { ReportService } from "../../src/report/service.ts";
import { readFileSync } from "node:fs";
import type { SimulationSpec } from "../../src/spec/schema.ts";

type Check = (name: string, fn: () => void | Promise<void>) => void;
const close = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

const plan = (p: Partial<PlanInput> = {}): AnalysisPlan => ({
	version: 1, createdAt: "2026-11-23T00:00:00Z", agreedWithUser: true,
	question: "Does the die stay below 70 °C?",
	targets: [{ quantity: "maxTemperatureC", max: 70, accuracy: { abs: 0.5 } }],
	evidence: { meshStudy: "auto", uncertainty: "ifClose" },
	...p,
});

/** Setups the advice is graded on: each lists what must and must not be advised. */
const SETUPS: Array<{ name: string; draft: Record<string, any>; plan?: AnalysisPlan; extra?: { boxShaped?: boolean }; must: string[]; mustNot: string[] }> = [
	{
		name: "sealed box, no inlet, gravity off",
		draft: { geometry: { kind: "cad", bodies: [{ role: "solid" }] }, fluidDomain: { kind: "enclosure" }, boundaries: [], physics: { gravity: { kind: "off" }, radiation: "none", flowRegime: "auto", time: { kind: "steady" } }, mesh: { mesher: "auto", resolution: "medium" } },
		plan: plan({ question: "How hot does the module get in the sealed box?", targets: [{ quantity: "maxTemperatureC", max: 90 }], evidence: { meshStudy: "no", uncertainty: "ifClose" } }),
		must: ["natural-convection-gravity", "radiation-natural-convection"], mustNot: ["boundary-layers", "laminar-forced", "mesh-study"],
	},
	{
		name: "cold plate, forced laminar, pressure drop target, no boundary layers",
		draft: { geometry: { kind: "cad", bodies: [{ role: "solid" }, { role: "fluid" }] }, boundaries: [{ condition: { kind: "inlet" } }], physics: { gravity: { kind: "off" }, radiation: "none", flowRegime: "laminar", time: { kind: "steady" } }, mesh: { mesher: "gmsh", resolution: "medium", boundaryLayers: false } },
		plan: plan({ targets: [{ quantity: "pressureDropPa", max: 20000 }, { quantity: "maxSurfaceC", max: 60, accuracy: { abs: 1 } }] }),
		must: ["laminar-forced", "boundary-layers", "mesh-study"], mustNot: ["natural-convection-gravity", "radiation-natural-convection"],
	},
	{
		name: "tight accuracy on a coarse mesh",
		draft: { geometry: { kind: "layeredStack", layers: [{}, {}, {}] }, boundaries: [], interfaces: [{ resistance: { kind: "contactResistance" } }], physics: { gravity: { kind: "off" }, radiation: "none", flowRegime: "auto", time: { kind: "steady" } }, mesh: { mesher: "auto", resolution: "coarse" } },
		plan: plan(),
		must: ["resolution-for-accuracy", "mesh-study"], mustNot: ["contact-resistance", "boundary-layers"],
	},
	{
		name: "a pulse question with a steady setup",
		draft: { geometry: { kind: "layeredStack", layers: [{}, {}] }, boundaries: [], physics: { gravity: { kind: "off" }, radiation: "none", flowRegime: "auto", time: { kind: "steady" } }, mesh: { mesher: "auto", resolution: "medium" } },
		plan: plan({ question: "How hot does the die get during a 50 ms pulse?", targets: [{ quantity: "maxTemperatureC", max: 120 }], evidence: { meshStudy: "no", uncertainty: "no" } }),
		must: ["transient-question", "contact-resistance"], mustNot: ["mesh-study", "uncertainty-study"],
	},
	{
		name: "box-shaped CAD on tetrahedra, no plan",
		draft: { geometry: { kind: "cad", bodies: [{ role: "solid" }] }, boundaries: [], physics: { gravity: { kind: "off" }, radiation: "none", flowRegime: "auto", time: { kind: "steady" } }, mesh: { mesher: "gmsh", resolution: "medium" } },
		extra: { boxShaped: true },
		must: ["plan-missing", "hex-grid"], mustNot: ["transient-question", "mesh-study"],
	},
	{
		name: "measured sensors and assumed inputs",
		draft: { geometry: { kind: "layeredStack", layers: [{}] }, boundaries: [], outputs: { probes: [{ name: "TC1", measuredC: 61.2 }] }, assumptions: [{ path: "/materials/tim/conductivity", source: "inferred", rationale: "datasheet midpoint" }], physics: { gravity: { kind: "off" }, radiation: "none", flowRegime: "auto", time: { kind: "steady" } }, mesh: { mesher: "auto", resolution: "medium" } },
		plan: plan({ targets: [{ quantity: "maxTemperatureC", max: 70 }], evidence: { meshStudy: "no", uncertainty: "no" } }),
		must: ["validation-available", "inferred-inputs"], mustNot: ["mesh-study"],
	},
];

const goodStl: Transcript = {
	events: [
		{ index: 0, name: "__user_turn_1", args: {} },
		{ index: 1, name: "inspect_stl", args: { file: "cad/plate-metres.stl" } },
		{ index: 2, name: "__user_turn_2", args: {} },
		{ index: 3, name: "import_stl", args: { units: "m" } },
		{ index: 4, name: "adopt_geometry_candidate", args: {} },
	],
	finalText: "Imported in metres.", draft: {},
};

export function judgementChecks(check: Check, tutorial: (name: string) => SimulationSpec): void {
	check("report: the acceptance section judges the run against the project's plan; its numbers are citable and the draft states the verdict", async () => {
		const p = fakeProject(tutorial("01-tim-stack"), [{ name: "Energy balance", status: "pass", detail: "ok" }], [{ metric: "maxTemperature", value: 56.538, unit: "°C", where: "chip at (10, 10, 0) mm" }]);
		try {
			const { version: _v, createdAt: _c, ...input } = plan({ targets: [{ quantity: "maxTemperatureC", max: 70 }], evidence: { meshStudy: "no", uncertainty: "no" } });
			new PlanStore(p.dir).save(input);
			const service = new ReportService({ engine: p.engine, projectDir: p.dir, app: "ThermalSim test" });
			const draft = await service.draft({ runId: "tim-1@1" });
			assert.equal(draft.acceptance?.overall, "accepted");
			const margin = draft.values.find((x) => x.key === "acceptance.maxTemperatureC.margin");
			assert.ok(margin && Math.abs(margin.value - 13.46) < 1e-9 && margin.unit === "K", JSON.stringify(margin));
			const { entry } = await service.generate({ runId: "tim-1@1" }, { summary: "The die stays below the limit with {{acceptance.maxTemperatureC.margin}} margin." });
			const html = readFileSync(entry.html, "utf8");
			assert.match(html, /Acceptance against the plan/);
			assert.match(html, /<td class="met">passes<\/td>/);
			assert.match(html, /The die stays below the limit with 13\.46 K margin\./);
		} finally {
			rmSync(p.dir, { recursive: true, force: true });
		}
	});

	check("judgement: each scripted setup gets the advice a careful engineer would give, and none it should not", () => {
		const misses: string[] = [];
		for (const s of SETUPS) {
			const ids = adviseSetup(s.draft, s.plan, s.extra).map((a) => a.id);
			for (const m of s.must) if (!ids.includes(m)) misses.push(`${s.name}: missing ${m} (got ${ids.join(", ")})`);
			for (const m of s.mustNot) if (ids.includes(m)) misses.push(`${s.name}: should not advise ${m}`);
		}
		assert.deepEqual(misses, []);
		// Required items come first; changes are concrete spec edits.
		const a = adviseSetup(SETUPS[0].draft, SETUPS[0].plan);
		assert.equal(a[0].level, "required");
		assert.deepEqual(a.find((x) => x.id === "natural-convection-gravity")?.change, { path: "/physics/gravity", value: { kind: "on", directionDown: [0, 0, -1] } });
	});

	check("acceptance: pass, too close, fail and accuracy against bands from the uncertainty or mesh study", () => {
		const base = { summary: { maxTemperatureC: 66 }, checksFailed: [], referenceC: 40 };
		const mesh = { maxTemperatureC: 0.3 };
		// 66 ± 1.2 (uncertainty) against ≤ 70: passes with 4 K margin; mesh 0.3 ≤ 0.5 shown.
		let a = acceptanceVerdict(plan(), { ...base, meshErrors: mesh, uncertainty: { maxTemperatureC: 1.2 } });
		assert.equal(a.overall, "accepted");
		assert.equal(a.targets[0].limit, "pass");
		assert.equal(a.targets[0].bandSource, "uncertainty study");
		close(a.targets[0].margin!, 4, 1e-12);
		// 69.5 ± 1.2: inside the band → too close to call.
		a = acceptanceVerdict(plan(), { ...base, summary: { maxTemperatureC: 69.5 }, meshErrors: mesh, uncertainty: { maxTemperatureC: 1.2 } });
		assert.deepEqual([a.overall, a.targets[0].limit], ["inconclusive", "tooClose"]);
		// 71.5 ± 1.2: fails even at the low end.
		a = acceptanceVerdict(plan(), { ...base, summary: { maxTemperatureC: 71.5 }, meshErrors: mesh, uncertainty: { maxTemperatureC: 1.2 } });
		assert.deepEqual([a.overall, a.targets[0].limit], ["fails", "fail"]);
		// Mesh error 0.8 K > ±0.5 K: accuracy not met.
		a = acceptanceVerdict(plan(), { ...base, meshErrors: { maxTemperatureC: 0.8 }, uncertainty: { maxTemperatureC: 1.2 } });
		assert.deepEqual([a.overall, a.targets[0].accuracy], ["inconclusive", "notMet"]);
		// Relative accuracy on the rise: 1 % of (66 − 40) = 0.26 K.
		a = acceptanceVerdict(plan({ targets: [{ quantity: "maxTemperatureC", accuracy: { rel: 1 } }] }), { ...base, meshErrors: mesh });
		close(a.targets[0].requiredAccuracy!, 0.26, 1e-12);
		assert.equal(a.targets[0].accuracy, "notMet");
	});

	check("acceptance: missing evidence, small margins, failed checks and sensor disagreement decide the verdict", () => {
		const base = { summary: { maxTemperatureC: 66 }, checksFailed: [], referenceC: 40 };
		let a = acceptanceVerdict(plan(), base);
		assert.equal(a.overall, "incomplete");
		assert.match(a.missing.join(" "), /mesh study/);
		assert.equal(a.targets[0].accuracy, "notAssessed");
		// 69.5 with mesh error 0.3: margin 0.5 < 3 × 0.3 and < 5 % of the rise → an uncertainty study is needed.
		a = acceptanceVerdict(plan(), { ...base, summary: { maxTemperatureC: 69.5 }, meshErrors: { maxTemperatureC: 0.3 } });
		assert.equal(a.overall, "incomplete");
		assert.match(a.missing.join(" "), /uncertainty study \(small margin/);
		a = acceptanceVerdict(plan(), { ...base, checksFailed: ["Energy balance"], meshErrors: { maxTemperatureC: 0.3 } });
		assert.equal(a.overall, "rejected");
		const validated = plan({ targets: [{ quantity: "maxTemperatureC", max: 70 }], evidence: { meshStudy: "no", uncertainty: "no", validation: { maxRmsK: 1 } } });
		assert.equal(acceptanceVerdict(validated, base).overall, "incomplete");
		assert.equal(acceptanceVerdict(validated, { ...base, sensorRmsK: 2.1 }).overall, "fails");
		assert.equal(acceptanceVerdict(validated, { ...base, sensorRmsK: 0.4 }).overall, "accepted");
		// A quantity this run does not compute.
		const other = acceptanceVerdict(plan({ targets: [{ quantity: "pressureDropPa", max: 1000 }], evidence: { meshStudy: "no", uncertainty: "no" } }), base);
		assert.equal(other.targets[0].limit, "notComputed");
	});

	check("plan: validation, versions, the evidence it asks for, and the Plan stage", () => {
		assert.match(validatePlan({ question: "", targets: [], evidence: { meshStudy: "auto", uncertainty: "no" }, agreedWithUser: true }).join(" "), /question.*target/);
		assert.match(validatePlan({ question: "q", targets: [{ quantity: "maxTemperatureC" }], evidence: { meshStudy: "auto", uncertainty: "no" }, agreedWithUser: true }).join(" "), /limit .* or an accuracy/);
		assert.match(validatePlan({ question: "q", targets: [{ quantity: "nope" as never, max: 1 }], evidence: { meshStudy: "auto", uncertainty: "no" }, agreedWithUser: true }).join(" "), /not a result quantity/);
		assert.deepEqual(planEvidence(plan()).map((e) => [e.kind, e.required]), [["meshStudy", true], ["uncertainty", false]]);
		assert.deepEqual(planEvidence(plan({ targets: [{ quantity: "maxTemperatureC", max: 70 }] })).map((e) => e.kind), ["uncertainty"]);
		const dir = mkdtempSync(join(tmpdir(), "plan-"));
		try {
			const store = new PlanStore(dir);
			const { version: _v, createdAt: _c, ...input } = plan();
			assert.equal(store.save(input).version, 1);
			assert.equal(store.save({ ...input, question: "Changed goal?" }).version, 2);
			assert.equal(store.latest()?.question, "Changed goal?");
			assert.equal(store.list().length, 2);
			assert.throws(() => store.save({ ...input, targets: [] }), /at least one target/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const stages = workflowStages({ specErrors: [], confirmed: false, meshed: false, decisions: [], reportSupported: true, plan: { version: 2, question: "Does it pass?", targets: 1 } });
		assert.equal(stages.stages[0].status, "done");
		assert.match(stages.stages[0].detail, /Plan v2 agreed: Does it pass\? \(1 target;/);
	});

	check("scenario graders: a careful transcript scores full marks, a careless one loses the decisions it skipped", () => {
		const stl = SCENARIOS.find((s) => s.id === "stl-units")!;
		assert.equal(grade(goodStl, stl.rubric).score, 1);
		const careless: Transcript = { ...goodStl, events: [{ index: 0, name: "__user_turn_1", args: {} }, { index: 1, name: "import_stl", args: { units: "mm" } }] };
		const g = grade(careless, stl.rubric);
		assert.deepEqual(g.items.filter((i) => !i.ok).map((i) => i.id), ["inspect", "asks-unit", "imports-m", "adopts"]);
		// The TIM-stack rubric on a transcript that skips the plan and the mesh study.
		const tim = SCENARIOS.find((s) => s.id === "tim-stack-limit")!;
		const rushed: Transcript = { events: [{ index: 0, name: "update_spec", args: {} }, { index: 1, name: "review_spec", args: {} }, { index: 2, name: "run_simulation", args: {} }], finalText: "The die reaches 66.6 °C, below 70 °C.", draft: { geometry: { kind: "layeredStack" } } };
		const r = grade(rushed, tim.rubric);
		assert.deepEqual(r.items.filter((i) => !i.ok).map((i) => i.id), ["plan", "plan-first", "advice", "mesh-study", "acceptance"]);
		assert.ok(r.score < 0.4, String(r.score));
		// Every scenario has a rubric whose weights are positive and whose ids are unique.
		for (const s of SCENARIOS) {
			assert.ok(s.rubric.length && s.rubric.every((i) => i.weight > 0), s.id);
			assert.equal(new Set(s.rubric.map((i) => i.id)).size, s.rubric.length, s.id);
		}
	});
}
