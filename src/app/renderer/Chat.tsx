import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatItem, ContextUsage, ModelInfo } from "../shared/api.ts";
import { ModelStatus } from "./chat/ModelStatus.tsx";
import { Icon } from "./ui/Icon.tsx";
import { CHAT_COMMANDS, CHATGPT_COMMANDS, MATERIAL_COMMAND, REPORT_COMMAND, REPORTSIM_COMMAND, materialCommand, chatCommand, chatGPTCommand, reportCommand } from "../shared/chat-commands.ts";
import { HistoryNavigator } from "./chat/HistoryNavigator.tsx";
import { messageKey, useChatHistory } from "./chat/useChatHistory.ts";
import { Markdown } from "./Markdown.tsx";
import { CHAT_STEP_MAX_BYTES, type ChatAttachment } from "../shared/attachments.ts";
import { Attachments } from "./chat/Attachments.tsx";
import { SolverResultCard, solverCardRunId } from "./chat/SolverResultCard.tsx";
import type { SolverResultEvidence } from "../shared/solver-result.ts";
import { MeshToolState } from "./chat/MeshToolState.tsx";
import { MESH_STAGE_LABELS } from "../shared/mesh-progress.ts";
import type { WorkspaceActivity } from "../shared/workspace-activity.ts";
export type { ChatItem };

const TOOL_LABELS: Record<string, string> = {
	inspect_geometry: "Reading the CAD file", get_spec: "Reading the setup", update_spec: "Updating the setup",
	review_spec: "Waiting for confirmation", quick_estimate: "Hand estimate", estimate_resources: "Estimating resources",
	generate_case: "Generating the case", mesh_case: "Meshing", run_solver: "Solver", verify_results: "Checking results",
	prepare_conformal_mesh: "Preparing a conformal mesh",
	compute_metrics: "Computing metrics", show_view: "Showing results", explain_case_file: "Explaining a case file",
	choose_mesh: "Waiting for a mesh choice", start_study: "Starting a study", study_status: "Study",
	lookup_material: "Looking up materials", save_material: "Saving material", compare_materials: "Comparing materials", optimize: "Optimising",
	list_attachments: "Finding attached files", read_attachment: "Reading an attachment",
	read_workflow_draft: "Reading the simulation plan", draft_workflow_conditions: "Preparing simulation conditions",
	manage_chatgpt_connection: "Managing the ChatGPT connection",
	list_topology_cases: "Choose CNC cold plate", run_topology_study: "Awaiting CNC study confirmation", topology_study_status: "CNC study progress",
	cancel_topology_study: "Stop CNC study", show_topology_candidate: "Open CNC candidate",
	validate_topology_candidates: "Confirm 3D candidate validation", topology_validation_status: "3D validation progress", cancel_topology_validation: "Stop 3D validation",
	topology_calibration_reference: "Extract 2D calibration evidence",
	acceleration_status: "View simulation acceleration", configure_acceleration: "Configure simulation acceleration", capture_simulation_snapshot: "Save numerical fields",
	export_acceleration_dataset: "Export training data", train_acceleration_model: "Train field model", validate_acceleration_model: "Validate field model",
	run_acceleration_benchmark: "Compare full solve times", resume_topology_study: "Resume CNC study",
};

type CommandName = (typeof CHAT_COMMANDS)[number]["name"] | (typeof CHATGPT_COMMANDS)[number]["name"] | typeof REPORT_COMMAND.name | typeof REPORTSIM_COMMAND.name | typeof MATERIAL_COMMAND.name;

