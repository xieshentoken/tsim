import type { SimulationSpec } from "../../../spec/schema.ts";
import type { MetricValue } from "../../../engine/types.ts";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ChatItem } from "../../shared/api.ts";
import type { SimulationExecutionReceipt } from "../../shared/simulation-execution.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import type { SolverResultEvidence } from "../../shared/solver-result.ts";
import { nativeWorkflowMessage } from "../../shared/legacy-native-workflow-copy.ts";

export const SOLVER_RESULT_NOTICE = "thermal.solver-result";
type SolverResult = Extract<ChatItem, { kind: "solverResult" }>;

/** Region IDs are generated from exact saved body IDs; a wildcard does not identify one CAD component. */
export function savedHotspotComponent(hottest: MetricValue | undefined, spec: SimulationSpec | undefined): SolverResultEvidence["hottestComponent"] {
	if (!hottest?.where || spec?.geometry.kind !== "cad") return;
	const region = /^([a-z][a-zA-Z0-9_]*) at \(/.exec(hottest.where)?.[1];
	if (!region) return;
	const matches = spec.geometry.bodies.filter(body => body.id === region);
	if (matches.length !== 1 || matches[0]!.role === "ignore") return;
	const cadName = matches[0]!.cadName;
	if (!cadName.trim() || cadName.includes("*")) return;
	return { region, cadName };
}

/** Legacy notices may carry an explicit run ID without structured result evidence. */
export function solverResultItem(entry: { id: string; timestamp: string; data?: unknown }): SolverResult | undefined {
	const data = entry.data as { outcome?: unknown; text?: unknown; runId?: unknown; evidence?: SolverResultEvidence } | undefined;
	if (typeof data?.text !== "string" ||
		(data.outcome !== "completed" && data.outcome !== "failed" && data.outcome !== "stopped")) return;
	const evidence = data.evidence;
	const valid = evidence?.version === 1 && typeof evidence.scope?.project === "string" && typeof evidence.scope?.taskId === "string" &&
		typeof evidence.attemptId === "string" && typeof evidence.runId === "string" && typeof evidence.reportEligible === "boolean" &&
		typeof evidence.guidance === "string" && Array.isArray(evidence.checks) && evidence.checks.every(check =>
			check && typeof check.name === "string" && typeof check.detail === "string" && ["pass", "warning", "fail", "notApplicable"].includes(check.status)) &&
		(evidence.diagnostic === undefined || typeof evidence.diagnostic === "string") &&
		(!evidence.hottestComponent || typeof evidence.hottestComponent.region === "string" && typeof evidence.hottestComponent.cadName === "string") &&
		(!evidence.hottest || evidence.hottest.metric === "maxTemperature" && Number.isFinite(evidence.hottest.value) && typeof evidence.hottest.unit === "string" &&
			(evidence.hottest.where === undefined || typeof evidence.hottest.where === "string"));
	const runId = typeof data.runId === "string" && /^[A-Za-z0-9_-]{1,128}@[0-9]{1,16}$/.test(data.runId) ? data.runId : undefined;
	// Legacy application guidance is presented in English without rewriting saved notices or evidence.
	const text = data.text.split("\n").map(nativeWorkflowMessage).join("\n");
	const displayedEvidence = valid ? { ...evidence, guidance: nativeWorkflowMessage(evidence.guidance) } : undefined;
	return { kind: "solverResult", outcome: data.outcome, text, ...(runId && { runId }), ...(displayedEvidence ? { evidence: displayedEvidence } : {}), entryId: entry.id, timestamp: entry.timestamp };
}

export function recordSolverResult(manager: SessionManager, execution: SimulationExecutionReceipt | undefined, scope?: WorkflowScope, savedSpec?: SimulationSpec): SolverResult | undefined {
	if (!execution || (execution.stage !== "verified" && execution.stage !== "failed") || !execution.run) return;
	const { run, verification, stage } = execution;
	if (run.state !== "converged" && run.state !== "failed" && run.state !== "diverged" && run.state !== "stopped") return;
	if (stage === "verified" && run.state !== "converged") return;
	const previousEntry = manager.getEntries().findLast(entry => entry.type === "custom" && entry.customType === SOLVER_RESULT_NOTICE &&
		(entry.data as { runId?: unknown } | undefined)?.runId === run.runId);
	const previous = previousEntry?.type === "custom" ? previousEntry : undefined;
	// Preserve old receipts exactly; only the new structured form supports later verification updates.
	if (previous && !(previous.data as { evidence?: unknown } | undefined)?.evidence) return;

	const complete = stage === "verified" && !!verification?.some(check => check.status === "pass" || check.status === "warning") &&
		!verification.some(check => check.status === "fail") && !!execution.metrics?.length && execution.metrics.every(metric => Number.isFinite(metric.value));
	const outcome = complete ? "completed" : run.state === "stopped" ? "stopped" : "failed";
	const headline = outcome === "completed" ? "Simulation completed. Results passed verification."
		: outcome === "stopped" ? "Simulation stopped."
		: run.state === "converged" ? "Simulation finished, but result verification failed."
		: run.state === "diverged" ? "Simulation failed. The solver diverged." : "Simulation failed.";
	const checks = verification?.filter(check => check.status === "warning" || check.status === "fail") ?? [];
	const hottest = execution.metrics?.filter(metric => metric.metric === "maxTemperature" && Number.isFinite(metric.value))
		.reduce<(NonNullable<SimulationExecutionReceipt["metrics"]>)[number] | undefined>((best, metric) => !best || metric.value > best.value ? metric : best, undefined);
	const hottestComponent = savedHotspotComponent(hottest, savedSpec);
	const guidance = complete ? "Review the highest-temperature location and verification warnings. Export this run's simulation report manually when needed."
		: outcome === "stopped" ? "This run did not complete. Review the solver log and setup. Restarting the solver requires separate approval."
		: run.state === "diverged" ? "Review residuals, heat balance, material properties, and boundary conditions in Setup and diagnostics. Correct the issues, then approve solving separately."
		: "Review failed verification checks and solver diagnostics. Correct the issues, then approve solving separately. Reports require complete, verified results.";
	const text = [headline, `Run ${run.runId}`, hottest ? `Highest temperature: ${hottest.value} ${hottest.unit}${hottest.where ? ` · ${hottest.where}` : " · location unavailable"}` : "Highest temperature unavailable in the saved metrics.",
		...(hottestComponent ? [`CAD component: ${hottestComponent.cadName} (region ${hottestComponent.region})`] : []),
		...checks.map(check => `${check.status === "warning" ? "Warning" : "Failed check"}: ${check.name} — ${check.detail}`),
		!complete ? execution.message.slice(0, 1500) : "", guidance].filter(Boolean).join("\n");
	const evidence: SolverResultEvidence | undefined = scope ? { version: 1, scope, attemptId: execution.attemptId, runId: run.runId,
		reportEligible: complete, ...(hottest ? { hottest } : {}), ...(hottestComponent ? { hottestComponent } : {}), checks, guidance, ...(!complete ? { diagnostic: execution.message.slice(0, 1500) } : {}) } : undefined;
	const data = { runId: run.runId, outcome, text, ...(evidence ? { evidence } : {}) };
	if (previous && (previous.data as { text?: unknown }).text === text &&
		(previous.data as { outcome?: unknown }).outcome === outcome) return;
	const id = manager.appendCustomEntry(SOLVER_RESULT_NOTICE, data);
	return solverResultItem({ id, timestamp: manager.getEntry(id)!.timestamp, data });
}
