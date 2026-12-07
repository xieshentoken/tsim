import { useEffect, useRef } from "react";
import type { ThermalApi } from "../../shared/api.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { observeReviewGridCheckpoints, type CheckpointObservation } from "./reviewGridCheckpointSelection.ts";

/** Observe persisted returns without invoking the solver or changing workflow acceptance. */
export function useReviewGridCheckpoints(api: ThermalApi, scope: WorkflowScope | undefined,
	callbacks: CheckpointObservation) {
	const current = useRef(callbacks);
	current.current = callbacks;
	useEffect(() => {
		if (!scope) return;
		return observeReviewGridCheckpoints(api, scope, () => current.current);
	}, [api, scope?.project, scope?.taskId]);
}
