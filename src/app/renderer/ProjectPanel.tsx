/** Browse and edit the open project's models and simulation history. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ProjectContents } from "../shared/api.ts";
import type { ProjectDeleteItem, ProjectDeleteOutcome, ProjectDeleteRequest } from "../shared/project-delete.ts";
import { Icon } from "./ui/Icon.tsx";
import { ProjectDeleteDialog } from "./project/ProjectDeleteDialog.tsx";
import { CaseExportDialog } from "./project/CaseExportDialog.tsx";
import { ModelEntries, ReportEntries, RunEntries, StudyEntries } from "./project/ProjectEntries.tsx";
import { ReviewGridCheckpointEntries } from "./project/ReviewGridCheckpointEntries.tsx";
import { SpreaderEntries } from "./project/SpreaderEntries.tsx";
import type { ReviewGridCheckpoint } from "../shared/review-grid-checkpoint.ts";

type ProjectSection = "models" | "results";
const RUNS_PER_BATCH = 20;
const sectionKey = (project: string) => `thermal.project-section.v1.${project}`;
const itemKey = ({ kind, id }: ProjectDeleteItem) => `${kind}:${id}`;

function initialSection(contents: ProjectContents): ProjectSection {
	try {
		const saved = localStorage.getItem(sectionKey(contents.project));
		if (saved === "models" || saved === "results") return saved;
	} catch { /* A blocked preference store still allows browsing. */ }
	return contents.runs.length || contents.studies.length || contents.reviewGridCheckpoints?.length || contents.spreaderRuns?.length ? "results" : "models";
}

