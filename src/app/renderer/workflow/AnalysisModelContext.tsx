import type { PreviousAnalysisModel, WorkflowPreviewModel, WorkflowScope } from "../../shared/simulation-workflow.ts";
import type { AnalysisCadExport } from "../../shared/cad-export.ts";
import { CadExportControls, type CadExportChoice } from "./CadExportControls.tsx";

export function AnalysisModelContext({ model, revision, previewingCurrent, onPreview, scope, exportMode }: {
	model?: WorkflowPreviewModel;
	revision: number;
	previewingCurrent: boolean;
	onPreview: (model: WorkflowPreviewModel) => void;
	scope?: WorkflowScope;
	exportMode?: AnalysisCadExport;
}) {
	const choices: CadExportChoice[] = [];
	if (model && scope && exportMode) {
		const source = { modelId: model.id, revision };
		choices.push(exportMode === "source-only"
			? { label: "Original STEP…", request: { ...source, kind: "original", format: "step" } }
			: { label: "Analysis STEP…", request: { ...source, kind: "analysis", format: "step" } });
		if (exportMode === "paired") choices.push({ label: "Repaired parts BREP…", request: { ...source, kind: "analysis", format: "brep" } });
	}
	return <section className="analysis-model-context" aria-label="Current analysis model">
		<div className="analysis-model-name">
			<span className="analysis-model-label">Current analysis model</span>
			<strong title={model?.name}>{model?.name ?? "Not selected"}</strong>
			{model && <small title={model.sha256}>Revision {revision}{model.sha256 && ` · ${model.sha256.slice(0, 12)}`}</small>}
		</div>
		{model && (previewingCurrent ? <span className="analysis-model-previewed">Previewing</span>
			: <button onClick={() => onPreview(model)}>Return to current analysis model</button>)}
		{model && scope && choices.length > 0 && <CadExportControls key={JSON.stringify([scope, model.id, revision, exportMode])}
			scope={scope} choices={choices} description={exportMode === "source-only"
				? `${model.name} · Revision ${revision}. Local patches are applied during mesh preparation. Use the paired candidate card for repaired CAD.`
				: `${model.name} · Revision ${revision} · ${exportMode === "paired" ? "Adopted repaired CAD · mm" : "Current analysis STEP"}`} />}
	</section>;
}

export function PreviousAnalysisModels({ models, onPreview, onOpenRun }: {
	models: PreviousAnalysisModel[];
	onPreview: (model: WorkflowPreviewModel) => void;
	onOpenRun: (runId: string) => void;
}) {
	if (!models.length) return null;
	return <details className="workflow-review">
		<summary>Historical analysis models · {models.length}</summary>
		<ul className="previous-analysis-models">
			{models.map(({ id, model, revision, settingsFile, caseId, runId }) => <li key={id}>
				<strong>{model.name}</strong> · Revision {revision} · <code>{model.sha256?.slice(0, 12)}</code>
				<details><summary>Saved setup</summary><code>{settingsFile}</code>{caseId && <p>Case <code>{caseId}</code></p>}</details>
				<button onClick={() => onPreview(model)}>Preview historical model</button>
				{runId && <button onClick={() => onOpenRun(runId)}>Open historical results</button>}
			</li>)}
		</ul>
	</details>;
}
