import { useEffect, useState } from "react";
import type { CollaborationApi, CollaborationRequestPage, CollaborationTarget } from "../../shared/collaboration.ts";
import { kindLabel } from "./SharedSnapshot.tsx";

export const requestStatus = {
	draft: "Draft",
	published: "Published locally",
	closed: "Closed",
	cancelled: "Sharing revoked",
} as const;

export function HandoffList({ api, target, onOpen }: {
	api: CollaborationApi;
	target: CollaborationTarget;
	onOpen: (requestId: string) => void;
}) {
	const { project, taskId } = target;
	const [page, setPage] = useState<CollaborationRequestPage>();
	const [pending, setPending] = useState(true);
	const [error, setError] = useState<string>();

	useEffect(() => {
		let current = true;
		void api.list({ project, taskId }).then(
			value => { if (current) setPage(value); },
			cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); },
		).finally(() => { if (current) setPending(false); });
		return () => { current = false; };
	}, [api, project, taskId]);

	async function load(offset?: number) {
		if (pending) return;
		setPending(true);
		setError(undefined);
		try {
			const next = await api.list(target, offset);
			setPage(previous => offset && previous ? {
				requests: [...previous.requests, ...next.requests.filter(item => !previous.requests.some(prior => prior.binding.requestId === item.binding.requestId))],
				nextOffset: next.nextOffset,
			} : next);
		} catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setPending(false); }
	}

	return <>
		<div className="row spread">
			<h3>Handoffs</h3>
			<button onClick={() => void load()} disabled={pending}>Refresh handoffs</button>
		</div>
		{pending && <p role="status" className="muted small handoff-feedback">Loading handoffs…</p>}
		{error && <p role="alert" className="warn handoff-feedback">{error}</p>}
		{page?.requests.length === 0 && <p className="handoff-empty muted">No handoffs for this task yet.</p>}
		{!!page?.requests.length && <ul className="handoff-items handoff-links">
			{page.requests.map(item => <li key={item.binding.requestId}>
				<button onClick={() => onOpen(item.binding.requestId)}>
					<span className="handoff-link-main">{kindLabel[item.kind]}</span>
					<span className="muted small">{requestStatus[item.status]} · Revision {item.binding.requestRevision} · {item.candidateCount} {item.candidateCount === 1 ? "candidate" : "candidates"}</span>
					<code>{item.binding.requestId}</code>
				</button>
			</li>)}
		</ul>}
		{page?.nextOffset !== undefined && <button onClick={() => void load(page.nextOffset)} disabled={pending}>Load more handoffs</button>}
	</>;
}
