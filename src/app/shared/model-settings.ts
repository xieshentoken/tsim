/** Provider-neutral effort values supported by the bundled model runtime. */
export type EffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelInfo {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	supportedEfforts: EffortLevel[];
	/** Saved preference in the catalog; effective level on the current model. */
	effort?: EffortLevel;
	contextWindow: number;
}

/** Current model context, not cumulative billing or the full visible chat history. */
export interface ContextUsage {
	/** Runtime estimate; null after compaction until fresh usage is available. */
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export const EFFORT_LABELS: Record<EffortLevel, string> = {
	off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max",
};
