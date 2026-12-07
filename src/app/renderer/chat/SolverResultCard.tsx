import { useState } from "react";
import type { ChatItem } from "../../shared/api.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import type { SolverResultEvidence } from "../../shared/solver-result.ts";
import { solverReportCommand, solverResultMatches } from "../../shared/solver-result.ts";

type ResultItem = Extract<ChatItem, { kind: "solverResult" }>;

export const solverCardRunId = (item: ResultItem) => item.evidence?.runId ?? item.runId;

export function SolverResultCard({ item, scope, disabled, onOpenRun, onOpenMesh, onOpenSetup, onReverify, onReport }: {
	item: ResultItem; scope?: WorkflowScope; disabled: boolean;
	onOpenRun?: (runId: string) => Promise<void>;
	onOpenMesh?: (runId: string) => void;
	onOpenSetup?: (evidence: SolverResultEvidence) => Promise<void>;
	onReverify?: (evidence: SolverResultEvidence) => Promise<void>;
	onReport: (command: string) => Promise<void>;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const evidence = item.evidence;
	const runId = solverCardRunId(item);
	const meshAction = runId && onOpenMesh && scope ? <button type="button" disabled={disabled || pending || (!!evidence && !solverResultMatches(evidence, scope))}
		onClick={() => onOpenMesh(runId)}>View mesh for this run</button> : undefined;
	if (!evidence && !meshAction) return <div className={item.outcome === "failed" ? "msg msg-error" : "msg msg-notice"} role={item.outcome === "failed" ? "alert" : "status"}>{item.text}</div>;
	if (!evidence) return <div className={`msg solver-result-legacy ${item.outcome === "failed" ? "msg-error" : "msg-notice"}`}>
		<span role={item.outcome === "failed" ? "alert" : "status"}>{item.text}</span>
		<small className="solver-result-identity"><code>{runId}</code></small>
		<div className="solver-result-actions">{meshAction}</div>
	</div>;
	const checks = evidence.checks.filter(check => check.status === "warning" || check.status === "fail");
	const matches = solverResultMatches(evidence, scope);
	const report = item.outcome === "completed" ? solverReportCommand(evidence, scope) : undefined;
	const blocked = disabled || pending || !matches;
	const act = (action: () => Promise<void>) => {
		if (blocked) return;
		setPending(true); setError("");
		void action().catch(cause => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => setPending(false));
	};
	return <article className={`solver-result-card solver-result-${item.outcome}`} aria-label="Simulation result receipt">
		<strong role="status">{item.outcome === "completed" ? "Simulation completed · Results verified" : item.outcome === "stopped" ? "Simulation stopped · Results incomplete" : "Simulation failed or results did not pass verification"}</strong>
		<small className="solver-result-identity">Run <code>{evidence.runId}</code></small>
		{evidence.hottest ? <div className="solver-result-temperature"><span>Maximum temperature</span><b>{evidence.hottest.value.toLocaleString(undefined, { maximumSignificantDigits: 7 })} {evidence.hottest.unit}</b>
			{evidence.hottestComponent && <span>Component: {evidence.hottestComponent.cadName}({evidence.hottestComponent.region})</span>}
			<span>Original location: {evidence.hottest.where || "No location provided in the saved results"}</span></div>
			: <p>The saved results do not provide a maximum temperature. Review the other results and verification details for this run.</p>}
		{item.outcome !== "completed" && evidence.hottest && <p>This output has not passed full verification and cannot be treated as accepted results.</p>}
		{checks.length > 0 && <ul className="solver-result-checks">{checks.map((check, index) => <li key={index}><b>{check.status === "fail" ? "Failed" : "Warning"} · {check.name}</b><span>{check.detail}</span></li>)}</ul>}
		{evidence.diagnostic && <p className="solver-result-diagnostic">{evidence.diagnostic}</p>}
		<p>{evidence.guidance}</p>
		<div className="solver-result-actions">
			{onOpenRun && <button type="button" disabled={blocked} onClick={() => act(() => onOpenRun(evidence.runId))}>View results for this run</button>}
			{meshAction}
			{item.outcome !== "completed" && onOpenSetup && <button type="button" disabled={blocked} onClick={() => act(() => onOpenSetup(evidence))}>Return to setup and diagnostics</button>}
			{item.outcome !== "completed" && onReverify && <button type="button" disabled={blocked} onClick={() => act(() => onReverify(evidence))}>Reverify this run</button>}
			{report && <button type="button" disabled={blocked} onClick={() => act(() => onReport(report))}>Export simulation report</button>}
		</div>
		{item.outcome === "completed" && <small>The report is generated only after you click Export, with a fresh verification of this run.</small>}
		{!matches && <small>Return to the project and task associated with this receipt to continue.</small>}
		{error && <p role="alert" className="solver-result-error">{error}</p>}
	</article>;
}
