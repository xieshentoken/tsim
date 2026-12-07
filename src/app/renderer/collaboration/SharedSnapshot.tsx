import type { DraftInput } from "../../../collaboration/contracts.ts";
import type { ThermalConstants } from "../../../collaboration/validation/contracts.ts";

export const kindLabel = {
	material: "Material parameters",
	setup: "Simulation settings",
	note: "Explanation only",
	cad: "CAD revision",
} as const;

type SharedSetting = DraftInput["shared"]["settings"][number];

export function settingId(setting: SharedSetting): string {
	switch (setting.kind) {
		case "heatSourcePower": return setting.heatSourceId;
		case "boundaryTemperature": return setting.boundaryId;
		case "materialSlot": return setting.slotId;
	}
}

export function settingLabel(setting: SharedSetting): string {
	switch (setting.kind) {
		case "heatSourcePower": return `Heat source ${setting.heatSourceId} · power`;
		case "boundaryTemperature": return `${setting.condition === "inlet" ? "Inlet" : "Fixed temperature"} ${setting.boundaryId} · temperature`;
		case "materialSlot": return `Material slot ${setting.slotId}`;
	}
}

export function settingValue(setting: SharedSetting): string {
	switch (setting.kind) {
		case "heatSourcePower": return `${setting.powerW} W`;
		case "boundaryTemperature": return `${setting.temperatureC} °C`;
		case "materialSlot": return setting.materialId;
	}
}

export function Constants({ values }: { values: ThermalConstants }) {
	return <dl className="handoff-values">
		<div><dt>Conductivity</dt><dd>{values.conductivityWPerMK} W/(m·K)</dd></div>
		<div><dt>Density</dt><dd>{values.densityKgPerM3} kg/m³</dd></div>
		<div><dt>Specific heat</dt><dd>{values.specificHeatJPerKgK} J/(kg·K)</dd></div>
	</dl>;
}

export function SharedSnapshot({ draft }: { draft: DraftInput }) {
	const { settings, materials, references, geometrySummary } = draft.shared;
	return <div className="handoff-snapshot">
		<p className="muted small">{kindLabel[draft.kind]}</p>
		<pre className="handoff-text">{draft.instructions}</pre>
		{settings.length > 0 && <section>
			<h4>Shared settings</h4>
			<dl className="handoff-values">{settings.map(setting => <div key={`${setting.kind}:${settingId(setting)}`}>
				<dt>{settingLabel(setting)}</dt><dd>{settingValue(setting)}</dd>
			</div>)}</dl>
		</section>}
		{materials.length > 0 && <section>
			<h4>Shared materials</h4>
			<ul className="handoff-items">{materials.map(material => <li key={material.slotId}>
				<strong>{material.name}</strong> <code>{material.slotId}</code>
				<Constants values={material} />
			</li>)}</ul>
		</section>}
		{geometrySummary && <section>
			<h4>Geometry summary</h4>
			<pre className="handoff-text">{geometrySummary}</pre>
		</section>}
		{references.length > 0 && <section>
			<h4>Shared document excerpts</h4>
			<ul className="handoff-items">{references.map(reference => <li key={reference.referenceId}>
				<strong>{reference.title}</strong>
				{reference.excerpts.map((excerpt, index) => <div key={index}>
					{(excerpt.page || excerpt.location) && <p className="muted small">{[excerpt.page ? `Page ${excerpt.page}` : "", excerpt.location].filter(Boolean).join(" · ")}</p>}
					<pre className="handoff-text">{excerpt.text}</pre>
				</div>)}
			</li>)}</ul>
		</section>}
		{!settings.length && !materials.length && !references.length && !geometrySummary && <p className="muted small">Only your request text is included.</p>}
	</div>;
}
