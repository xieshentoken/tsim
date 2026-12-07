import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { TaskInfo } from "../../shared/tasks.ts";
import { Icon } from "../ui/Icon.tsx";

function age(timestamp: string) {
	const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 60000));
	return minutes < 1 ? "Now" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
type RowTarget = { task: TaskInfo; anchor: HTMLElement };
type Props = {
	tasks: TaskInfo[]; activeId?: string; project?: string; disabled: boolean;
	onSwitch: (task: TaskInfo) => void; onRename: (task: TaskInfo) => void; onArchive: (task: TaskInfo) => void;
	onDelete: (task: TaskInfo) => void; onRestore: (task: TaskInfo) => void;
};

/** Sidebar-style rows; detail and action surfaces sit outside the scrolling list. */
export function TaskList({ tasks, activeId, project, disabled, onSwitch, onRename, onArchive, onDelete, onRestore }: Props) {
	const [detail, setDetail] = useState<RowTarget>();
	const [menu, setMenu] = useState<RowTarget & { x: number; y: number }>();
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const menuRef = useRef<HTMLDivElement>(null);
	const hintId = useId();
	const hideDetail = () => { clearTimeout(timer.current); setDetail(undefined); };
	const showDetail = (target: RowTarget) => {
		hideDetail();
		if (!menu) timer.current = setTimeout(() => setDetail(target), 600);
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	useEffect(() => { hideDetail(); setMenu(undefined); }, [tasks]);
	useEffect(() => {
		if (!menu) return;
		menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
		const dismiss = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(undefined); };
		document.addEventListener("pointerdown", dismiss, true);
		return () => document.removeEventListener("pointerdown", dismiss, true);
	}, [menu]);
	const closeMenu = () => { menu?.anchor.querySelector<HTMLButtonElement>(".task-open")?.focus(); setMenu(undefined); };
	const openMenu = (target: RowTarget, x: number, y: number) => {
		hideDetail(); setMenu({ ...target, x: Math.max(8, Math.min(x, window.innerWidth - 188)), y: Math.max(8, Math.min(y, window.innerHeight - 112)) });
	};
	const rowKeys = (event: KeyboardEvent<HTMLButtonElement>, task: TaskInfo) => {
		const row = event.currentTarget.closest<HTMLLIElement>("li")!;
		if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
			event.preventDefault(); const rect = row.getBoundingClientRect(); openMenu({ task, anchor: row }, rect.right - 180, rect.bottom);
		} else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
			event.preventDefault(); hideDetail();
			const buttons = [...row.parentElement!.querySelectorAll<HTMLButtonElement>(".task-open:not(:disabled)")];
			const index = buttons.indexOf(event.currentTarget);
			buttons[event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
		}
	};
	const rect = detail?.anchor.getBoundingClientRect();
	const hintWidth = Math.min(320, window.innerWidth - 24);
	const hintPosition = rect ? {
		left: rect.right + hintWidth + 12 < window.innerWidth ? rect.right + 6 : Math.max(12, rect.left - hintWidth - 6),
		top: Math.max(12, Math.min(rect.top, window.innerHeight - 120)), width: hintWidth,
	} : undefined;
	return <>
		<ul className="task-list" aria-label="Task sessions" onScroll={() => { hideDetail(); setMenu(undefined); }}>
			{tasks.map(task => <li key={task.id} className="task-row" data-current={task.id === activeId || undefined} data-menu={menu?.task.id === task.id || undefined}
				onPointerEnter={e => showDetail({ task, anchor: e.currentTarget })} onPointerLeave={hideDetail} onPointerDown={hideDetail}
				onContextMenu={e => { e.preventDefault(); openMenu({ task, anchor: e.currentTarget }, e.clientX, e.clientY); }}>
				<button className="task-open" disabled={disabled || task.archived || task.deleted} aria-current={task.id === activeId ? "true" : undefined}
					aria-describedby={detail?.task.id === task.id ? hintId : undefined} onClick={() => { hideDetail(); onSwitch(task); }} onKeyDown={e => rowKeys(e, task)}
					onFocus={e => { if (e.currentTarget.matches(":focus-visible")) showDetail({ task, anchor: e.currentTarget.closest("li")! }); }} onBlur={hideDetail}>
					<span className="task-title">{task.title}</span>
				</button>
				<span className="task-age" aria-hidden="true">{task.deleted ? "Deleted" : task.archived ? <Icon name="archive" size={13} /> : age(task.updatedAt)}</span>
				<div className="task-row-actions">
					{task.deleted ? <button aria-label="Restore deleted task" title="Restore deleted task" disabled={disabled} onClick={() => onRestore(task)}><Icon name="reset" size={14} /></button> : <>
					<button aria-label="Rename" title="Rename task" disabled={disabled} onClick={() => onRename(task)}><Icon name="edit" size={14} /></button>
					<button aria-label={task.archived ? "Restore" : "Archive"} title={task.id === activeId && !task.archived ? "Switch tasks before archiving" : task.archived ? "Restore task" : "Archive task"}
						disabled={disabled || (!task.archived && task.id === activeId)} onClick={() => onArchive(task)}><Icon name={task.archived ? "reset" : "archive"} size={14} /></button>
					<button className="task-delete" aria-label="Delete task" title="Delete task" disabled={disabled} onClick={() => onDelete(task)}><Icon name="trash" size={14} /></button>
					</>}
				</div>
			</li>)}
		</ul>
		{detail && <div id={hintId} className="task-detail" role="tooltip" style={hintPosition}>
			<div><span>{detail.task.title}</span><time dateTime={detail.task.updatedAt}>{age(detail.task.updatedAt)}</time></div>
			<p><Icon name="project" size={14} /><span>{project ?? "Current project"}</span>{detail.task.runId && <span className="task-linked">Linked result</span>}</p>
			<small>{new Date(detail.task.updatedAt).toLocaleString()}</small>
		</div>}
		{menu && <div ref={menuRef} className="task-context-menu" role="menu" aria-label="Task actions" style={{ left: menu.x, top: menu.y }} onKeyDown={e => {
			if (e.key === "Escape" || e.key === "Tab") { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); } closeMenu(); }
			if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
				e.preventDefault(); const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
				const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
				buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
			}
		}}>
			{menu.task.deleted ? <button role="menuitem" disabled={disabled} onClick={() => { closeMenu(); onRestore(menu.task); }}><Icon name="reset" size={14} />Restore deleted task</button> : <>
			<button role="menuitem" disabled={disabled} onClick={() => { closeMenu(); onRename(menu.task); }}><Icon name="edit" size={14} />Rename</button>
			<button role="menuitem" disabled={disabled || (!menu.task.archived && menu.task.id === activeId)} onClick={() => { closeMenu(); onArchive(menu.task); }}><Icon name={menu.task.archived ? "reset" : "archive"} size={14} />{menu.task.archived ? "Restore" : "Archive"}</button>
			<button role="menuitem" className="task-delete" disabled={disabled} onClick={() => { closeMenu(); onDelete(menu.task); }}><Icon name="trash" size={14} />Delete task</button>
			</>}
		</div>}
	</>;
}
