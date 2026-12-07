import type { MetricValue, VerificationCheck } from "../../engine/types.ts";
import type { WorkflowScope } from "./simulation-workflow.ts";

/** Immutable summary of one native execution; actions always name this saved run. */
export interface SolverResultEvidence {
	version: 1;
	scope: WorkflowScope;
	attemptId: string;
	runId: string;
	reportEligible: boolean;
	hottest?: MetricValue;
	hottestComponent?: { region: string; cadName: string };
	checks: VerificationCheck[];
	guidance: string;
	diagnostic?: string;
}

export function solverResultMatches(evidence: SolverResultEvidence | undefined, scope: WorkflowScope | undefined): boolean {
	return !!evidence && !!scope && evidence.scope.project === scope.project && evidence.scope.taskId === scope.taskId;
}

export function solverReportCommand(evidence: SolverResultEvidence | undefined, scope: WorkflowScope | undefined): string | undefined {
	return solverResultMatches(evidence, scope) && evidence!.reportEligible && /^[A-Za-z0-9_-]{1,128}@[0-9]{1,16}$/.test(evidence!.runId)
		? `/reportsim ${evidence!.runId}` : undefined;
}

/** A later verification may replace the displayed summary, while all persisted evidence remains. */
export function sameSolverResult(a: { evidence?: SolverResultEvidence }, b: { evidence?: SolverResultEvidence }): boolean {
	return !!a.evidence && !!b.evidence && a.evidence.runId === b.evidence.runId &&
		a.evidence.attemptId === b.evidence.attemptId && solverResultMatches(a.evidence, b.evidence.scope);
}
