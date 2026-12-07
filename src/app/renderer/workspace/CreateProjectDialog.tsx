import { useState } from "react";
import { Modal } from "../ui/Modal.tsx";

export function CreateProjectDialog({ disabled, onCreate, onClose }: {
	disabled: boolean;
	onCreate: (name: string) => Promise<void>;
	onClose: () => void;
}) {
	const [name, setName] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const submit = async () => {
		if (!name.trim() || disabled || pending) return;
		setError("");
		setPending(true);
		try { await onCreate(name); }
		catch (cause) {
			setError((cause instanceof Error ? cause.message : String(cause))
				.replace(/^Error invoking remote method ['"]?thermal:createProject['"]?:\s*(?:Error:\s*)?/, ""));
		} finally { setPending(false); }
	};
	return <Modal label="New project" className="new-project-dialog" onClose={() => { if (!pending) onClose(); }}>
		<h2>New project</h2>
		<form aria-busy={pending} onSubmit={event => { event.preventDefault(); void submit(); }}>
			<label className="field">
				Project name
				<input value={name} onChange={event => { setName(event.target.value); setError(""); }}
					autoFocus required maxLength={255} disabled={pending} aria-describedby="project-name-hint" />
			</label>
			<p id="project-name-hint" className="muted small">Use A–Z, numbers, hyphens, underscores or periods. Spaces become hyphens.</p>
			{error && <p className="msg msg-error" role="alert">{error}</p>}
			<div className="row new-project-actions">
				<button type="button" onClick={onClose} disabled={pending}>Cancel</button>
				<button type="submit" className="primary" disabled={!name.trim() || disabled || pending}>
					{pending ? "Creating…" : "Create project"}
				</button>
			</div>
		</form>
	</Modal>;
}
