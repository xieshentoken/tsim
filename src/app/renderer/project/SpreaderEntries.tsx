import { useEffect, useState } from "react";
import type { SpreaderFigure, SpreaderRun } from "../../../engine/spreader/store.ts";

const figures: ReadonlyArray<{ key: SpreaderFigure; label: string }> = [
	{ key: "temperature", label: "Temperature" }, { key: "filler", label: "Filler fraction" }, { key: "history", label: "Optimisation history" },
];
const statusLabels: Record<SpreaderRun["status"], string> = {
	running: "Running", passed: "Process checks passed", diagnostic: "Design checks require review",
	reference: "Free-grading reference", stopped: "Stopped", failed: "Failed",
};

export function SpreaderEntries({ project, runs }: { project: string; runs: SpreaderRun[] }) {
	const [selection, select] = useState<{ id: string; figure: SpreaderFigure }>();
	const [preview, setPreview] = useState<string>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		if (!selection) return;
		let active = true;
		setPreview(undefined);
		setError(undefined);
		void window.thermal.spreaderFigure(project, selection.id, selection.figure).then(
			image => { if (active) setPreview(image); },
			reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); },
		);
		return () => { active = false; };
	}, [project, selection]);
	const reveal = (id: string, file: string) => {
		setError(undefined);
		void window.thermal.revealSpreaderArtifact(project, id, file)
			.catch((reason: Error) => setError(reason.message));
	};
	return <section aria-label="Graded heat spreaders">
		<h4>Graded heat spreaders</h4>
		{error && <p className="msg msg-error" role="alert">{error}</p>}
		{runs.map(run => <article className="project-entry" key={run.id}>
			<div className="project-entry-main">
				<strong>{run.title}</strong>
				<p className="small">{statusLabels[run.status]}{run.cells ? ` · ${run.cells.toLocaleString()} cells` : ""}</p>
				{typeof run.maxC === "number" && <p className="small">
					Hottest die {run.maxC.toFixed(2)} °C{typeof run.uniformC === "number" ? ` · uniform plate ${run.uniformC.toFixed(2)} °C` : ""}
				</p>}
				{run.verification && <p className="small">
					CalculiX {run.verification.verdict === "agrees" ? "agrees" : "requires review"} · max difference {run.verification.worstK.toFixed(3)} K
					{run.verification.meshConverged ? " · grid sensitivity within tolerance" : ""}
				</p>}
				{run.message && <p className="small">{run.message}</p>}
				{run.files.includes("figure-temperature.png") && <div className="row">
					{figures.filter(f => run.files.includes(`figure-${f.key}.png`)).map(f =>
						<button key={f.key} aria-pressed={selection?.id === run.id && selection.figure === f.key}
							onClick={() => { setPreview(undefined); select({ id: run.id, figure: f.key }); }}>{f.label}</button>)}
				</div>}
				{selection?.id === run.id && preview && <img src={preview} alt={`${figures.find(f => f.key === selection.figure)?.label} for ${run.title}`} style={{ display: "block", width: "100%", maxWidth: 720 }} />}
				{selection?.id === run.id && !preview && !error && <p className="small" role="status">Loading figure…</p>}
				<div className="row">
					{([["summary.md", "Summary"], ["recipe.csv", "Recipe CSV"], ["inserts.dxf", "Insert DXF"]] as const)
						.filter(([file]) => run.files.includes(file))
						.map(([file, label]) => <button key={file} onClick={() => reveal(run.id, file)} title="Reveal in Finder">{label}</button>)}
				</div>
			</div>
		</article>)}
	</section>;
}
