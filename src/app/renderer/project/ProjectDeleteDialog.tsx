import { Modal } from "../ui/Modal.tsx";

export function ProjectDeleteDialog({ labels, pending, onCancel, onConfirm }: {
	labels: string[]; pending: boolean; onCancel: () => void; onConfirm: () => void;
}) {
	return <Modal label="Delete selected project items" onClose={pending ? undefined : onCancel}>
		<h2>Move {labels.length} selected items to Trash?</h2>
		<p className="small">Only copies in this project are removed. External source files and chat history are kept.</p>
		<p className="small">Deleting a run removes its entire generated case, including mesh, setup and outputs. Deleting a Study removes its comparison record; select its runs separately to remove their files.</p>
		<ul className="review-list">{labels.map((label, i) => <li key={i}>{label}</li>)}</ul>
		<div className="row"><button autoFocus disabled={pending} onClick={onCancel}>Cancel</button><button className="project-delete-button" disabled={pending} onClick={onConfirm}>{pending ? "Deleting…" : "Move to Trash"}</button></div>
	</Modal>;
}