export function Chat({ items, busy, checkingStep, preparingMesh, panelControls, headerActions, onSend, onStop, seed, model, contextUsage, project, sessionKey = "legacy",
	onOpenResult, onOpenResultSetup, onReverifyResult, onOpenHistoricalMesh, historicalMeshRunIds, taskId, attachments = [], attachmentsLoading = false, attachmentBusy = false, attachmentError, onAttach, onRemoveAttachment, onUseForAnalysis, pathForFile }: {
	taskId?: string; onOpenResult?: (runId: string) => Promise<void>; onOpenResultSetup?: (evidence: SolverResultEvidence) => Promise<void>; onReverifyResult?: (evidence: SolverResultEvidence) => Promise<void>;
	onOpenHistoricalMesh?: (runId: string) => void; historicalMeshRunIds?: string[];
	project?: string; sessionKey?: string; panelControls?: ReactNode; headerActions?: ReactNode;
	items: ChatItem[]; busy: boolean; checkingStep?: WorkspaceActivity; preparingMesh: boolean; model?: ModelInfo; contextUsage?: ContextUsage; seed?: { text: string; append?: boolean; preserveDraft?: boolean };
	onUseForAnalysis?: (id: string) => void;
	attachments?: ChatAttachment[]; attachmentsLoading?: boolean; attachmentBusy?: boolean; attachmentError?: string;
	onAttach?: (paths?: string[], selection?: "files" | "folder") => Promise<void>; onRemoveAttachment?: (id: string) => Promise<void>; pathForFile?: (file: File) => string;
	onSend: (text: string, attachmentIds?: string[]) => Promise<void>; onStop: () => Promise<void>;
}) {
	const draftKey = `thermal.chat.draft.v1.${sessionKey}`;
	const [draft, setDraft] = useState(() => { try { return localStorage.getItem(draftKey) ?? ""; } catch { return ""; } });
	const savedDraftKey = draftKey + ".before-material";
	const [earlierDrafts, setEarlierDrafts] = useState<string[]>(() => { try { const saved = JSON.parse(localStorage.getItem(savedDraftKey) ?? "[]"); return Array.isArray(saved) ? saved.filter((value): value is string => typeof value === "string") : []; } catch { return []; } });
	const [sending, setSending] = useState(false);
	const [error, setError] = useState("");
	const [dragging, setDragging] = useState(false);
	const [commandIndex, setCommandIndex] = useState<number | null>(null);
	const commandMenuId = useId();
	const input = useRef<HTMLTextAreaElement>(null);
	const navigation = useChatHistory(items, sessionKey);
	const connectionCommand = chatGPTCommand(draft);
	const localReport = reportCommand(draft);
	const localMaterial = materialCommand(draft);
	const command = connectionCommand || localReport || localMaterial || chatCommand(draft);
	const prefix = draft.trim();
	const inputActionsLocked = busy || sending || !!checkingStep;
	const sendBlocked = inputActionsLocked || attachmentsLoading || preparingMesh;
	const remainingMeshRuns = useMemo(() => {
		if (!historicalMeshRunIds?.length) return [];
		const remaining = new Set(historicalMeshRunIds);
		for (const item of items) {
			if (item.kind !== "solverResult") continue;
			const runId = solverCardRunId(item);
			if (runId) remaining.delete(runId);
			if (!remaining.size) break;
		}
		return [...remaining];
	}, [historicalMeshRunIds, items]);
	const commandChoices = commandIndex !== null && !sendBlocked && prefix.startsWith("/")
		? [...(model ? CHAT_COMMANDS : []), MATERIAL_COMMAND, REPORT_COMMAND, REPORTSIM_COMMAND, ...CHATGPT_COMMANDS].filter(entry => entry.name.startsWith(prefix.toLowerCase()))
		: [];
	const selectedCommand = commandChoices[commandIndex ?? 0] ?? commandChoices[0];
	const optionId = (name: CommandName) => commandMenuId + "-" + name.slice(1).replaceAll(" ", "-");
	useEffect(() => {
		try { localStorage.setItem(draftKey, draft); } catch { setError("This draft cannot be saved on this device. Keep this task open until it is sent or copied."); }
	}, [draftKey, draft]);
	useEffect(() => {
		if (seed) {
			if (seed.preserveDraft && draft.trim() && draft !== seed.text) setEarlierDrafts(previous => previous.at(-1) === draft ? previous : [...previous, draft]);
			setDraft(current => seed.append && current.trim() ? `${current}\n\n${seed.text}` : seed.text);
			setError(""); input.current?.focus();
		}

	}, [seed]);
	useEffect(() => { try { localStorage.setItem(savedDraftKey, JSON.stringify(earlierDrafts)); } catch { setError("An earlier message draft could not be stored. Keep this task open and copy it before closing."); } }, [savedDraftKey, earlierDrafts]);

	const send = () => {
		const text = draft.trim();
		if (sendBlocked || (!text && !attachments.length)) return;
		if (!model && !connectionCommand && !localReport && !localMaterial) { setError("Choose an AI model in Settings. Your draft has been kept."); return; }
		navigation.latest();
		setDraft("");
		setError("");
		setSending(true);
		void onSend(text, command ? undefined : attachments.map(file => file.id)).catch((cause: Error) => {
			setError(cause.message);
			setDraft((current) => current || text);
		}).finally(() => setSending(false));
	};
	const chooseCommand = (name: CommandName) => {
		setDraft(name);
		input.current?.focus();
		setCommandIndex(null);
	};
	const composerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (selectedCommand) {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setCommandIndex(null);
				return;
			}
			if (!event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					const direction = event.key === "ArrowDown" ? 1 : -1;
					const current = commandChoices.indexOf(selectedCommand);
					setCommandIndex((current + direction + commandChoices.length) % commandChoices.length);
					return;
				}
				if (event.key === "Tab" || (event.key === "Enter" && (!command || (draft.trim() === "/chatgpt" && selectedCommand.name !== "/chatgpt")))) {
					event.preventDefault();
					chooseCommand(selectedCommand.name);
					return;
				}
			}
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			send();
		}
	};
	const attach = (paths?: string[], selection?: "files" | "folder") => {
		setError("");
		void onAttach?.(paths, selection).catch((cause: Error) => setError(cause.message));
	};
	return <section className="chat" aria-label="AI Assistant"
		onDragOver={event => {
			if (!onAttach || !event.dataTransfer.types.includes("Files")) return;
			event.preventDefault();
			setDragging(!inputActionsLocked);
		}}
		onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
		onDrop={event => {
			setDragging(false);
			if (!onAttach || !pathForFile) return;
			const files = [...event.dataTransfer.files];
			if (!files.length) return;
			event.preventDefault();
			event.stopPropagation();
			if (inputActionsLocked || attachmentsLoading) { setError("Wait for the current operation before attaching files."); return; }
			try { attach(files.map(pathForFile)); }
			catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		}}>
		{dragging && <div className="chat-file-drop"><strong>Drop files to attach</strong><small>STEP, documents, ZIP archives or folders</small></div>}
		<header className={`assistant-panel-header chat-panel-header${panelControls ? " assistant-compact-header" : ""}`}>
			{panelControls ?? <h2>Chat</h2>}
			{headerActions}
			<HistoryNavigator navigation={navigation} sessionKey={sessionKey} />
		</header>
		{onOpenHistoricalMesh && remainingMeshRuns.length > 0 && <details className="chat-run-records" open>
			<summary>Run history</summary>
			<ul>{remainingMeshRuns.map(runId => <li key={runId}>
				<code>{runId}</code>
				<button type="button" disabled={sendBlocked} onClick={() => onOpenHistoricalMesh(runId)}>View mesh for this run</button>
			</li>)}</ul>
		</details>}
		<div className="chat-log" ref={navigation.log} onScroll={navigation.onScroll}>
			{navigation.range.start > 0 && <button className="history-page" onClick={() => navigation.jump(Math.max(0,navigation.range.start-80))}>Load earlier messages</button>}

			{items.length === 0 && <div className="chat-hint"><Icon name="activity" size={28} /><h3>Start with your question</h3>
				<p>Describe a material, a design or a result you want to understand.</p>
				<button onClick={() => { setDraft("How hot does a 100 W chip get with a 4.2 W/mK TIM on a 40 °C cold plate?"); input.current?.focus(); }}>Try a thermal question<Icon name="chevron" size={14} /></button>
				<p className="small">Attach a STEP model and any test data to prepare a simulation.</p>
			</div>}
			{items.slice(navigation.range.start,navigation.range.end).map((item, offset) => {
				const index = navigation.range.start + offset;
				const attributes = { "data-chat-index":index };
				switch (item.kind) {
					case "user": return <div key={messageKey(item,index)} {...attributes} className="msg msg-user"><Markdown source={item.text} headingOffset={2} /><Attachments files={item.attachments ?? []} disabled={inputActionsLocked} onUseForAnalysis={onUseForAnalysis} /></div>;
					case "assistant": return <div key={messageKey(item,index)} {...attributes} className="msg msg-assistant"><Markdown source={item.text} headingOffset={2} /></div>;
					case "error": return <div key={messageKey(item,index)} {...attributes} className="msg msg-error" role="alert">{item.text}</div>;
					case "solverResult": return <div key={messageKey(item,index)} {...attributes}><SolverResultCard item={item}
						scope={project && taskId ? { project, taskId } : undefined} disabled={sendBlocked} onOpenRun={onOpenResult} onOpenMesh={onOpenHistoricalMesh}
						onOpenSetup={onOpenResultSetup} onReverify={onReverifyResult} onReport={onSend} /></div>;
					case "notice": {
						const id = item.reportId;
						return <div key={messageKey(item,index)} {...attributes} className="msg msg-notice" role="status">
							<Icon name="check" size={15} /><span>{item.text}</span>
							{id && <><button onClick={() => void window.thermal.openReport(id).catch(e => setError(String(e)))}>Open report</button>
								<button onClick={() => void window.thermal.saveReportPdf(id).catch(e => setError(String(e)))}>Export PDF</button></>}
						</div>;
					}
					case "tool": return <details key={messageKey(item,index)} {...attributes} className={"tool tool-" + (item.meshOutcome === "blocked" ? "failed" : item.meshOutcome === "repair_review" ? "pending" : item.state)}>
						<summary><span className="tool-dot" />{TOOL_LABELS[item.name] ?? item.name}{item.meshProgress || item.meshOutcome
							? <MeshToolState item={item} /> : <span className="tool-state">{item.state === "running" ? "In progress" : item.state === "failed" ? "Failed" : "Done"}</span>}</summary>
						{item.meshProgress && (item.meshProgress.note || item.state === "failed") && <pre>{[MESH_STAGE_LABELS[item.meshProgress.phase], item.meshProgress.note].filter(Boolean).join("\n")}</pre>}
						{item.summary && <pre>{item.summary}</pre>}
					</details>;
				}
			})}
			{navigation.range.end < items.length && <button className="history-page" onClick={() => navigation.jump(navigation.range.end)}>Load later messages</button>}
		</div>
		{(navigation.hasNew || navigation.range.end < items.length) && <button className="jump-latest" onClick={navigation.latest}>Jump to latest<Icon name="chevron" size={14} /></button>}
		<div className="chat-input">
			{selectedCommand && <div className="chat-command-list" id={commandMenuId} role="listbox" aria-label="Chat commands">
				{commandChoices.map((entry, index) => <button type="button" key={entry.name} id={optionId(entry.name)}
					role="option" aria-selected={entry === selectedCommand} tabIndex={-1}
					onMouseDown={event => event.preventDefault()} onPointerMove={() => setCommandIndex(index)}
					onClick={() => chooseCommand(entry.name)}>
					<code>{entry.name}</code><span>{entry.description}</span>
				</button>)}
			</div>}
			{error && <div className="msg-error input-error" role="alert">{error}</div>}
			{earlierDrafts.length > 0 && <details className="attachment-hint"><summary>Earlier message draft preserved ({earlierDrafts.length})</summary><pre>{earlierDrafts.at(-1)}</pre><button type="button" disabled={sendBlocked} onClick={() => { const restored = earlierDrafts.at(-1)!; setEarlierDrafts(previous => draft.trim() ? [...previous.slice(0, -1), draft] : previous.slice(0, -1)); setDraft(restored); }}>Restore earlier message draft</button></details>}
			{attachmentError && <div className="msg-error input-error attachment-error" role="alert">{attachmentError}</div>}
			{checkingStep ? <p className="composer-status" role="status">Inspecting STEP…{checkingStep.detail ? ` ${checkingStep.detail}` : ""}</p>
				: preparingMesh && <p className="composer-status" role="status">Preparing mesh…</p>}
			<Attachments files={attachments} onUseForAnalysis={onUseForAnalysis} disabled={inputActionsLocked} onRemove={onRemoveAttachment ? id => { void onRemoveAttachment(id).catch((cause: Error) => setError(cause.message)); } : undefined} />
			{attachmentBusy ? <p className="attachment-progress" role="status">Reading files locally…</p> : attachmentsLoading ? <p className="sr-only" role="status">Loading files for this task…</p> : attachments.length > 0 && <p className="attachment-hint">{command ? "Files will stay attached to your draft." : "The assistant can read reference data after you send. STEP files stay local for CAD tools."}</p>}
			<label className="sr-only" htmlFor="assistant-prompt">Message the assistant</label>
			<span className="sr-only" id="assistant-prompt-help">Shift + Enter for a new line. Type / for commands.</span>
			<textarea id="assistant-prompt" ref={input} value={draft} placeholder="Ask about this design…"
				title="Shift + Enter for a new line. Type / for commands." aria-describedby="assistant-prompt-help"
				aria-autocomplete="list" aria-controls={selectedCommand ? commandMenuId : undefined}
				aria-activedescendant={selectedCommand ? optionId(selectedCommand.name) : undefined}
				onFocus={() => setCommandIndex(0)} onBlur={() => setCommandIndex(null)}
				onChange={event => { setDraft(event.target.value); setCommandIndex(0); }} onKeyDown={composerKeyDown} />
			<div className="composer-actions">
				{onAttach && <button type="button" className="attach-files" aria-label="Attach files" title={`Attach STEP (up to ${CHAT_STEP_MAX_BYTES / (1024 * 1024)} MiB), PDF with selectable text, Excel, Word, CSV, Markdown, text, JSON, YAML or ZIP (up to 512 MiB)`} disabled={inputActionsLocked || attachmentsLoading} onClick={() => attach()}><Icon name="upload" size={17} /></button>}
				{onAttach && <button type="button" className="attach-files" aria-label="Attach folder" title="Attach a folder and preserve its files and subfolders (up to 1 GiB)" disabled={inputActionsLocked || attachmentsLoading} onClick={() => attach(undefined, "folder")}><Icon name="project" size={17} /></button>}
				<ModelStatus model={model} usage={contextUsage} />
				{busy || sending
					? <button aria-label={attachmentBusy ? "Cancel reading files" : undefined} onClick={() => { void onStop().catch((cause: Error) => setError(cause.message)); }}><Icon name="stop" size={15} />{attachmentBusy ? "Cancel" : "Stop"}</button>
					: <button className="primary" onClick={send} disabled={sendBlocked || (!draft.trim() && !attachments.length) || (!model && !connectionCommand && !localReport && !localMaterial)}>Send<Icon name="send" size={15} /></button>}
			</div>
		</div>
	</section>;
}
