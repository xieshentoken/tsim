import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { TaskAction, TaskInfo, TaskList as TaskCollection } from "../../shared/tasks.ts";
import { Icon } from "../ui/Icon.tsx";
import { TaskList } from "../chat/TaskList.tsx";
import { TaskEditor } from "../chat/TaskEditor.tsx";
import { DeleteTaskDialog } from "../chat/DeleteTaskDialog.tsx";
import { ProjectManagementDialog } from "./ProjectManagementDialog.tsx";
import type { ProjectDeletePreview } from "../../shared/project-management.ts";

/** Project and conversation navigation, independent of the active workbench panel. */
export function ProjectTaskSwitcher({ tasks, project, projects, projectNames, disabled, onAction, onProjectChange, onCreateProject, onRenameProject, reviewProjectDeletion, onDeleteProject }: {
	tasks?: TaskCollection;
	project?: string;
	projects: string[];
	projectNames?: Record<string, string>;
	disabled: boolean;
	onAction: (action: TaskAction) => Promise<void>;
	onProjectChange: (project: string) => Promise<void>;
	onCreateProject: () => void;
	onRenameProject: (project: string, name: string) => Promise<void>;
	reviewProjectDeletion: (project: string) => Promise<ProjectDeletePreview>;
	onDeleteProject: (project: string, token: string) => Promise<void>;
}) {
	const [open, setOpen] = useState(false);
	const [search, setSearch] = useState("");
	const [archived, setArchived] = useState(false);
	const [showDeleted, setShowDeleted] = useState(false);
	const [error, setError] = useState("");
	const [pending, setPending] = useState(false);
	const [editor, setEditor] = useState<{ task?: TaskInfo }>();
	const [deleting, setDeleting] = useState<TaskInfo>();
	const [projectEditor, setProjectEditor] = useState<{ project: string; name: string; action: "rename" | "delete" }>();
	const trigger = useRef<HTMLButtonElement>(null);
	const popover = useRef<HTMLDivElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const id = useId();
	const current = tasks?.tasks.find(task => task.id === tasks.activeId);
	const close = () => popover.current?.hidePopover();
	const edit = (task?: TaskInfo) => { close(); setEditor({ task }); };
	const run = async (action: () => Promise<void>, dismiss = false) => {
		setError(""); setPending(true);
		try { await action(); if (dismiss) close(); }
		catch (cause) {
			setError((cause instanceof Error ? cause.message : String(cause))
				.replace(/^Error invoking remote method ['"]?thermal:(?:openProject|taskAction)['"]?:\s*(?:Error:\s*)?/, ""));
		}
		finally { setPending(false); }
	};
	const act = (action: TaskAction, dismiss = false) => run(() => onAction(action), dismiss);
	useLayoutEffect(() => {
		if (!open) return;
		const position = () => {
			const rect = trigger.current?.getBoundingClientRect();
			const panel = popover.current;
			if (!rect || !panel) return;
			const width = Math.min(340, window.innerWidth - 24);
			panel.style.width = `${width}px`;
			panel.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
			panel.style.top = `${rect.bottom + 8}px`;
			panel.style.maxHeight = `${Math.max(100, window.innerHeight - rect.bottom - 20)}px`;
		};
		position(); searchInput.current?.focus();
		const observer = new ResizeObserver(position);
		if (trigger.current) observer.observe(trigger.current);
		window.addEventListener("resize", position);
		return () => { observer.disconnect(); window.removeEventListener("resize", position); };
	}, [open]);
	useEffect(() => { if (disabled && !pending) close(); }, [disabled, pending]);
	useEffect(() => { setSearch(""); setArchived(false); setShowDeleted(false); setError(""); }, [project, tasks?.activeId]);
	const names = [...new Set(project ? [project, ...projects] : projects)];
	const label = (id: string) => projectNames?.[id] ?? id;
	const currentProject = project && label(project);
	const manage = (id: string, action: "rename" | "delete") => { close(); setProjectEditor({ project: id, name: label(id), action }); };
	const visible = tasks?.tasks.filter(task => (task.deleted ? showDeleted : archived || !task.archived) && task.title.toLowerCase().includes(search.trim().toLowerCase())) ?? [];
	return <>
		<button ref={trigger} className="task-current" aria-label="Choose project or conversation" aria-haspopup="dialog" aria-controls={id} aria-expanded={open}
			aria-description={current ? `${currentProject}, ${current.title}` : currentProject}
			title={current ? `${currentProject} / ${current.title}` : currentProject}
			onClick={() => popover.current?.togglePopover()} disabled={disabled || pending || !project}>
			<Icon name="project" size={15} /><span className="current-project">{currentProject ?? "Projects"}</span>
			<span className="navigation-separator" aria-hidden="true">/</span>
			<span className="current-task">{current?.title ?? "Loading…"}</span><Icon name="chevron" size={12} />
		</button>
		<div ref={popover} id={id} popover="auto" role="dialog" aria-label="Projects and conversations" className="task-popover" onToggle={event => {
			const shown = event.newState === "open"; setOpen(shown);
			if (!shown && (document.activeElement === document.body || popover.current?.contains(document.activeElement))) trigger.current?.focus();
		}}>
			<div className="task-list-heading"><strong>Projects</strong>
				<button onClick={() => { close(); onCreateProject(); }} disabled={disabled || pending}><Icon name="plus" size={14} />New project</button>
			</div>
			<ul className="navigation-projects" aria-label="Projects">
				{names.map(name => <li key={name} data-current={name === project || undefined}>
					<button className="navigation-project-open" aria-current={name === project ? "true" : undefined} title={label(name)} disabled={disabled || pending}
						onClick={() => { if (name !== project) void run(() => onProjectChange(name), true); }}>
						<span>{label(name)}</span>{name === project && <Icon name="check" size={13} />}
					</button>
					<button className="navigation-project-action" aria-label={`Rename project ${label(name)}`} title="Rename project"
						disabled={disabled || pending} onClick={() => manage(name, "rename")}><Icon name="edit" size={14} /></button>
					<button className="navigation-project-action" aria-label={`Delete project ${label(name)}`} title="Delete project"
						disabled={disabled || pending} onClick={() => manage(name, "delete")}><Icon name="trash" size={14} /></button>
				</li>)}
			</ul>
			<div className="task-list-heading conversation-list-heading"><strong>Conversations</strong>
				<div>
					<button onClick={() => void act({kind:"create"}, true)} disabled={disabled || pending || !tasks}><Icon name="plus" size={14} />New conversation</button>
					<button className="task-details-button" aria-label="New conversation with details" title="New conversation with title or linked result"
						onClick={() => edit()} disabled={disabled || pending || !tasks}><Icon name="edit" size={14} /></button>
				</div>
			</div>
			<div className="task-search"><Icon name="search" size={15} /><input ref={searchInput} aria-label="Find a task" placeholder="Find a conversation…" value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
				if (e.key === "ArrowDown") { e.preventDefault(); popover.current?.querySelector<HTMLButtonElement>(".task-open:not(:disabled)")?.focus(); }
			}} /><button aria-label="Close project and conversation menu" onClick={close}><Icon name="close" size={14} /></button></div>
			<TaskList key={String(open)} tasks={visible} activeId={tasks?.activeId} project={project} disabled={disabled || pending}
				onSwitch={task => task.id === tasks?.activeId ? close() : void act({kind:"switch",id:task.id},true)}
				onRename={edit} onArchive={task => void act({kind:"archive",id:task.id,archived:!task.archived})}
				onDelete={task => { close(); setDeleting(task); }}
				onRestore={task => void act({ kind:"restoreDeleted", id:task.id })} />
			{!visible.length && <p className="task-empty">{search.trim() ? "No matching tasks." : "No tasks yet."}</p>}
			<div className="task-list-footer">
				<label><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} />Show archived tasks</label>
				{tasks?.tasks.some(task => task.deleted) && <label><input type="checkbox" checked={showDeleted} onChange={e => setShowDeleted(e.target.checked)} />Show deleted tasks</label>}
			</div>
			{error && <p className="msg-error" role="alert">{error}</p>}
		</div>
		{editor && <TaskEditor task={editor.task} disabled={disabled} onAction={onAction} onClose={() => { setEditor(undefined); trigger.current?.focus(); }} />}
		{deleting && <DeleteTaskDialog task={deleting} disabled={disabled} onDelete={() => onAction({ kind:"delete", id:deleting.id })}
			onClose={() => { setDeleting(undefined); trigger.current?.focus(); }} />}
		{projectEditor && <ProjectManagementDialog {...projectEditor} disabled={disabled} review={reviewProjectDeletion} rename={onRenameProject}
			remove={onDeleteProject} onClose={() => { setProjectEditor(undefined); trigger.current?.focus(); }} />}
	</>;
}
