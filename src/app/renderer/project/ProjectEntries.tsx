import type { ReactNode } from "react";
import type { ProjectContents } from "../../shared/api.ts";
import type { ProjectDeleteItem } from "../../shared/project-delete.ts";

type RowActions = {
	busy?: string;
	editing: boolean;
	choice: (kind: ProjectDeleteItem["kind"], id: string, label: string) => ReactNode;
	act: (key: string, action: () => Promise<void>) => () => void;
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function ModelEntries({ models, actions, onPreview, onAsk, onUseForAnalysis, analysisDisabled }: {
	models: ProjectContents["models"];
	actions: RowActions;
	onPreview: (path: string) => Promise<void>;
	onUseForAnalysis?: (path: string) => Promise<void>;
	analysisDisabled?: boolean;
	onAsk: (path: string) => void;
}) {
	const { busy, editing, choice, act } = actions;
	return <ul className="file-list" aria-label="3D models">
		{models.map(model => <li key={model.path}>
			<div className="project-item-summary">
				{choice("model", model.path, model.path)}
				<div><code>{model.path}</code> <span className="muted small">{model.sizeMB} MB · {when(model.modifiedAt)}</span></div>
			</div>
			{!editing && <div className="row">
				<button onClick={act(`preview-${model.path}`, () => onPreview(model.path))} disabled={busy !== undefined}>
					{busy === `preview-${model.path}` ? "Drawing…" : "Preview"}
				</button>
				<button className="link" onClick={() => onAsk(model.path)}>Ask about it</button>
				{onUseForAnalysis && <button disabled={busy !== undefined || analysisDisabled} onClick={act(`analysis-${model.path}`, () => onUseForAnalysis(model.path))}>Use for current analysis</button>}
			</div>}
		</li>)}
	</ul>;
}

export function StudyEntries({ studies, actions, onOpen }: {
	studies: ProjectContents["studies"];
	actions: RowActions;
	onOpen: (id: string) => Promise<void>;
}) {
	const { busy, editing, choice, act } = actions;
	return <ul className="file-list" aria-label="Studies">
		{studies.map(study => <li key={study.id}>
			<div className="project-item-summary">
				{choice("study", study.id, study.title)}
				<div><strong>{study.title}</strong> <span className="muted small">{study.variants} variants · {study.state} · {when(study.createdAt)}</span></div>
			</div>
			{!editing && <button onClick={act(study.id, () => onOpen(study.id))} disabled={busy !== undefined}>
				{busy === study.id ? "Opening…" : "Open"}
			</button>}
		</li>)}
	</ul>;
}

/** Written reports: open as HTML in the browser, or save as PDF. */
export function ReportEntries({ reports, actions }: { reports: ProjectContents["reports"]; actions: RowActions }) {
	const { busy, editing, act } = actions;
	return <ul className="file-list" aria-label="Reports">
		{reports.map(report => <li key={report.id}>
			<div className="project-item-summary">
				<div><strong>{report.title}</strong> <span className="muted small">{report.scope.kind === "study" ? "study" : "run"} · {report.status === "verified" ? "verified" : "verified, with notes"} · {report.language === "zh" ? "Chinese" : "English"} · {when(report.createdAt)}</span></div>
			</div>
			{!editing && <div className="row">
				<button onClick={act(`open:${report.id}`, () => window.thermal.openReport(report.id))} disabled={busy !== undefined}>
					{busy === `open:${report.id}` ? "Opening…" : "Open"}
				</button>
				<button onClick={act(`pdf:${report.id}`, async () => { await window.thermal.saveReportPdf(report.id); })} disabled={busy !== undefined}>
					{busy === `pdf:${report.id}` ? "Saving…" : "Save PDF…"}
				</button>
			</div>}
		</li>)}
	</ul>;
}

export function RunEntries({ runs, actions, onPreview, onOpen }: {
	runs: ProjectContents["runs"];
	actions: RowActions;
	onPreview: (id: string) => Promise<void>;
	onOpen: (id: string, cells?: number) => Promise<void>;
}) {
	const { busy, editing, choice, act } = actions;
	return <ul className="file-list" aria-label="Runs">
		{runs.map(run => <li key={run.runId}>
			<div className="project-item-summary">
				{choice("run", run.runId, run.title)}
				<div>
					<strong>{run.title}</strong>
					<div className="muted small">{run.setup}</div>
					<div className="small">
						<span className={`state state-${run.state}`}>{run.state}</span> · {run.iterations} iterations
						{run.cells ? ` · ${(run.cells / 1e6).toFixed(2)} M cells` : ""}
						{run.headline.map(metric => ` · ${metric.label} ${metric.value}`).join("")}
					</div>
					<div className="muted small">{when(run.finishedAt)}</div>
				</div>
			</div>
			{!editing && <div className="row">
				<button onClick={act(`mesh-${run.runId}`, () => onPreview(run.runId))} disabled={busy !== undefined}>
					{busy === `mesh-${run.runId}` ? "Drawing…" : "Mesh"}
				</button>
				<button onClick={act(run.runId, () => onOpen(run.runId, run.cells))} disabled={busy !== undefined}>
					{busy === run.runId ? "Opening…" : "Open"}
				</button>
			</div>}
		</li>)}
	</ul>;
}
