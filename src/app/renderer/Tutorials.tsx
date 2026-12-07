import { useEffect, useState } from "react";
import type { Tutorial } from "../shared/api.ts";
import { Markdown } from "./Markdown.tsx";

export function Tutorials({ onClose, onStart }: { onClose: () => void; onStart: (id: string) => void }) {
	const [list, setList] = useState<Tutorial[]>([]);
	const [open, setOpen] = useState<string>();
	const [error, setError] = useState("");
	const [loaded, setLoaded] = useState(false);
	useEffect(() => {
		void window.thermal.tutorials().then((t) => {
			setList(t);
			setOpen(t[0]?.id);
		}, (e: Error) => setError(e.message)).finally(() => setLoaded(true));
	}, []);
	const current = list.find((t) => t.id === open);

	return (
		<aside className="tutorials">
			<div className="row spread">
				<h2>Tutorials</h2>
				<button onClick={onClose}>Close</button>
			</div>
			{!loaded && <p className="muted small" role="status">Loading tutorials…</p>}
			{error && <div className="msg msg-error" role="alert">{error}</div>}
			{loaded && !error && !list.length && <p className="muted">No tutorials are installed in this app folder.</p>}
			<div className="tabs">
				{list.map((t) => (
					<button key={t.id} className={t.id === open ? "tab active" : "tab"} onClick={() => setOpen(t.id)}>
						{t.title.replace(/^Tutorial \d+:\s*/, "")}
					</button>
				))}
			</div>
			{current && (
				<>
					{!current.reference && <button className="primary" onClick={() => onStart(current.id)}>Start this tutorial</button>}
					<Markdown source={current.guide} />
				</>
			)}
		</aside>
	);
}
