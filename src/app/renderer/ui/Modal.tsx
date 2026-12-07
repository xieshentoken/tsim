import { createPortal } from "react-dom";
import { useEffect, useRef, type ReactNode } from "react";

/** Native modal focus containment; mandatory decisions cannot be dismissed into an implicit approval. */
export function Modal({ label, className = "", onClose, children }: { label: string; className?: string; onClose?: () => void; children: ReactNode }) {
	const ref = useRef<HTMLDialogElement>(null);
	const close = useRef(onClose);
	close.current = onClose;
	useEffect(() => {
		const previous = document.activeElement;
		const dialog = ref.current;
		dialog?.showModal();
		return () => {
			dialog?.close();
			queueMicrotask(() => {
				if (previous instanceof HTMLElement && previous.isConnected && !document.querySelector("dialog[open]")) previous.focus();
			});
		};
	}, []);
	// Keep native dialogs outside inert workbench and resource containers.
	return createPortal(
		<dialog ref={ref} className={"modal " + className} aria-label={label} onCancel={(event) => { event.preventDefault(); close.current?.(); }}>
			{children}
		</dialog>,
		document.body,
	);
}
