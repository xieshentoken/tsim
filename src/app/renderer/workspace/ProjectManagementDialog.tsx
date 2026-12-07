import { useEffect, useState } from "react";
import type { ProjectDeletePreview } from "../../shared/project-management.ts";
import { Modal } from "../ui/Modal.tsx";

export function ProjectManagementDialog({ action, project, name, disabled, review, rename, remove, onClose }: {
	action: "rename" | "delete"; project: string; name: string; disabled: boolean;
	review(project: string): Promise<ProjectDeletePreview>;
	rename(project: string, name: string): Promise<void>;
	remove(project: string, token: string): Promise<void>;
	onClose(): void;
}) {
	const [nextName, setName] = useState(name);
	const [preview, setPreview] = useState<ProjectDeletePreview>();
	const [pending, setPending] = useState(false);
	const [reviewing, setReviewing] = useState(action === "delete");
	const [reviewVersion, setReviewVersion] = useState(0);
	const [error, setError] = useState("");
	const deleting = action === "delete";
	const title = deleting ? "Delete project" : "Rename project";
	const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
		.replace(/^Error invoking remote method ['"]?thermal:(?:reviewProjectDeletion|deleteProject|renameProject)['"]?:\s*(?:Error:\s*)?/, "");

	useEffect(() => {
		if (!deleting) return;
		let cancelled = false;
		void review(project).then(result => { if (!cancelled) setPreview(result); }, cause => {
			if (!cancelled) setError(message(cause));
		}).finally(() => { if (!cancelled) setReviewing(false); });
		return () => { cancelled = true; };
	}, [deleting, project, review, reviewVersion]);

	const submit = async () => {
		if (disabled || pending || reviewing || (deleting ? !preview : !nextName.trim())) return;
		setPending(true);
		setError("");
		try {
			if (deleting && preview) await remove(project, preview.token);
			else await rename(project, nextName);
			onClose();
		} catch (cause) {
			setError(message(cause));
			if (deleting) setPreview(undefined);
		} finally { setPending(false); }
	};
	return <Modal label={title} className="new-project-dialog project-management-dialog" onClose={pending ? undefined : onClose}>
		<h2>{title}</h2>
		<form aria-busy={pending || reviewing} onSubmit={event => { event.preventDefault(); void submit(); }}>
			{deleting ? <>
				<p>Move <strong>{preview?.name ?? name}</strong> and all its conversations, attachments, CAD, simulation settings, meshes and results to Trash?</p>
				{preview && <>
					<ul className="review-list">{[preview.projectDirectory, ...preview.externalReturns].map(path => <li key={path}>{path}</li>)}</ul>
					{preview.preservedReturns.length > 0 && <details><summary>Return folders that need manual review</summary>
						<ul className="review-list">{preview.preservedReturns.map(path => <li key={path}>{path}</li>)}</ul>
					</details>}
					<p className="small muted">Original import files and manually exported copies stay where they are.</p>
				</>}
				{reviewing && <p role="status">Checking project files…</p>}
			</> : <>
				<label className="field">Project name<input autoFocus required maxLength={120} value={nextName} disabled={pending}
					onChange={event => { setName(event.target.value); setError(""); }} /></label>
				<p className="small muted">The project folder and existing file paths stay the same.</p>
			</>}
			{error && <p className="msg msg-error" role="alert">{error}</p>}
			<div className="row new-project-actions">
				<button type="button" autoFocus={deleting} onClick={onClose} disabled={pending}>Cancel</button>
				{deleting && !preview && !reviewing && <button type="button" disabled={disabled || pending} onClick={() => {
					setReviewing(true); setError(""); setReviewVersion(current => current + 1);
				}}>Review again</button>}
				<button type="submit" className={deleting ? "project-delete-button" : "primary"}
					disabled={disabled || pending || reviewing || (deleting ? !preview : !nextName.trim())}>
					{deleting ? (pending ? "Moving to Trash…" : "Move project to Trash") : (pending ? "Saving…" : "Save name")}
				</button>
			</div>
		</form>
	</Modal>;
}