export function ProjectPanel(props: {
	onClose: () => void;
	onImportModels: () => Promise<void>;
	onImportResults: () => Promise<void>;
	onOpenRun: (runId: string, cells?: number) => Promise<void>;
	onOpenStudy: (id: string) => Promise<void>;
	onOpenCheckpoint?: (checkpoint: ReviewGridCheckpoint) => Promise<void>;
	onAskAbout: (path: string) => void;
	onPreviewModel: (path: string) => Promise<void>;
	onUseForAnalysis?: (path: string) => Promise<void>;
	onPreviewMesh: (runId: string) => Promise<void>;
	/** Bumped by the app after imports, so the lists refresh. */
	version: number;
	projectNames?: Record<string, string>;
	locked?: boolean;
	onDelete: (request: ProjectDeleteRequest) => Promise<ProjectDeleteOutcome>;
	onAskExport: (text: string) => void;
	onExportModalChange?: (open: boolean) => void;
}) {
	const [contents, setContents] = useState<ProjectContents>();
	const [section, setSection] = useState<ProjectSection>();
	const [query, setQuery] = useState("");
	const [runLimit, setRunLimit] = useState(RUNS_PER_BATCH);
	const [studiesOpen, setStudiesOpen] = useState(false);
	const [busy, setBusy] = useState<string>();
	const [error, setError] = useState<string>();
	const [editing, setEditing] = useState(false);
	const [selected, setSelected] = useState<ProjectDeleteItem[]>([]);
	const [confirming, setConfirming] = useState(false);
	const [message, setMessage] = useState<string>();
	const [exporting, setExporting] = useState(false);
	const drawer = useRef<HTMLElement>(null);
	const loadRevision = useRef(0);
	const panelId = useId();
	const activeSection = section ?? "models";

	useEffect(() => {
		props.onExportModalChange?.(exporting);
		return () => props.onExportModalChange?.(false);
	}, [exporting, props.onExportModalChange]);

	const load = useCallback(async () => {
		const revision = ++loadRevision.current;
		try {
			const next = await window.thermal.projectContents();
			if (revision !== loadRevision.current) return;
			const preferred = initialSection(next);
			setContents(next);
			setSection(current => current ?? preferred);
			setSelected(items => {
				if (!items.length) return items;
				const existing = new Set([
					...next.models.map(model => itemKey({ kind: "model", id: model.path })),
					...next.runs.map(run => itemKey({ kind: "run", id: run.runId })),
					...next.studies.map(study => itemKey({ kind: "study", id: study.id })),
				]);
				return items.filter(item => existing.has(itemKey(item)));
			});
		} catch (cause) {
			if (revision === loadRevision.current) setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, []);
	useEffect(() => {
		void load();
		return () => { loadRevision.current++; };
	}, [load, props.version]);

	const locked = props.locked || contents?.runs.some(run => ["running", "queued", "meshing"].includes(run.state))
		|| contents?.studies.some(study => study.state === "running");
	const { runs, studies, checkpoints, spreaders } = useMemo(() => {
		const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
		const matches = (fields: string[]) => {
			const text = fields.join(" ").toLowerCase();
			return terms.every(term => text.includes(term));
		};
		return {
			runs: contents?.runs.filter(run => matches([run.title, run.runId, run.caseName, run.setup])) ?? [],
			studies: contents?.studies.filter(study => matches([study.title, study.id])) ?? [],
			checkpoints: contents?.reviewGridCheckpoints?.filter(checkpoint => matches([checkpoint.title, checkpoint.id, checkpoint.taskId, checkpoint.validationStatus])) ?? [],
			spreaders: contents?.spreaderRuns?.filter(run => matches([run.title, run.id, run.mode, run.status])) ?? [],
		};
	}, [contents, query]);

	const shownRuns = runs.slice(0, runLimit);
	const visibleItems: ProjectDeleteItem[] = !editing ? [] : activeSection === "models"
		? (contents?.models.map(model => ({ kind: "model", id: model.path })) ?? [])
		: [
			...shownRuns.map(run => ({ kind: "run" as const, id: run.runId })),
			...(studiesOpen ? studies.map(study => ({ kind: "study" as const, id: study.id })) : []),
		];
	const selectedKeys = new Set(selected.map(itemKey));
	const modelCount = selected.filter(item => item.kind === "model").length;
	const resultCount = selected.length - modelCount;
	const unselectedVisible = visibleItems.filter(item => !selectedKeys.has(itemKey(item)));
	const editDisabled = !!busy || !!locked;

	const switchSection = (next: ProjectSection) => {
		if (!contents || busy || confirming || exporting || next === activeSection) return;
		setSection(next);
		try { localStorage.setItem(sectionKey(contents.project), next); } catch { /* The current tab still changes. */ }
		drawer.current?.scrollTo({ top: 0 });
	};
	const updateQuery = (value: string) => {
		setQuery(value);
		setRunLimit(RUNS_PER_BATCH);
		setStudiesOpen(editing || value.trim().length > 0);
	};
	const choice = (kind: ProjectDeleteItem["kind"], id: string, label: string) => {
		if (!editing) return null;
		const item = { kind, id };
		const key = itemKey(item);
		return <input type="checkbox" className="project-select" aria-label={`Select ${label}`}
			checked={selectedKeys.has(key)} disabled={editDisabled} onChange={event => {
				const checked = event.target.checked;
				setSelected(items => {
					if (!checked) return items.filter(entry => itemKey(entry) !== key);
					return items.some(entry => itemKey(entry) === key) ? items : [...items, item];
				});
			}} />;
	};
	const remove = async () => {
		if (!contents || !selected.length || editDisabled) return;
		setBusy("delete");
		setError(undefined);
		setMessage(undefined);
		try {
			const result = await props.onDelete({ project: contents.project, items: selected });
			const deleted = new Set(result.deleted.map(itemKey));
			setSelected(items => items.filter(item => !deleted.has(itemKey(item))));
			setMessage(`${result.deleted.length} ${result.deleted.length === 1 ? "item" : "items"} moved to Trash.`);
			if (result.failures.length) setError(result.failures.map(failure => `${failure.item.id}: ${failure.message}`).join("\n"));
			await load();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(undefined);
			setConfirming(false);
		}
	};
	const act = (key: string, action: () => Promise<void>) => () => {
		setBusy(key);
		setError(undefined);
		const revision = loadRevision.current;
		void action().then(() => {
			if (revision === loadRevision.current) return load();
		}, (cause: Error) => setError(cause.message)).finally(() => setBusy(undefined));
	};
	const rowActions = { busy, editing, choice, act };
	const tabs = [
		{ key: "models", label: "3D models", count: contents?.models.length },
		{ key: "results", label: "Results", count: contents ? contents.runs.length + contents.studies.length + (contents.reviewGridCheckpoints?.length ?? 0) + (contents.spreaderRuns?.length ?? 0) : undefined },
	] as const;
	const selectionLabels = confirming ? selected.map(item => {
		const title = item.kind === "run" ? contents?.runs.find(run => run.runId === item.id)?.title
			: item.kind === "study" ? contents?.studies.find(study => study.id === item.id)?.title : undefined;
		return title ? `${item.kind}: ${title} (${item.id})` : `${item.kind}: ${item.id}`;
	}) : [];

	return <aside className="project-panel" aria-label="Project" ref={drawer}>
		<header className="project-panel-header">
			<div className="row spread project-panel-title">
				<h2>Project {contents && <span className="muted">· {props.projectNames?.[contents.project] ?? contents.project}</span>}</h2>
				<div className="row">
					<button disabled={editDisabled || editing || !contents} onClick={() => setExporting(true)}>Export…</button>
					<button disabled={editDisabled || !contents} aria-pressed={editing} onClick={() => {
						if (!editing) setStudiesOpen(true);
						setEditing(!editing);
						setSelected([]);
						setMessage(undefined);
					}}>{editing ? "Done" : "Edit"}</button>
					<button disabled={!!busy} onClick={props.onClose}>Close</button>
				</div>
			</div>
			<div className="segmented project-section-tabs" role="tablist" aria-label="Project contents" onKeyDown={event => {
				let next: ProjectSection;
				if (event.key === "Home") next = "models";
				else if (event.key === "End") next = "results";
				else if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = activeSection === "models" ? "results" : "models";
				else return;
				if (busy || confirming || exporting) return;
				event.preventDefault();
				switchSection(next);
				document.getElementById(`${panelId}-tab-${next}`)?.focus({ preventScroll: true });
			}}>
				{tabs.map(tab => <button key={tab.key} id={`${panelId}-tab-${tab.key}`} type="button" role="tab"
					aria-selected={activeSection === tab.key} aria-controls={`${panelId}-panel-${tab.key}`}
					tabIndex={activeSection === tab.key ? 0 : -1}
					disabled={!!busy || confirming || exporting || !contents} onClick={() => switchSection(tab.key)}>
					{tab.label}{tab.count === undefined ? "" : ` (${tab.count})`}
				</button>)}
			</div>
			{editing && <div className="project-edit-toolbar" role="group" aria-label="Project selection">
				<span className="small" role="status">
					{selected.length} selected · {modelCount} {modelCount === 1 ? "model" : "models"} · {resultCount} {resultCount === 1 ? "result" : "results"}
				</span>
				<button disabled={editDisabled || !unselectedVisible.length}
					onClick={() => setSelected(items => {
						const keys = new Set(items.map(itemKey));
						return [...items, ...visibleItems.filter(item => !keys.has(itemKey(item)))];
					})}>Select visible</button>
				<button disabled={editDisabled || !selected.length} onClick={() => setSelected([])}>Clear selection</button>
				<button className="project-delete-button" disabled={editDisabled || !selected.length} onClick={() => setConfirming(true)}>Delete selected</button>
			</div>}
		</header>

		{exporting && contents && <CaseExportDialog project={contents.project} runs={contents.runs} locked={!!locked || !!busy} onClose={() => setExporting(false)} onAsk={props.onAskExport} />}
		{confirming && <ProjectDeleteDialog labels={selectionLabels} pending={busy === "delete"} onCancel={() => setConfirming(false)} onConfirm={() => void remove()} />}
		<div className="project-panel-content">
			{message && <p className="small" role="status">{message}</p>}
			{error && <div className="msg msg-error" role="alert">{error}<button className="link" onClick={() => { setError(undefined); void load(); }}>Try again</button></div>}
			{!contents && !error && <p className="muted small" role="status">Loading project contents…</p>}

			<section role="tabpanel" id={`${panelId}-panel-models`} aria-labelledby={`${panelId}-tab-models`} hidden={activeSection !== "models"} tabIndex={0}>
				{activeSection === "models" && contents && <>
					<div className="row project-view-actions">
						<button onClick={act("models", props.onImportModels)} disabled={editDisabled || editing}>
							{busy === "models" ? "Importing…" : "Import model…"}
						</button>
					</div>
					{contents.models.length === 0 && <p className="muted small">No models yet. Import a STEP file, or drop one on the window.</p>}
					<ModelEntries models={contents.models} actions={rowActions} onPreview={props.onPreviewModel} onAsk={props.onAskAbout}
						onUseForAnalysis={props.onUseForAnalysis} analysisDisabled={editDisabled} />
				</>}
			</section>

			<section role="tabpanel" id={`${panelId}-panel-results`} aria-labelledby={`${panelId}-tab-results`} hidden={activeSection !== "results"} tabIndex={0}>
				{activeSection === "results" && <>
					<div className="row project-view-actions">
						<label className="project-result-search">
							<Icon name="search" size={15} />
							<input type="search" aria-label="Search results" placeholder="Search results…" value={query}
								disabled={!!busy} onChange={event => updateQuery(event.target.value)} />
						</label>
						<button onClick={act("results", props.onImportResults)} disabled={editDisabled || editing}>
							{busy === "results" ? "Importing…" : "Import results…"}
						</button>
					</div>
					{!runs.length && !studies.length && !checkpoints.length && !spreaders.length && <p className="muted small" role="status">
						{query.trim() ? "No matching results." : "No finished runs yet. Import results from another project or computer."}
					</p>}
					{checkpoints.length > 0 && props.onOpenCheckpoint && <>
						<h4>Review-grid checkpoints</h4>
						<ReviewGridCheckpointEntries checkpoints={checkpoints} disabled={editDisabled || editing}
							onOpen={checkpoint => act(`checkpoint-${checkpoint.id}`, () => props.onOpenCheckpoint!(checkpoint))()} />
					</>}
					{contents && spreaders.length > 0 && !editing && <SpreaderEntries key={contents.project} project={contents.project} runs={spreaders} />}
					{(contents?.reports?.length ?? 0) > 0 && !query.trim() && <>
						<h4>Reports</h4>
						<ReportEntries reports={contents!.reports} actions={rowActions} />
					</>}
					{studies.length > 0 && <div className="project-studies">
						<button className="project-studies-toggle" aria-expanded={studiesOpen} aria-controls={`${panelId}-studies`}
							onClick={() => setStudiesOpen(open => !open)}>
							<Icon name="chevron" size={13} />Studies ({studies.length})
						</button>
						<div id={`${panelId}-studies`} hidden={!studiesOpen}>
							{studiesOpen && <StudyEntries studies={studies} actions={rowActions} onOpen={props.onOpenStudy} />}
						</div>
					</div>}
					{shownRuns.length > 0 && <>
						<div className="row spread project-run-heading">
							<h4>Runs</h4>
							<span className="muted small" role="status">Showing {shownRuns.length} of {runs.length} {runs.length === 1 ? "run" : "runs"}</span>
						</div>
						<RunEntries runs={shownRuns} actions={rowActions} onPreview={props.onPreviewMesh} onOpen={props.onOpenRun} />
						{shownRuns.length < runs.length && <button className="project-load-more" onClick={() => setRunLimit(limit => limit + RUNS_PER_BATCH)}>Load more</button>}
					</>}
				</>}
			</section>
		</div>
	</aside>;
}
