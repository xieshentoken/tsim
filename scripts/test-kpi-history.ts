import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kpiHistoryContext, loadKpiHistory, recordKpiHistory, withKpiHistory } from "../src/engine/acceleration/kpi-history.ts";
import { estimator, planner, setUp, variablesFrom } from "../src/engine/optimize.ts";
import type { OptimizationInfo, Study, VariantResult } from "../src/engine/study.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const project = mkdtempSync(join(tmpdir(), "thermal-kpi-history-"));
try {
	const spec = JSON.parse(readFileSync(new URL("fixtures/examples/cold-plate.spec.json", import.meta.url), "utf8")) as SimulationSpec;
	mkdirSync(join(project, "cad"));
	writeFileSync(join(project, "cad/cold-plate-assembly.step"), "synthetic CAD identity; not a meshable STEP");
	const variables = [{ name: "flow L/min", paths: ["/boundaries/0/condition/flow/litersPerMin"], min: 0.1, max: 2 }];
	const context = await kpiHistoryContext(project, spec, variables);
	const eligible: VariantResult = { label: "prior", changes: [], state: "converged", runId: "old-run", verified: true,
		point: { "flow L/min": 1 }, summary: { maxSurfaceC: 60, pressureDropPa: 300 }, hand: { values: { maxSurfaceC: 55, pressureDropPa: 200 }, ref: 25 } };
	const study: Study = { id: "old-study", title: "old", createdAt: new Date().toISOString(), state: "finished", variants: [eligible,
		{ ...eligible, runId: "warn", warnings: ["continuity high"] }, { ...eligible, runId: "fail", state: "failed" },
		{ ...eligible, runId: "outside", point: { "flow L/min": 3 } }, { ...eligible, runId: "nonfinite", summary: { maxSurfaceC: Infinity } }] };
	recordKpiHistory(context, study);
	assert.deepEqual(loadKpiHistory(context).variants.map(v => v.runId), ["old-run"]);
	recordKpiHistory(context, { ...study, variants: [{ ...eligible, summary: { maxSurfaceC: 999 } }] });
	assert.equal(loadKpiHistory(context).variants[0].summary?.maxSurfaceC, 60, "persisted evidence cannot be overwritten");
	const newTitle = { ...spec, title: "other title", goals: { objective: { quantity: "maxTemperatureC" as const, sense: "minimize" as const }, limits: [] } };
	assert.equal((await kpiHistoryContext(project, newTitle, variables)).familyHash, context.familyHash, "objective and title do not alter physics");
	const newBoundary = structuredClone(spec);
	(newBoundary.boundaries[0].condition as { temperatureC: number }).temperatureC = 30;
	assert.notEqual((await kpiHistoryContext(project, newBoundary, variables)).familyHash, context.familyHash, "fixed BC changes invalidate history");
	writeFileSync(join(project, "cad/cold-plate-assembly.step"), "changed CAD bytes at the same path");
	assert.notEqual((await kpiHistoryContext(project, spec, variables)).familyHash, context.familyHash, "file identity is content based");
	const goals = newTitle.goals;
	const vars = variablesFrom(newTitle, variables, () => undefined);
	const setup = setUp(newTitle, goals, vars, {});
	const info: OptimizationInfo = { variables: variables.map(v => ({ ...v, seen: true })), budgetRuns: 2, screened: setup.screened.length, feasibleScreened: 0, status: "ready" };
	const next = withKpiHistory(undefined, planner(goals, setup, info, { budgetRuns: 2, priorResults: [eligible], estimate: estimator(newTitle, setup, {}) }));
	const baseline = await next({ ...study, id: "new-study", state: "running", variants: [] });
	assert.ok(baseline && baseline.label.startsWith("baseline:"));
	assert.deepEqual(baseline.changes, [], "history must not replace the freshly solved baseline");
	const dir = join(project, ".thermal/acceleration/kpi-history", context.familyHash);
	const path = join(dir, readdirSync(dir)[0]);
	const damaged = JSON.parse(readFileSync(path, "utf8")); damaged.variant.summary.maxSurfaceC = 1;
	writeFileSync(path, JSON.stringify(damaged));
	assert.equal(loadKpiHistory(context).variants.length, 0, "tampering is detected before reuse");
	assert.equal(loadKpiHistory(context).warnings.length, 1);
	console.log("ok KPI history: family/CAD/BC identity, warning and range rejection, immutable evidence, checksum, fresh baseline and independent run budget");
} finally { rmSync(project, { recursive: true, force: true }); }
