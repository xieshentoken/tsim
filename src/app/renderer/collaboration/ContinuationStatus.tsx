import type { CollaborationResult } from "../../shared/collaboration.ts";

type Continuation = NonNullable<CollaborationResult["continuation"]>;

const stageLabels = {
	dispatch: "Sending to the original task",
	setup: "Preparing setup",
	choose_mesh: "Mesh selection",
	review_spec: "Setup review",
	estimate_resources: "Resource estimate",
	generate_case: "Case generation",
	mesh_case: "Mesh quality checks",
	run_solver: "Solver",
	verify_results: "Results verification",
} as const satisfies Record<Continuation["stage"], string>;

const runLabels = {
	queued: "Simulation queued",
	meshing: "Generating mesh",
	running: "Simulation running",
	converged: "Solver converged",
	stopped: "Simulation stopped",
	diverged: "Simulation diverged",
	failed: "Simulation failed",
} as const;

function continuationLabel({ status, runState }: Continuation) {
	switch (status) {
		case "pending": return "Preparing continuation";
		case "started": return runState ? runLabels[runState] : "Continuation started";
		case "completed": return "Simulation completed";
		case "failed": return "Continuation failed";
		case "uncertain": return "Continuation needs review";
	}
}

export function ContinuationStatus({ continuation, onOpenRun, disabled }: {
	continuation: Continuation;
	onOpenRun?: (runId: string) => void;
	disabled: boolean;
}) {
	const { stage, message, runId, runAvailable } = continuation;
	return <section className="handoff-disclosure" aria-label="Simulation continuation">
		<p role="status" className="handoff-continuation-status">
			<strong>{continuationLabel(continuation)}</strong>
			{continuation.status !== "completed" && <> · {stageLabels[stage]}</>}
		</p>
		{message && <p className="small handoff-feedback">{message}</p>}
		{runId && <dl className="handoff-values"><div><dt>Run ID</dt><dd><code>{runId}</code></dd></div></dl>}
		{runId && runAvailable && onOpenRun && <button disabled={disabled}
			onClick={() => onOpenRun(runId)}>Open simulation result</button>}
	</section>;
}
