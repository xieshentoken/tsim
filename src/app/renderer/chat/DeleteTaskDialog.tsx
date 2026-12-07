import { useState } from "react";
import type { TaskInfo } from "../../shared/tasks.ts";
import { Modal } from "../ui/Modal.tsx";

export function DeleteTaskDialog({ task, disabled, onDelete, onClose }: {
	task: TaskInfo; disabled: boolean; onDelete: () => Promise<void>; onClose: () => void;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const remove = async () => {
		if (pending || disabled) return;
		setPending(true);
		setError("");
		try { await onDelete(); onClose(); }
		catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setPending(false); }
	};
	return <Modal label="Delete task" className="task-editor" onClose={pending ? undefined : onClose}>
		<h2>Delete task?</h2>
		<p className="task-delete-title">{task.title}</p>
		<p>You can restore this conversation from <strong>Show deleted tasks</strong>. Models and results stay in the project.</p>
		{error && <p role="alert" className="msg-error">{error}</p>}
		<div className="row">
			<button autoFocus disabled={pending} onClick={onClose}>Cancel</button>
			<button className="task-delete-confirm" disabled={disabled || pending} onClick={() => void remove()}>{pending ? "Deleting…" : "Delete task"}</button>
		</div>
	</Modal>;
}
