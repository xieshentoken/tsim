import type { AnalysisWorkflowReceipt } from "../../shared/analysis-workflow.ts";
import type { WorkflowAction } from "../../shared/simulation-workflow.ts";
import type { CloudJobView } from "../../shared/cloud-job.ts";

const labels: Record<AnalysisWorkflowReceipt["stage"], string> = {
	checking: "Checking geometry and setup",
	needs_inputs: "Inputs needed",
	awaiting_cad: "CAD review required",
	awaiting_setup: "Setup confirmation required",
	preparing_mesh: "Preparing Case",
	awaiting_mesh_retry: "Mesh retry approval required",
	mesh_checked: "Saved mesh passed",
	awaiting_solver: "Solver approval required",
	solving: "Solver running",
	verified: "Results verified",
	reporting: "Generating report",
	reported: "Report ready",
	blocked: "Analysis blocked",
	stale: "Inputs changed",
	cancelled: "Analysis cancelled",
};

export function AnalysisWorkflowPanel({ receipt, canStart, busy, cloudGate, onAction, onOpenReport }: {
	receipt?: AnalysisWorkflowReceipt;
	canStart: boolean;
	busy: boolean;
	cloudGate?: { label: string; detail: string; stage: "mesh" | "solve"; residentMesh?: CloudJobView["residentMesh"] };
	onAction(action: WorkflowAction): void;
	onOpenReport(id: string): void;
}) {
	const start = !receipt || ["stale", "cancelled"].includes(receipt.stage) ||
		(receipt.stage === "blocked" && !receipt.preparationId);
	const reportId = receipt?.stage === "reported" ? receipt.reportId : undefined;
	const cancel = receipt && ["checking", "awaiting_cad", "awaiting_setup", "awaiting_mesh_retry", "preparing_mesh", "awaiting_solver", "solving", "needs_inputs"].includes(receipt.stage);
	const remoteGate = receipt && cloudGate && (cloudGate.residentMesh || (cloudGate.stage === "mesh"
		? ["awaiting_setup", "preparing_mesh", "awaiting_mesh_retry", "blocked"].includes(receipt.stage)
		: receipt.stage === "awaiting_solver" || receipt.stage === "mesh_checked")) ? cloudGate : undefined;
	if (!receipt && !canStart) return null;
	return <section aria-label="Full analysis">
		{start && canStart && <button disabled={busy} onClick={() => onAction({ kind: "analysis-start" })}>Start full analysis</button>}
		{receipt && <details>
			<summary>Full analysis · {remoteGate?.label ?? labels[receipt.stage]}</summary>
			<p role="status">{remoteGate?.detail ?? receipt.message}</p>
			{receipt.findings.length > 0 && <ul>{receipt.findings.map(finding => <li key={finding.id}>
				<strong>{finding.message}</strong> <small>({finding.severity})</small>
				<p>{finding.nextAction}</p>
				<p>{finding.acceptance}</p>
			</li>)}</ul>}
			{receipt.diagnostics?.map((diagnostic, index) => <section key={index} aria-label={diagnostic.phase}>
				<p><strong>{diagnostic.message}</strong></p>
				{diagnostic.caseId && <p>Case <code>{diagnostic.caseId}</code></p>}
				{diagnostic.evidence.length > 0 && <ul>{diagnostic.evidence.map((line, item) => <li key={item}>{line}</li>)}</ul>}
				<p>{diagnostic.nextAction}</p>
			</section>)}
		</details>}
		{receipt?.stage === "verified" && <p>Send <code>/report</code> in the conversation to generate the report.</p>}
		{reportId && <button onClick={() => onOpenReport(reportId)}>Open analysis report</button>}
		{cancel && <button onClick={() => onAction({ kind: "analysis-cancel", id: receipt.id })}>Cancel analysis</button>}
	</section>;
}
