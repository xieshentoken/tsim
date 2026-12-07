import { Select, SelectOption } from "../ui/Select.tsx";
import { useState } from "react";
import { Icon } from "../ui/Icon.tsx";
import { Modal } from "../ui/Modal.tsx";
import { COOLING_SCENARIOS, coolingRequest, type CoolingScenarioId, type RadiationChoice } from "./scenarios.ts";
import "./cooling-scenarios.css";

export function CoolingSetup({ onClose, onDraft, onLocalStationaryAir }: { onLocalStationaryAir?: () => void; onClose: () => void; onDraft: (text: string) => void }) {
	const [selected, setSelected] = useState<CoolingScenarioId>("liquid");
	const [radiation, setRadiation] = useState<RadiationChoice>("discuss");
	const scenario = COOLING_SCENARIOS.find((item) => item.id === selected)!;
	return <Modal label="Cooling setup" className="cooling-setup" onClose={onClose}>
		<div className="row dialog-heading"><div className="spacer"><h2>Cooling setup</h2><p className="muted">Choose the heat-transfer problem you want to study.</p></div>
			<button className="icon-button" aria-label="Close cooling setup" onClick={onClose}><Icon name="close" /></button></div>
		{onLocalStationaryAir && <section className="cooling-details" aria-label="Stationary air local setup">
			<h3>Stationary air — conduction only</h3><p>Use an explicit air body in your STEP, assign its thermal properties, and confirm the heating face and outer temperature boundary locally. This solves temperature only; no AI account is required.</p>
			<button className="primary" onClick={onLocalStationaryAir}>Open local stationary-air setup</button>
		</section>}
		<fieldset className="cooling-choices"><legend className="sr-only">Heat-transfer model</legend>
			{COOLING_SCENARIOS.map((item) => <label key={item.id} className={"cooling-option" + (selected === item.id ? " selected" : "")}>
				<input type="radio" name="cooling-method" value={item.id} checked={selected === item.id} onChange={() => setSelected(item.id)} />
				<span><strong>{item.label}</strong><span className="muted">{item.summary}</span></span>
			</label>)}
		</fieldset>
		<div className="cooling-details" role="region" aria-label="Setup requirements" aria-live="polite">
			<h3>What you’ll need</h3><p>{scenario.needs}</p>
			<p className="muted">{scenario.physics}</p>
		</div>
		{(selected === "natural" || selected === "forcedAir") && <label className="field cooling-radiation">Thermal radiation
			<Select aria-label="Thermal radiation" value={radiation} onValueChange={value => setRadiation(value as RadiationChoice)}>
				<SelectOption value="discuss">Discuss with the assistant</SelectOption><SelectOption value="include">Include radiation</SelectOption><SelectOption value="exclude">Exclude radiation</SelectOption>
			</Select>
		</label>}
		<div className="cooling-footer"><p className="muted small">Adds a setup request to your message draft. Review it before sending; your current case stays open.</p>
			<button className="primary" onClick={() => onDraft(coolingRequest(selected, radiation))}>Add to message</button></div>
	</Modal>;
}
