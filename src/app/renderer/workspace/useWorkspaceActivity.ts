import { useEffect, useState } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { WorkspaceActivitySnapshot } from "../../shared/workspace-activity.ts";

/** Immediate native notifications, with a lightweight read for detached work and reloads. */
export function useWorkspaceActivity(api: ThermalApi, project?: string, taskId?: string) {
	const [snapshot, setSnapshot] = useState<WorkspaceActivitySnapshot>();
	useEffect(() => {
		if (!project) return;
		let active = true;
		let updates = 0;
		let reading = false;
		const apply = (next: WorkspaceActivitySnapshot) => {
			if (!active || next.project !== project || next.taskId !== taskId) return;
			setSnapshot(previous => previous?.project === project && previous?.taskId === taskId &&
				previous?.activity?.kind === next.activity?.kind && previous?.activity?.detail === next.activity?.detail ? previous : next);
		};
		const refresh = async () => {
			if (reading) return;
			const before = updates;
			reading = true;
			try {
				const next = await api.workspaceActivity();
				if (before === updates) apply(next);
			} catch { /* Leave the most recent native activity visible until the next read. */ }
			finally { reading = false; }
		};
		const unsubscribe = api.onAgentEvent(event => {
			if (event.kind !== "workspaceActivity" || event.snapshot.project !== project || event.snapshot.taskId !== taskId) return;
			updates++;
			apply(event.snapshot);
		});
		void refresh();
		const timer = window.setInterval(() => void refresh(), 750);
		return () => { active = false; window.clearInterval(timer); unsubscribe(); };
	}, [api, project, taskId]);
	return snapshot?.project === project && snapshot?.taskId === taskId ? snapshot?.activity : undefined;
}
