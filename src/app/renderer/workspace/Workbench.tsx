import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AppStatus } from "../../shared/api.ts";
import { workspaceActivityLabels, type WorkspaceActivity } from "../../shared/workspace-activity.ts";
import type { RunStatus } from "../../../engine/types.ts";
import type { ReviewGridCheckpoint } from "../../shared/review-grid-checkpoint.ts";
import { SplitPane } from "./SplitPane.tsx";
import { Icon } from "../ui/Icon.tsx";
import { PreviewSummary } from "./PreviewSummary.tsx";
import { AssistantWorkspace, isAssistantPanel, type AssistantPanel, type ChatPanelContent, type WorkbenchMode } from "./AssistantWorkspace.tsx";
import type { SimulationWorkflowProps } from "../workflow/SimulationWorkflowCard.tsx";

function layoutPreference(key: string): string | null {
	try { return localStorage.getItem("thermal.workbench." + key); }
	catch { return null; }
}

function rememberLayout(key: string, value: string) {
	try { localStorage.setItem("thermal.workbench." + key, value); }
	catch { /* The current layout remains usable when storage is unavailable. */ }
}

export type ResourcePanel = "project" | "materials" | "tutorials" | "collaboration" | "settings" | "cooling";

function ResourceDrawer({ children, modalOpen, onClose }: { children: ReactNode; modalOpen: boolean; onClose: () => void }) {
	const ref = useRef<HTMLDivElement>(null);
	const clickedOutside = useRef(false);
	useEffect(() => {
		const previous = document.activeElement;
		ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
		return () => {
			// An outside click may focus an input or activate a different control.
			if (clickedOutside.current) return;
			queueMicrotask(() => {
				if (previous instanceof HTMLElement && previous.isConnected && !document.querySelector("dialog[open]")) previous.focus();
			});
		};
	}, []);
	useEffect(() => {
		const dialogActive = () => modalOpen || !!document.querySelector("dialog[open]");
		const key = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented && !dialogActive()) {
				event.preventDefault();
				onClose();
			}
		};
		const click = (event: MouseEvent) => {
			const target = event.target;
			if (!(target instanceof Element) || ref.current?.contains(target)) return;
			// The resource triggers already handle switching and toggling.
			if (target.closest(".topbar nav button[aria-pressed], .app-select-popup") || dialogActive()) return;
			clickedOutside.current = true;
			onClose();
		};
		window.addEventListener("keydown", key);
		document.addEventListener("click", click, true);
		return () => {
			window.removeEventListener("keydown", key);
			document.removeEventListener("click", click, true);
		};
	}, [modalOpen, onClose]);
	return <div ref={ref} className="resource-layer">
		<SplitPane id="resources" label="Resize resource drawer" axis="horizontal" initialRatio={0.67} minFirst={80} minSecond={300}
			className="drawer-split" first={null} second={children} />
	</div>;
}

