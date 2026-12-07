import type { MetricValue, RunStatus, VerificationCheck } from "../../../engine/types.ts";

export interface RunContext {
	title: string;
	runId: string;
	cells?: number;
}

interface RunResults {
	context: RunContext;
	run?: RunStatus;
	checks: VerificationCheck[];
	metrics: MetricValue[];
}

interface ResultState {
	activeId?: string;
	records: Record<string, RunResults>;
}

type ResultAction =
	| { type: "reset" }
	| { type: "remove"; runIds: string[] }
	| { type: "select"; runId?: string }
	| { type: "update"; runId: string; patch: Partial<RunResults>; activateIfEmpty?: boolean };

export const emptyResults: ResultState = { records: {} };

/** A view selects its own result record. Late/background tools can only update that run's record. */
export function runResultsReducer(state: ResultState, action: ResultAction): ResultState {
	if (action.type === "reset") return emptyResults;
	if (action.type === "remove") return { activeId: state.activeId && !action.runIds.includes(state.activeId) ? state.activeId : undefined, records: Object.fromEntries(Object.entries(state.records).filter(([id]) => !action.runIds.includes(id))) };
	if (action.type === "select") return { ...state, activeId: action.runId };
	const record = state.records[action.runId] ?? {
		context: { runId: action.runId, title: action.runId.split("@")[0] }, checks: [], metrics: [],
	};
	return {
		activeId: state.activeId ?? (action.activateIfEmpty ? action.runId : undefined),
		records: { ...state.records, [action.runId]: { ...record, ...action.patch } },
	};
}
