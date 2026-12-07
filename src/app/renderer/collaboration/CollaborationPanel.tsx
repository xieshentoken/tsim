import { Select, SelectOption } from "../ui/Select.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CollaborationApi, CollaborationConnection, CollaborationDetails, CollaborationOverview } from "../../shared/collaboration.ts";
import { Icon } from "../ui/Icon.tsx";
import { ConnectionCard } from "./ConnectionCard.tsx";
import { HandoffList } from "./HandoffList.tsx";
import { RequestView } from "./RequestView.tsx";
import { ShareForm } from "./ShareForm.tsx";
import "./collaboration.css";

type View = { kind: "history"; taskId?: string; requestId?: string } | { kind: "compose"; revision?: CollaborationDetails };

export function CollaborationPanel({ api, busy, onClose, onOpenRun, onModelImported, onConfigureModel }: {
	api: CollaborationApi;
	busy: boolean;
	onClose: () => void;
	onOpenRun: (runId: string) => Promise<void>;
	onModelImported: () => void;
	onConfigureModel: (path: string) => void;
}) {
	const [overview, setOverview] = useState<CollaborationOverview>();
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const [view, setView] = useState<View>({ kind: "history" });
	const panel = useRef<HTMLElement>(null);
	const onConnection = useCallback((connection: CollaborationConnection) => setOverview(value => {
		if (!value || (value.connection.status === connection.status && value.connection.message === connection.message &&
			JSON.stringify(value.connection.shared) === JSON.stringify(connection.shared) &&
			JSON.stringify(value.connection.config) === JSON.stringify(connection.config))) return value;
		return { ...value, connection };
	}), []);
	const requestId = view.kind === "history" ? view.requestId : undefined;

	useEffect(() => {
		panel.current?.scrollTo({ top: 0 });
	}, [view.kind, requestId]);

	useEffect(() => {
		let current = true;
		void api.overview().then(
			value => { if (current) { setOverview(value); setError(undefined); } },
			cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); },
		);
		return () => { current = false; };
	}, [api, attempt]);

	const active = overview?.tasks.find(task => task.id === overview.activeId);
	const taskId = view.kind === "history" ? view.taskId ?? overview?.activeId : overview?.activeId;
	const task = overview?.tasks.find(item => item.id === taskId);
	const target = overview && taskId ? { project: overview.project, taskId } : undefined;

	return <aside ref={panel} className="project-panel collaboration-panel" aria-label="ChatGPT collaboration">
		<header className="project-panel-header">
			<div className="row spread project-panel-title">
				<h2>ChatGPT collaboration</h2>
				<button className="icon-button" aria-label="Close ChatGPT collaboration" onClick={onClose}><Icon name="close" /></button>
			</div>
			{overview && <dl className="handoff-context">
				<div><dt>Project</dt><dd>{overview.project}</dd></div>
				<div><dt>Active task</dt><dd>{active?.title ?? "Unavailable"}</dd></div>
			</dl>}
		</header>
		<div className="project-panel-content">
			{error ? <div className="handoff-section"><p className="warn" role="alert">{error}</p>
				<button onClick={() => { setError(undefined); setAttempt(value => value + 1); }}>Try again</button>
			</div> : !overview && <p className="handoff-section muted small" role="status">Loading collaboration…</p>}
			{overview && <>
				<ConnectionCard api={api} connection={overview.connection} onConnection={onConnection} />
				{target && view.kind === "compose" && <ShareForm api={api} target={target} busy={busy}
					revision={view.revision && { binding: view.revision.request.binding, snapshot: view.revision.snapshot }}
					onCancel={() => setView({ kind: "history", requestId: view.revision?.request.binding.requestId })}
					onPublish={binding => setView({ kind: "history", requestId: binding.requestId })} />}
				{target && view.kind === "history" && (view.requestId ? <RequestView
					key={view.requestId} api={api} target={target} requestId={view.requestId} taskTitle={task?.title ?? "Original task"} busy={busy}
					connection={overview.connection} onConnection={onConnection}
					onBack={() => setView({ kind: "history", taskId })}
					onOpenRun={onOpenRun}
					onModelImported={onModelImported} onConfigureModel={onConfigureModel}
					onRevise={revision => setView({ kind: "compose", revision })} /> : <section className="handoff-section" aria-label="Task handoffs">
					<label className="field">Handoffs for task
						<Select aria-label="Handoffs for task" value={taskId ?? ""} onValueChange={value => setView({ kind: "history", taskId: value })}>
							{overview.tasks.map(item => <SelectOption key={item.id} value={item.id}>
								{item.title}{item.id === overview.activeId ? " (active)" : item.deleted ? " (deleted)" : item.archived ? " (archived)" : ""}
							</SelectOption>)}
						</Select>
					</label>
					{task?.id === overview.activeId
						? <div className="row handoff-new"><button className="primary" disabled={busy} onClick={() => setView({ kind: "compose" })}>New handoff</button></div>
						: <p className="muted small handoff-feedback">{task?.deleted ? "This task was deleted." : task?.archived ? "This task is archived." : "Open this task in the assistant to create a handoff or adopt changes."}</p>}
					<HandoffList key={taskId} api={api} target={target} onOpen={requestId => setView({ kind: "history", taskId, requestId })} />
				</section>)}
			</>}
		</div>
	</aside>;
}
