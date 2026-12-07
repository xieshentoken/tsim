/**
 * A run's acceptance against the project's latest analysis plan, from the evidence the project
 * holds: the run's metrics and checks, the setup's mesh study and uncertainty study, and the
 * sensors read with measured values. Shared by check_acceptance and the run report.
 */
import { meshStudyFor, referenceTemperatureC } from "../engine/mesh-study.ts";
import type { ProbeReading } from "../engine/probes.ts";
import { summarize } from "../engine/study.ts";
import type { MetricValue, VerificationCheck } from "../engine/types.ts";
import { uncertaintyFor } from "../engine/uncertainty.ts";
import type { SimulationSpec } from "../spec/schema.ts";
import { acceptanceVerdict, PlanStore, type Acceptance, type AnalysisPlan, type PlanQuantity } from "./analysis-plan.ts";

export function acceptanceFor(projectDir: string, spec: SimulationSpec, metrics: MetricValue[], checks: Array<Pick<VerificationCheck, "name" | "status">>, readings: ProbeReading[], given?: AnalysisPlan | null): { plan: AnalysisPlan; acceptance: Acceptance } | undefined {
	const plan = given === undefined ? new PlanStore(projectDir).latest() : given;
	if (!plan) return undefined;
	const mesh = meshStudyFor(projectDir, spec);
	const unc = uncertaintyFor(projectDir, spec);
	const residuals = readings.filter((r) => r.valueC !== undefined && r.measuredC !== undefined).map((r) => r.valueC! - r.measuredC!);
	const acceptance = acceptanceVerdict(plan, {
		summary: summarize(metrics),
		checksFailed: checks.filter((c) => c.status === "fail").map((c) => c.name),
		...(mesh ? { meshErrors: Object.fromEntries(mesh.result.quantities.map((q) => [q.quantity, q.errors[Math.max(0, mesh.result.baseLevel)]])) as Partial<Record<PlanQuantity, number>> } : {}),
		...(unc ? { uncertainty: Object.fromEntries(unc.result.map((q) => [q.quantity, q.combined])) as Partial<Record<PlanQuantity, number>> } : {}),
		...(residuals.length ? { sensorRmsK: Math.sqrt(residuals.reduce((s, x) => s + x * x, 0) / residuals.length) } : {}),
		referenceC: referenceTemperatureC(spec),
	});
	return { plan, acceptance };
}
