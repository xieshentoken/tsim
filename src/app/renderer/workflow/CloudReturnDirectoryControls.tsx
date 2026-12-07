import { useEffect, useRef, useState } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { ReviewGridCheckpointStatus } from "../../shared/review-grid-checkpoint.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";

export function CloudReturnDirectoryControls({ api, scope, disabled, onPending }: {
	api: ThermalApi; scope: WorkflowScope; disabled: boolean; onPending(pending: boolean): void;
}) {
	const [status, setStatus] = useState<ReviewGridCheckpointStatus>();
	const [error, setError] = useState("");
	const [working, setWorking] = useState(false);
	const active = useRef(false);
	const owner = useRef(0);
	useEffect(() => {
		const revision = ++owner.current;
		let request = 0;
		const refresh = () => {
			const current = ++request;
			void api.reviewGridCheckpointStatus(scope).then(next => {
				if (revision === owner.current && current === request) { setStatus(next); setError(next.error ?? ""); }
			}).catch(reason => { if (revision === owner.current && current === request) setError(reason instanceof Error ? reason.message : String(reason)); });
		};
		refresh();
		const unsubscribe = api.onAgentEvent(event => {
			if ((event.kind === "reviewGridCheckpointStatusChanged" || event.kind === "reviewGridCheckpoint") &&
				event.project === scope.project && event.taskId === scope.taskId) refresh();
		});
		return () => { owner.current++; unsubscribe(); };
	}, [api, scope.project, scope.taskId]);
	const choose = async (useProjectDefault = false) => {
		if (disabled || active.current) return;
		const revision = owner.current;
		active.current = true; setWorking(true); onPending(true); setError("");
		try {
			const next = await api.chooseReviewGridReturnDirectory(scope, undefined, useProjectDefault);
			if (revision === owner.current && next) setStatus(next);
		} catch (reason) {
			if (revision === owner.current) setError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			active.current = false;
			if (revision === owner.current) { setWorking(false); onPending(false); }
		}
	};
	return <section aria-label="Cloud return storage">
		<h4>Cloud return storage</h4>
		<p>Returned results are saved in this project's results folder by default. Choose a custom folder to use another location.</p>
		{status && <p role="status">{status.usingProjectDefault ? "Project default" : "Custom folder"}: <code style={{ overflowWrap: "anywhere" }}>{status.destination}</code></p>}
		{status?.importing && <p role="status">Verifying the archives and reading native temperatures…</p>}
		<div className="workflow-actions">
			<button disabled={disabled || working} onClick={() => void choose()}>Choose folder…</button>
			<button disabled={disabled || working || status?.usingProjectDefault} onClick={() => void choose(true)}>Use project default</button>
		</div>
		{error && <p role="alert">{error}</p>}
	</section>;
}
