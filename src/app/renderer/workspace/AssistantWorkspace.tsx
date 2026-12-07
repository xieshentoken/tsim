import { useLayoutEffect, useRef, type ReactNode } from "react";
import { ErrorBoundary } from "../ErrorBoundary.tsx";
import { Icon } from "../ui/Icon.tsx";
import { SimulationWorkflowCard, type SimulationWorkflowProps, type WorkflowSections } from "../workflow/SimulationWorkflowCard.tsx";

const panels = [
	{ id: "chat", label: "Chat", compactLabel: "Chat" },
	{ id: "cad", label: "CAD Repair", compactLabel: "CAD" },
	{ id: "setup", label: "Simulation Setup", compactLabel: "Setup" },
] as const;

export type AssistantPanel = typeof panels[number]["id"];
export type WorkbenchMode = "single" | "three";
export interface ChatPanelContent {
	preparingMesh: boolean;
	historicalMeshRunIds?: string[];
	panelControls?: ReactNode;
	headerActions: ReactNode;
}

export function isAssistantPanel(value: string | null): value is AssistantPanel {
	return panels.some(panel => panel.id === value);
}

export function AssistantWorkspace({ three, selected, onSelect, chat, workflow, onReviewSetup, reviewJump }: {
	three: boolean;
	selected: AssistantPanel;
	onSelect: (panel: AssistantPanel) => void;
	chat: (content: ChatPanelContent) => ReactNode;
	workflow?: SimulationWorkflowProps;
	onReviewSetup: () => void;
	reviewJump: number;
}) {
	const restoreFocus = useRef<AssistantPanel | undefined>(undefined);
	const activeTab = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (restoreFocus.current !== selected) return;
		activeTab.current?.focus();
		restoreFocus.current = undefined;
	}, [selected]);
	const render = ({ cad, cadStatus, setup, setupTitle, setupStatus, checkedMeshCaseId, cloudMeshLocation, historicalMeshRunIds, hasSetupReview, preparingMesh = false }: WorkflowSections) => (
		<section className="assistant-workspace" aria-label="Assistant workspace">
			<div className="assistant-panels" data-columns={three ? 3 : 1}>
				{panels.map(({ id, label }) => {
					const status = id === "cad" ? cadStatus : id === "setup" ? setupStatus : undefined;
					const panelControls = !three && selected === id ? <div className="assistant-panel-switcher" role="group" aria-label="Assistant panel">
						{panels.map(({ id: tab, label: name, compactLabel }) => {
							const tabStatus = tab === "cad" ? cadStatus : tab === "setup" ? setupStatus : undefined;
							return <button key={tab} ref={tab === selected ? activeTab : undefined} aria-label={name} aria-pressed={selected === tab}
								aria-controls={`assistant-${tab}`} title={tabStatus ?? name}
								onClick={() => { if (tab !== selected) { restoreFocus.current = tab; onSelect(tab); } }}>
								<span className="assistant-tab-label">{name}</span>
								<span className="assistant-tab-compact" aria-hidden="true">{compactLabel}</span>
								{tabStatus && <span className="assistant-panel-dot" aria-hidden="true" />}
							</button>;
						})}
					</div> : undefined;
					const meshStatus = cloudMeshLocation ? "Mesh checked on runtime" : checkedMeshCaseId ? "Mesh checks passed" : undefined;
					const headerActions = <>
						{hasSetupReview && <button className="assistant-setup-link" onClick={onReviewSetup}
							aria-label="Review simulation setup" title="Review simulation setup" aria-controls="assistant-setup">
							<Icon name="settings" size={14} /><span>Review simulation setup</span>
						</button>}
						{meshStatus && <span className="assistant-panel-status chat-mesh-status" role="status"
							aria-label={meshStatus} title={`${meshStatus} · ${cloudMeshLocation ?? checkedMeshCaseId}`}>
							<Icon name="check" size={14} /><span>{meshStatus}</span>
						</span>}
					</>;
					return <section key={id} className="assistant-panel" id={`assistant-${id}`}
						aria-label={label} hidden={!three && selected !== id}>
						{id === "chat" ? chat({ preparingMesh, historicalMeshRunIds, panelControls, headerActions }) : <>
							<header className={`assistant-panel-header${panelControls ? " assistant-compact-header" : ""}`}>
								{panelControls ?? <h2>{label}</h2>}
								{status && <span className="assistant-panel-status" title={status}>{status}</span>}
								{id === "setup" && setupTitle && <span className="assistant-panel-caption" title={setupTitle}>{setupTitle}</span>}
							</header>
							<div className="assistant-panel-scroll" tabIndex={0} aria-label={`${label} details`}>
								{id === "cad" ? cad ?? <p className="assistant-panel-empty">No processing history for this task yet.</p>
									: setup ?? <p className="assistant-panel-empty">No simulation setup in this conversation.</p>}
							</div>
						</>}
					</section>;
				})}
			</div>
		</section>
	);
	return workflow ? <ErrorBoundary name="assistant workspace">
		<SimulationWorkflowCard key={JSON.stringify([workflow.project, workflow.taskId])} {...workflow} reviewJump={reviewJump} render={render} />
	</ErrorBoundary> : render({});
}