export function Workbench({ status, activity, projectPending, navigation, title, viewKind, previewSummary, run, checkpoint, assistant, workflow, assistantRequest, setupReviewRequest, historicalMeshRequest, viewer, results, resources, panel, onPanel, onImport, onUseForAnalysis, importingModel, analysisSelectionPending, modalOpen }: {
	status?: AppStatus;
	activity?: WorkspaceActivity;
	projectPending: boolean;
	navigation: ReactNode;
	title: string;
	viewKind?: "geometry" | "mesh";
	previewSummary?: string;
	run?: RunStatus;
	checkpoint?: ReviewGridCheckpoint;
	assistant: (content: ChatPanelContent) => ReactNode;
	workflow?: SimulationWorkflowProps;
	assistantRequest?: { text: string };
	setupReviewRequest?: object;
	historicalMeshRequest?: number;
	viewer: ReactNode;
	results: ReactNode;
	resources?: ReactNode;
	panel?: ResourcePanel;
	onPanel: (panel?: ResourcePanel) => void;
	onImport: () => void;
	onUseForAnalysis?: () => void;
	importingModel?: boolean;
	analysisSelectionPending?: boolean;
	modalOpen: boolean;
}) {
	const [compact, setCompact] = useState(() => window.matchMedia("(max-width: 900px)").matches);
	const [assistantHidden, setAssistantHidden] = useState(false);
	const [compactAssistant, setCompactAssistant] = useState(false);
	const [resultsHidden, setResultsHidden] = useState(false);
	const [reviewJump, setReviewJump] = useState(0);
	const [mode, setMode] = useState<WorkbenchMode>(() => layoutPreference("mode") === "three" ? "three" : "single");
	const [selected, setSelected] = useState<AssistantPanel>(() => {
		const saved = layoutPreference("panel");
		return isAssistantPanel(saved) ? saved : "chat";
	});
	const choosePanel = (next: AssistantPanel) => {
		setSelected(next);
		rememberLayout("panel", next);
	};
	const chooseMode = (next: WorkbenchMode) => {
		setMode(next);
		rememberLayout("mode", next);
	};
	const openSetupReview = () => {
		setAssistantHidden(false);
		setCompactAssistant(true);
		choosePanel("setup");
		setReviewJump(value => value + 1);
	};
	useEffect(() => { if (setupReviewRequest) openSetupReview(); }, [setupReviewRequest]);
	useEffect(() => { if (historicalMeshRequest !== undefined) setCompactAssistant(false); }, [historicalMeshRequest]);
	const three = !compact && mode === "three";
	const filename = useRef<HTMLSpanElement>(null);
	const focusedRequest = useRef<typeof assistantRequest>(undefined);
	useEffect(() => {
		if (!assistantRequest) return;
		setAssistantHidden(false);
		setCompactAssistant(true);
		if (!three) choosePanel("chat");
	}, [assistantRequest]);
	useEffect(() => {
		const media = window.matchMedia("(max-width: 900px)");
		const changed = () => { setCompact(media.matches); setCompactAssistant(false); };
		media.addEventListener("change", changed);
		return () => media.removeEventListener("change", changed);
	}, []);
	const assistantVisible = three || (compact ? compactAssistant : !assistantHidden);
	const showingHistoricalMesh = historicalMeshRequest !== undefined;
	useEffect(() => {
		if (!assistantRequest || focusedRequest.current === assistantRequest || !assistantVisible ||
			(!three && selected !== "chat") || modalOpen) return;
		const frame = requestAnimationFrame(() => {
			const composer = document.getElementById("assistant-prompt");
			composer?.focus();
			if (composer && document.activeElement === composer) focusedRequest.current = assistantRequest;
		});
		return () => cancelAnimationFrame(frame);
	}, [assistantRequest, assistantVisible, three, selected, modalOpen]);
	const toggleAssistant = () => compact ? setCompactAssistant((value) => !value) : setAssistantHidden((value) => !value);
	const togglePanel = (next: ResourcePanel) => onPanel(panel === next ? undefined : next);
	const preview = viewKind === "geometry" ? "Model preview" : viewKind === "mesh" ? "Mesh preview" : undefined;
	const activityLabel = activity ? workspaceActivityLabels[activity.kind] : status?.model ? "AI ready" : "Set up AI";
	const activityTitle = [activityLabel, activity?.detail, status?.model?.name].filter(Boolean).join(" · ");
	return <>
		<header className="topbar" inert={modalOpen}>
			<div className="brand"><img src="./app-logo.png" alt="" width="32" height="32" /><span>ThermalSim</span></div>
			{navigation}
			<div className="import-actions">
				<button onClick={onImport} className="import-button" disabled={projectPending || importingModel}><Icon name="upload" />Import model</button>
				{!compact && <button type="button" className="icon-button" aria-label="Three-column layout"
					aria-pressed={three} aria-controls="workspace-first workspace-second"
					title={three ? "Three Columns · Switch to Single Column" : "Single Column · Switch to Three Columns"}
					disabled={projectPending} onClick={() => chooseMode(three ? "single" : "three")}>
					<Icon name={three ? "layoutThree" : "layoutSingle"} />
				</button>}
			</div>
			<div className="spacer" />
			<nav aria-label="Workspace resources" inert={projectPending}>
				<button aria-label="Project & results" aria-pressed={panel === "project"} onClick={() => togglePanel("project")}><Icon name="project" /><span>Project &amp; results</span></button>
				<button aria-label="Materials" aria-pressed={panel === "materials"} onClick={() => togglePanel("materials")}><Icon name="materials" /><span>Materials</span></button>
				<button aria-label="Tutorials" aria-pressed={panel === "tutorials"} onClick={() => togglePanel("tutorials")}><Icon name="book" /><span>Tutorials</span></button>
				<button aria-label="ChatGPT collaboration" aria-pressed={panel === "collaboration"} onClick={() => togglePanel("collaboration")}><Icon name="send" /><span>ChatGPT</span></button>
				<button className={"model-status" + (activity ? " working" : "")} aria-label="AI model status"
					aria-description={activityTitle} title={activityTitle} onClick={() => onPanel("settings")}>
					<span className={"status-dot" + (!status?.model ? " unconfigured" : "")} />
					<span>{activityLabel}</span>
				</button>
				<button className="icon-button" aria-label="Open settings" onClick={() => onPanel("settings")}><Icon name="settings" /></button>
			</nav>
		</header>
		{projectPending && <div className="sr-only" role="status">Opening project…</div>}
		{status?.projectNotice && <div className="banner" role="alert" inert={modalOpen}>
			<Icon name="warning" /><div>{status.projectNotice}</div>
		</div>}
		{status && (!status.runtime.openfoam || !status.model || status.pathProblem) && <div className="banner" role="status" inert={modalOpen}>
			<Icon name="warning" /><div>{status.pathProblem ?? (!status.runtime.openfoam ? "OpenFOAM is not installed in the app folder." : "Local setup, /material and reports are available. Choose an AI model for open-ended chat.")}</div>
			<button onClick={() => onPanel("settings")}>Open settings</button>
		</div>}
		<main className={`workspace${compact && assistantVisible ? " assistant-overlay-open" : ""}${three ? " workspace-three" : ""}`} inert={modalOpen || projectPending}>
			<SplitPane id="workspace" layoutKey={three ? "workspace-three" : "workspace"} label="Resize assistant and workspace"
				axis={three ? "vertical" : "horizontal"} initialRatio={three ? 0.55 : 0.265}
				minFirst={three ? 285 : 300} minSecond={three ? 264 : 480}
				collapsed={!three && (compact || assistantHidden) ? "first" : undefined}
				firstOverlay={compact && assistantVisible}
				first={<><AssistantWorkspace three={three} selected={selected} onSelect={choosePanel} chat={assistant} workflow={workflow}
					onReviewSetup={openSetupReview} reviewJump={reviewJump} />
					{compact && <button className="compact-close icon-button" aria-label="Close assistant" onClick={() => setCompactAssistant(false)}><Icon name="close" /></button>}</>}
				second={<section className="viewer-workspace" aria-label="Simulation workspace">
					<div className="workspace-heading">
						<div className="workspace-title">
							<h1 title={title}><span ref={filename} className="workspace-filename">{title || "Your simulation workspace"}</span></h1>
							<div className="view-context">
								{preview ? <PreviewSummary key={`${viewKind}:${title}`} label={preview} summary={previewSummary} titleRef={filename} /> : checkpoint ? <span className="status-chip">Review-grid checkpoint · iteration {checkpoint.iteration.toLocaleString()} · {checkpoint.converged ? "Validation required" : "Unconverged"}</span> : run ? <span className={"status-chip state-" + run.state}><span className="status-dot" />{run.state}</span> : <span className="muted">Import a model or describe a design to begin</span>}
								{!preview && run && <span className="muted">{run.iteration.toLocaleString()} iterations</span>}
								{activity?.kind === "agent" && <span className="activity-label"><span className="tool-dot" />Assistant working</span>}
							</div>
						</div>
						<div className="workspace-actions">
							{onUseForAnalysis && <button className="primary" disabled={!!activity && activity.kind !== "preview" || analysisSelectionPending} onClick={onUseForAnalysis}>Use for current analysis</button>}
							<button className="cooling-setup-button" aria-label="Cooling setup" disabled={!!activity && activity.kind !== "preview"} onClick={() => onPanel("cooling")}><Icon name="temperature" /><span>Cooling setup</span></button>
							{!three && <button className="icon-button" aria-label={assistantVisible ? "Hide assistant" : "Show assistant"} aria-pressed={assistantVisible} onClick={toggleAssistant} title="Show or hide the assistant"><Icon name="panel" /></button>}
							{!three && !showingHistoricalMesh && <button className="icon-button" aria-label={resultsHidden ? "Show results" : "Hide results"} aria-pressed={!resultsHidden} onClick={() => setResultsHidden((value) => !value)} title="Show or hide results"><Icon name="activity" /></button>}
						</div>
					</div>
					<SplitPane id="viewer-results" layoutKey={three ? "viewer-results-three" : "viewer-results"}
						label="Resize 3D view and results" axis={three ? "horizontal" : "vertical"}
						initialRatio={three ? 0.56 : 0.65} minFirst={230} minSecond={three ? 280 : 185}
						collapsed={showingHistoricalMesh || (!three && resultsHidden) ? "second" : undefined} first={viewer} second={results} />
				</section>}
			/>
			{resources && <ResourceDrawer modalOpen={modalOpen} onClose={() => onPanel(undefined)}>{resources}</ResourceDrawer>}
		</main>
	</>;
}
