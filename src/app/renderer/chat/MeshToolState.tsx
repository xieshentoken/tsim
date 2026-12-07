import { useEffect, useState } from "react";
import type { ChatItem } from "../../shared/api.ts";
import { MESH_STAGE_LABELS, meshStageLabel, type MeshOutcome } from "../../shared/mesh-progress.ts";

const OUTCOME_LABELS: Record<MeshOutcome, string> = {
	passed: "Mesh checks passed",
	"quality-failed": "Quality checks failed",
	"mesh-failed": "Mesh failed",
	inspected: "Inspection complete",
	blocked: "Blocked",
	candidate: "Candidate ready",
	repair_review: "Waiting for review",
};

export function MeshToolState({ item }: { item: Extract<ChatItem, { kind: "tool" }> }) {
	const progress = item.meshProgress;
	const running = item.state === "running" && progress && progress.phase !== "mesh-cancelled" && progress.phase !== "mesh-timeout";
	const [now, setNow] = useState(() => performance.now());
	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => setNow(performance.now()), 1000);
		return () => window.clearInterval(timer);
	}, [Boolean(running)]);
	if (running) {
		const seconds = Math.floor((progress.elapsedMs + Math.max(0, now - progress.receivedAt)) / 1000);
		const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
		return <span className="tool-state tool-state-live">
			<span role="status">{meshStageLabel(progress)}{progress.attempts && progress.attempts > 1 ? ` · attempt ${progress.attempt}/${progress.attempts}` : ""}</span>
			<span aria-hidden="true"> · {elapsed}</span>
		</span>;
	}
	const stop = progress?.phase === "mesh-cancelled" || progress?.phase === "mesh-timeout" ? MESH_STAGE_LABELS[progress.phase] : undefined;
	const fallback = item.state === "running" ? "In progress" : item.state === "failed" ? "Failed" : "Done";
	return <span className="tool-state">{stop ?? (item.meshOutcome ? OUTCOME_LABELS[item.meshOutcome] : fallback)}</span>;
}
