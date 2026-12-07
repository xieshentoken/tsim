import { Select, SelectOption } from "../ui/Select.tsx";
import { useEffect, useState } from "react";
import type { RunEntry } from "../../shared/api.ts";
import type { TaskAction, TaskInfo } from "../../shared/tasks.ts";
import { Modal } from "../ui/Modal.tsx";

/** Optional creation details and rename are separate from everyday task navigation. */
export function TaskEditor({ task, disabled, onAction, onClose }: {
	task?: TaskInfo; disabled: boolean; onAction: (action: TaskAction) => Promise<void>; onClose: () => void;
}) {
	const [title, setTitle] = useState(task?.title ?? "");
	const [runId, setRunId] = useState("");
	const [runs, setRuns] = useState<RunEntry[]>([]);
	const [loading, setLoading] = useState(!task);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => {
		if (task) return;
		let current = true;
		void window.thermal.projectContents().then(contents => { if (current) setRuns(contents.runs); })
			.catch(cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); })
			.finally(() => { if (current) setLoading(false); });
		return () => { current = false; };
	}, [task]);
	const submit = async () => {
		if (disabled || pending) return;
		setPending(true); setError("");
		try { await onAction(task ? {kind:"rename",id:task.id,title} : {kind:"create",title:title.trim() || undefined,runId:runId || undefined}); onClose(); }
		catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setPending(false); }
	};
	return <Modal label={task ? "Rename task" : "New task"} className="task-editor" onClose={pending ? undefined : onClose}>
		<h2>{task ? "Rename task" : "New task"}</h2>
		<form onSubmit={e => { e.preventDefault(); void submit(); }}>
			<label>Task title<input autoFocus aria-label="Task title" maxLength={160} value={title} onChange={e => setTitle(e.target.value)} placeholder="New task" disabled={pending} /></label>
			{!task && <label>Link an existing result (optional)<Select aria-label="Link result" value={runId} onValueChange={value => setRunId(value)} disabled={loading || pending}><SelectOption value="">{loading ? "Loading results…" : "Independent task"}</SelectOption>{runs.map(run => <SelectOption key={run.runId} value={run.runId}>{run.title}</SelectOption>)}</Select></label>}
			{error && <p role="alert" className="msg-error">{error}</p>}
			<div className="row"><button type="button" disabled={pending} onClick={onClose}>Cancel</button><button className="primary" disabled={disabled || pending || (!!task && !title.trim())}>{pending ? "Saving…" : task ? "Save title" : "Create task"}</button></div>
		</form>
	</Modal>;
}
