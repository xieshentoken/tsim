import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { GeometryWorkerError, type GeometryProgress } from "../engine/cad/worker-process.ts";
import { isMeshStage, meshProgressFrom, meshStageLabel, type MeshProgressUpdate } from "../app/shared/mesh-progress.ts";

/** Adapt native stages to a single Pi tool row and keep the clock across subprocesses. */
export function meshToolProgress(onUpdate?: AgentToolUpdateCallback, signal?: AbortSignal): (progress: GeometryProgress) => void {
	const start = performance.now();
	let previous: MeshProgressUpdate | undefined;
	return ({ phase, details }) => {
		if (!onUpdate || !isMeshStage(phase) || (signal?.aborted && phase !== "mesh-cancelled")) return;
		const progress = meshProgressFrom({ meshProgress: { phase, elapsedMs: Math.round(performance.now() - start),
			details, attempt: details.attempt, attempts: details.attempts, note: details.note } });
		if (!progress) return;
		if (previous && previous.phase === phase && previous.attempt === progress.attempt && previous.note === progress.note &&
			meshStageLabel(previous) === meshStageLabel(progress)) return;
		previous = progress;
		onUpdate({ content: [], details: { meshProgress: progress } });
	};
}

export function reportMeshToolStop(onProgress: (progress: GeometryProgress) => void, error: unknown, signal?: AbortSignal): void {
	if (signal?.aborted) onProgress({ phase: "mesh-cancelled", elapsedMs: 0, details: {} });
	else if (error instanceof GeometryWorkerError && error.code === "timeout") onProgress({ phase: "mesh-timeout", elapsedMs: 0, details: {} });
}
