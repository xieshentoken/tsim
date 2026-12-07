import { useEffect, useRef, useState } from "react";
import type { ViewPayload } from "../../shared/api.ts";
import { continuousSourceKey, createCheckpointContinuousLoader, type ContinuousSurfaceState } from "./checkpointContinuousLoader.ts";

export type ThermalSurfaceStyle = "continuous" | "mesh";

export function useThermalSurfaceDisplay(payload?: ViewPayload) {
	const checkpoint = payload?.reviewGridCheckpoint;
	const scope = payload?.workflowScope;
	const key = checkpoint && scope ? continuousSourceKey(scope, checkpoint.id) : payload?.request.runId;
	const [selection, setSelection] = useState<{ key?: string; style: ThermalSurfaceStyle }>();
	const [state, setState] = useState<ContinuousSurfaceState>({ phase: "idle" });
	const [loader] = useState(() => createCheckpointContinuousLoader((scope, id) => window.thermal.checkpointContinuousSurface(scope, id), setState));
	const currentKey = useRef(key); currentKey.current = key;
	useEffect(() => {
		if (checkpoint && scope) loader.activate(scope, checkpoint.id);
		else { loader.clear(); setState({ phase: "idle" }); }
		return () => loader.clear();
	}, [loader, key]);
	const current: ContinuousSurfaceState = state.key === key ? state : { phase: "idle" };
	const desired = selection && selection.key === key ? selection.style : checkpoint ? "mesh" : "continuous";
	const continuous = desired === "continuous" && (!checkpoint || current.phase === "ready");
	return {
		desired, displayed: continuous ? "continuous" as const : "mesh" as const,
		bundle: checkpoint && continuous ? current.bundle : undefined,
		phase: current.phase, error: current.error,
		select(style: ThermalSurfaceStyle) {
			if (currentKey.current !== key) return;
			setSelection({ key, style });
			if (style === "continuous" && checkpoint && scope) void loader.load(scope, checkpoint.id);
		},
	};
}
