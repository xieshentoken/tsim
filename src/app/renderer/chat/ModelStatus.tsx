import type { ContextUsage, ModelInfo } from "../../shared/api.ts";
import { EFFORT_LABELS } from "../../shared/model-settings.ts";

const tokens = (n: number) => new Intl.NumberFormat("en", {notation:"compact", maximumFractionDigits:1}).format(n);

/** Compact composer readout. The full values stay available on hover and to assistive technology. */
export function ModelStatus({model, usage}: {model?: ModelInfo; usage?: ContextUsage}) {
	if (!model) return <div className="composer-model-status muted">No model selected</div>;
	const effort = model.reasoning ? EFFORT_LABELS[model.effort ?? "off"] : "No reasoning";
	const window = usage?.contextWindow ?? model.contextWindow;
	const known = !!usage && usage.tokens !== null && usage.percent !== null && Number.isFinite(usage.tokens) && Number.isFinite(usage.percent);
	const context = known ? `Context ~${usage.percent!.toFixed(1)}% · ${tokens(usage.tokens!)} / ${tokens(window)}` : `Context —${window > 0 ? ` / ${tokens(window)}` : ""}`;
	const detail = known ? `Estimated current model context: ${Math.round(usage.tokens!).toLocaleString("en")} of ${window.toLocaleString("en")} tokens (${usage.percent!.toFixed(1)}%). Updates after messages and tool results; excludes unsent drafts. This is not cumulative session usage.` : "Context usage is not available yet. After compaction, it updates with the next model response.";
	return <div className="composer-model-status" role="group" aria-label="Model and context usage">
		<div className="composer-model-line" title={`${model.provider} / ${model.name} · Thinking ${effort}`}><span className="composer-model-name">{model.name}</span><span className="composer-effort">{effort}</span></div>
		<span className="composer-context" title={detail} aria-label={detail}>{context}</span>
	</div>;
}
