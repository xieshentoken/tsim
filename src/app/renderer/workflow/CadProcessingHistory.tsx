import { useState } from "react";
import type { CadProcessingEntry } from "../../shared/cad-processing-history.ts";
import type { WorkflowPreviewModel } from "../../shared/simulation-workflow.ts";

const effects = { source: "Source STEP", unchanged: "Same STEP", candidate: "Candidate STEP", adopted: "Adopted STEP" };

export function CadProcessingHistory({ entries, models, onPreview, onReveal }: {
	entries: CadProcessingEntry[];
	models: WorkflowPreviewModel[];
	onPreview: (model: WorkflowPreviewModel) => void;
	onReveal: (id: string) => Promise<void>;
}) {
	const [error, setError] = useState<{ id: string; message: string }>();
	if (!entries.length) return null;
	const row = (entry: CadProcessingEntry) => {
		const model = entry.modelFile && (models.find(option => option.file === entry.modelFile && option.sha256 === entry.modelSha256) ??
			(entry.modelSha256 && models.find(option => option.sha256 === entry.modelSha256 && !option.focusBodyIndices)));
		return <li key={entry.id}>
			<div className="cad-history-heading"><strong>{entry.title}</strong><span>{effects[entry.stepEffect]}</span></div>
			<p>{entry.detail}</p>
			{entry.at && <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>}
			{model && <button className="cad-history-preview" onClick={() => onPreview(model)}>Preview STEP</button>}
			{entry.evidence && <details>
				<summary>Evidence</summary>
				{entry.evidence.facts?.length ? <dl className="cad-review-properties">
					{entry.evidence.facts.map((fact, i) => <div key={i}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
				</dl> : null}
				<code>{entry.evidence.file}</code>
				<button onClick={() => { setError(undefined); void onReveal(entry.id).catch(reason =>
					setError({ id: entry.id, message: reason instanceof Error ? reason.message : String(reason) })); }}>Show evidence file</button>
				{error?.id === entry.id && <p role="alert" className="workflow-read-error">{error.message}</p>}
			</details>}
		</li>;
	};
	const groups = [
		{ title: "Models and repairs", entries: entries.filter(entry => ["source", "repair", "revision"].includes(entry.kind)) },
		{ title: "Measurements and setup", entries: entries.filter(entry => ["setup", "surface", "measurement"].includes(entry.kind)) },
		{ title: "Mesh processing", entries: entries.filter(entry => entry.kind === "mesh") },
	];
	return <section className="cad-processing-history simulation-workflow" aria-label="Processing history">
		<h3>Processing history</h3>
		{groups.filter(group => group.entries.length).map(group => <section key={group.title} aria-label={group.title}>
			<h4>{group.title}</h4>
			<ul>{group.entries.slice(0, 8).map(row)}</ul>
			{group.entries.length > 8 && <details><summary>More records ({group.entries.length - 8})</summary>
				<ul>{group.entries.slice(8).map(row)}</ul></details>}
		</section>)}
	</section>;
}
