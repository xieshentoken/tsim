import { Select, SelectOption } from "../ui/Select.tsx";
import type { AppStatus, EffortLevel } from "../../shared/api.ts";
import { EFFORT_LABELS } from "../../shared/model-settings.ts";
import { isCatalogProvider } from "../../shared/provider-model-catalog.ts";

export function ModelConfiguration({status, busy, onSelect}: {
	status: AppStatus; busy: boolean; onSelect: (provider: string, id: string, effort?: EffortLevel) => void;
}) {
	const model = status.model;
	return <>
		{status.models.length > 0 && <label className="field">Selected model<Select aria-label="Selected model" disabled={busy} value={model ? `${model.provider}/${model.id}` : ""}
			onValueChange={value => { const [provider, ...id] = value.split("/"); onSelect(provider, id.join("/")); }}>
			<SelectOption value="" disabled>Choose a model</SelectOption>
			{status.models.map(m => {
				const retained = isCatalogProvider(m.provider) && status.providerModelCatalogs?.[m.provider]?.retainedModelId === m.id;
				return <SelectOption key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>{m.provider} / {m.name}{m.effort === undefined ? "" : ` · ${EFFORT_LABELS[m.effort]}`}{retained ? " · Not in provider list" : ""}</SelectOption>;
			})}
		</Select></label>}
		{model && <div className="model-effort-settings">
			<label className="field">Thinking effort<Select aria-label="Thinking effort" aria-describedby="model-effort-help" disabled={busy || model.supportedEfforts.length < 2} value={model.effort ?? "off"}
				onValueChange={value => onSelect(model.provider, model.id, value as EffortLevel)}>
				{model.supportedEfforts.map(level => <SelectOption key={level} value={level}>{EFFORT_LABELS[level]}</SelectOption>)}
			</Select></label>
			<p className="muted small" id="model-effort-help">{busy ? "Finish the current response before changing model settings." : !model.reasoning ? "Reasoning effort is not available for this model." : model.supportedEfforts.length < 2 ? "This model has a fixed thinking level." : "Available levels follow this model's capabilities. Saved separately for each provider and model."}</p>
		</div>}
	</>;
}
