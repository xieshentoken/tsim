import { emptyEngineerSettings } from "../../shared/engineer-setup.ts";
import { useEffect, useState } from "react";
import type { MaterialLibraryContents } from "../../shared/api.ts";
import type { EngineerAssignment, EngineerSettings, EngineerSetupInput, EngineerSetupView, EngineerSide } from "../../shared/engineer-setup.ts";
import type { SolidMaterial } from "../../../spec/schema.ts";
import { componentMaterialQuery } from "../../shared/registry-materials.ts";
import type { WorkflowScope } from "../../shared/simulation-workflow.ts";
import { RegistryMaterialPicker } from "./RegistryMaterialPicker.tsx";
import "./engineer-setup.css";

const sides: EngineerSide[] = ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"];
const air: SolidMaterial = { kind: "solid", name: "Stationary dry air (conduction only, typical 25 °C)", conductivity: { kind: "isotropic", wPerMK: 0.0257 }, densityKgPerM3: 1.184, specificHeatJPerKgK: 1005, source: { kind: "library", libraryId: "stationaryDryAir25C" } };
const initialSettings = (view: EngineerSetupView): EngineerSettings => view.settings ?? emptyEngineerSettings(view.inspection?.lengthUnit);
const format = (n: number) => Number.isFinite(n) ? n : "";

export function EngineerSetupEditor({ view, disabled, onSave, onInspect, onChatInput, registryScope, confirmationErrors = [] }: {
	confirmationErrors?: string[];
	onChatInput: (text: string) => void;
	registryScope?: WorkflowScope & { revision: number };
	view: EngineerSetupView; disabled: boolean; onSave: (input: EngineerSetupInput, confirm: boolean) => void; onInspect: () => void;
}) {
	const [assignments, setAssignments] = useState(view.assignments);
	const [settings, setSettings] = useState(() => initialSettings(view));
	const [selected, setSelected] = useState<string[]>([]);
	const [library, setLibrary] = useState<MaterialLibraryContents>();
	const [libraryError, setLibraryError] = useState("");
	const [materialKey, setMaterialKey] = useState("builtin:copper");
	const [custom, setCustom] = useState({ name: "", k: "", rho: "", cp: "", source: "" });
	const [materialError, setMaterialError] = useState("");
	useEffect(() => { window.thermal.materials().then(setLibrary, error => setLibraryError(String(error))); }, []);
	const savedInput = JSON.stringify([view.assignments, view.settings]);
	useEffect(() => { setAssignments(view.assignments); setSettings(initialSettings(view)); setSelected([]); }, [view.modelSha256, view.inspectedAt, savedInput]);
	const set = (patch: Partial<EngineerSettings>) => setSettings(previous => ({ ...previous, ...patch }));
	const active = assignments.filter(a => a.status === "assigned");
	const updateSelected = (patch: Partial<EngineerAssignment>) => setAssignments(rows => rows.map(a => selected.includes(a.id) ? { ...a, ...patch, registry: undefined } : a));
	const apply = () => {
		setMaterialError("");
		let material: SolidMaterial | undefined;
		if (materialKey === "air") material = air;
		else if (materialKey === "custom") {
			if (!custom.name.trim() || !custom.source.trim() || ![custom.k, custom.rho, custom.cp].every(value => Number.isFinite(Number(value)) && Number(value) > 0)) { setMaterialError("Enter a name, positive k/ρ/cp and a data source or measurement method."); return; }
			material = { kind: "solid", name: custom.name.trim(), conductivity: { kind: "isotropic", wPerMK: Number(custom.k) }, densityKgPerM3: Number(custom.rho), specificHeatJPerKgK: Number(custom.cp), source: { kind: "measured", method: custom.source.trim(), note: "User-provided constant properties entered in the local component review; SI units shown beside every field." } };
		} else if (materialKey.startsWith("user:")) {
			const entry = library?.user.find(m => `user:${m.id}` === materialKey);
			if (entry?.material.kind === "solid") material = { ...entry.material, source: { kind: "measured", method: entry.provenance.method, note: `User library ${entry.id}; ${JSON.stringify(entry.provenance)}` } };
		} else {
			const entry = library?.builtin.find(m => `builtin:${m.id}` === materialKey);
			if (entry?.material.kind === "solid") material = entry.material;
		}
		if (!material) { setMaterialError("Select a supported solid material or supply the thermal properties."); return; }
		updateSelected({ status: "assigned", material: structuredClone(material), stationaryAir: materialKey === "air" });
	};
	const editingDisabled = disabled || !!view.adoptedFile;
	const registry = window.thermal.registryMaterials;
	const missing = selected.length === 1 ? assignments.find(a => a.status === "missing" && a.id === selected[0]) : undefined;
	const hint = missing ? componentMaterialQuery(missing.cadName, missing.material?.name) : "";
	const libraryReady = !!library || !!libraryError;
	const matchesHint = (text: string) => text.toLowerCase().includes(hint.toLowerCase());
	const localMaterial = !!hint && (!!library?.builtin.some(entry =>
		entry.material.kind === "solid" && [entry.id, entry.material.name].some(matchesHint)) ||
		!!library?.user.some(entry => entry.material.kind === "solid" && [entry.id, entry.material.name, ...entry.names].some(matchesHint)));
	const save = (confirm: boolean) => onSave({ assignments, settings }, confirm);
	return <section className="engineer-setup" aria-label="Component materials and thermal conditions">
		<h3>Components and materials</h3>
		{view.adoptedFile && <p role="status">A repaired STEP was independently adopted: <code>{view.adoptedFile}</code>. These baseline materials and conditions are retained for review. Use the native adoption review for the active revision; explicitly rebind a model to replace this setup.</p>}
		<p>Local setup works without an AI account. Every included component needs a material. An ignored component is excluded explicitly.</p>
		{view.inspectionError && <p role="alert">STEP inspection failed: {view.inspectionError}</p>}
		<button disabled={disabled} onClick={onInspect}>Recheck STEP geometry</button>
		{view.inspection && <>
			{view.prefillProblem && <p>{view.prefillProblem}</p>}
			{view.prefill && <p>Material suggestions came from the validated native draft using the same STEP bytes (spec {view.prefill.specHash.slice(0, 12)}). Review each material before confirming.</p>}
			<p>{view.inspection.bodyCount} measured components · STEP unit: {view.inspection.lengthUnit} · {assignments.filter(a => a.status === "assigned").length} assigned · {assignments.filter(a => a.status === "missing").length} missing · {assignments.filter(a => a.status === "ignored").length} ignored</p>
			<details><summary>Read-only CAD inspection</summary>{view.inspection.notes.map((note, i) => <p key={i}>{note}</p>)}<p>{view.inspection.overlaps.length} measured overlaps · {view.inspection.overlapCheck?.complete ? "Overlap coverage complete" : "Overlap coverage incomplete or unavailable"}</p></details>
			<fieldset disabled={editingDisabled}><legend>Batch material assignment</legend>
				<button disabled={!selected.length} onClick={() => onChatInput("/material " + JSON.stringify({ stepSha256: view.modelSha256, components: assignments.filter(a => selected.includes(a.id)).map(a => a.cadName), name: "REPLACE: material name", conductivity: { value: null, unit: "W/(m*K)" }, density: { value: null, unit: "kg/m^3" }, specificHeat: { value: null, unit: "J/(kg*K)" }, source: "REPLACE: measurement method or data sheet", stationaryAir: false }, null, 2))}>Enter properties in chat</button>
				<p>Or use /material in the conversation with exact component names, STEP digest, SI units and a source. Values fill this partial review and need human confirmation.</p>
				<label><input type="checkbox" checked={assignments.length > 0 && selected.length === assignments.length} onChange={e => setSelected(e.target.checked ? assignments.map(a => a.id) : [])} /> Select all components</label>
				<div className="engineer-component-list">{assignments.map(a => {
					const body = view.inspection!.bodies.find(b => b.cadName === a.cadName);
					return <div key={a.id} className="engineer-component"><label><input type="checkbox" aria-label={`Select ${a.cadName}`} checked={selected.includes(a.id)} onChange={e => setSelected(ids => e.target.checked ? [...ids, a.id] : ids.filter(id => id !== a.id))} /> <strong>{a.cadName}</strong></label>
						<small>{body && `${body.maxMm.map((v, i) => Number((v - body.minMm[i]).toPrecision(5))).join(" × ")} mm · ${body.volumeMm3} mm³`}</small>
						<span>{a.status === "assigned" ? a.material?.name : a.status === "ignored" ? "Ignored" : "Material missing"}</span>
						{a.material && <small>{a.material.conductivity.kind === "isotropic" ? `k ${a.material.conductivity.wPerMK} W/(m·K)` : a.material.conductivity.kind} · ρ {a.material.densityKgPerM3} kg/m³ · cp {a.material.specificHeatJPerKgK} J/(kg·K)</small>}
						{a.material && <details><summary>Material source</summary><p>{a.material.source.kind === "measured" ? a.material.source.method : a.material.source.kind === "library" ? `Library: ${a.material.source.libraryId}` : a.material.source.kind}</p>{a.material.source.kind === "measured" && a.material.source.note && <small>{a.material.source.note}</small>}
							{a.registry && <small>Registry · {a.registry.ref} · {a.registry.provenance} · SHA-256 <code>{a.registry.hash}</code></small>}</details>}
						{a.status === "assigned" && <label><input type="checkbox" checked={!!a.stationaryAir} aria-label={`Explicit air body ${a.cadName}`} onChange={e => setAssignments(rows => rows.map(row => row.id === a.id ? { ...row, stationaryAir: e.target.checked } : row))} /> Explicit air body</label>}
					</div>;
				})}</div>
				<label>Material to apply<select aria-label="Material to apply" value={materialKey} onChange={e => setMaterialKey(e.target.value)}>
					<optgroup label="Built-in typical values">{library?.builtin.filter(e => e.material.kind === "solid").map(e => <option key={e.id} value={`builtin:${e.id}`}>{e.material.name}</option>)}<option value="air">Stationary dry air — conduction only (25 °C)</option></optgroup>
					<optgroup label="Your library">{library?.user.filter(e => e.material.kind === "solid").map(e => <option key={e.id} value={`user:${e.id}`}>{e.material.name}</option>)}</optgroup>
					<option value="custom">User-provided thermal properties…</option>
				</select></label>
				{missing && registry && registryScope && <RegistryMaterialPicker
					key={JSON.stringify([registryScope.project, registryScope.taskId, registryScope.revision, view.modelSha256, missing.id])}
					api={registry} target={{ ...registryScope, sha256: view.modelSha256, component: missing.id }} cadName={missing.cadName}
					hint={hint} hasLocalMaterial={localMaterial || !libraryReady} disabled={editingDisabled}
					onApplied={next => setAssignments(rows => rows.map(a => a.id === next.id && a.status === "missing" ? next : a))} />}
				{libraryError && <p role="alert">Material library unavailable: {libraryError}. User-provided properties remain available.</p>}
				{materialKey === "air" && <p>Typical dry air: k 0.0257 W/(m·K), ρ 1.184 kg/m³, cp 1005 J/(kg·K) at 25 °C. Confirm applicability or enter your own air properties.</p>}
				{materialKey === "custom" && <div className="engineer-fields">{([ ["name", "Material name"], ["k", "Conductivity k (W/(m·K))"], ["rho", "Density ρ (kg/m³)"], ["cp", "Heat capacity cp (J/(kg·K))"], ["source", "Data source / measurement method"] ] as const).map(([key, label]) => <label key={key}>{label}<input aria-label={label} value={custom[key]} onChange={e => setCustom(previous => ({ ...previous, [key]: e.target.value }))} /></label>)}</div>}
				{materialError && <p role="alert">{materialError}</p>}
				<div className="row"><button disabled={!selected.length} onClick={apply}>Apply material to selected</button><button disabled={!selected.length} onClick={() => updateSelected({ status: "ignored", material: undefined, stationaryAir: false })}>Ignore selected</button><button disabled={!selected.length} onClick={() => updateSelected({ status: "missing", material: undefined, stationaryAir: false })}>Mark selected as missing</button></div>
			</fieldset>
			<fieldset disabled={editingDisabled}><legend>Thermal conditions</legend>
				<label>Analysis mode<select aria-label="Analysis mode" value={settings.mode} onChange={e => set({ mode: e.target.value as EngineerSettings["mode"] })}><option value="conduction">Solid conduction</option><option value="stationaryAir">Stationary air — conduction only</option></select></label>
				{settings.mode === "stationaryAir" && <label><input type="checkbox" checked={settings.gasConfirmed} onChange={e => set({ gasConfirmed: e.target.checked })} /> I confirm the marked explicit air bodies and their properties; only temperature is solved, with no convection, buoyancy or radiation.</label>}
				<label>STEP length unit<select aria-label="STEP length unit" value={settings.units} onChange={e => set({ units: e.target.value as EngineerSettings["units"], unitsConfirmed: false })}>{["m", "mm", "um", "in"].map(unit => <option key={unit}>{unit}</option>)}</select></label>
				<label><input type="checkbox" checked={settings.unitsConfirmed} onChange={e => set({ unitsConfirmed: e.target.checked })} /> I confirm the length unit against the measured dimensions.</label>
				<div className="engineer-fields"><label>Heat input component<select aria-label="Heat input component" value={settings.heatBody} onChange={e => set({ heatBody: e.target.value })}><option value="">Select component</option>{active.map(a => <option key={a.id} value={a.id}>{a.cadName}</option>)}</select></label>
				<label>Heat input face<select aria-label="Heat input face" value={settings.heatSide} onChange={e => set({ heatSide: e.target.value as EngineerSide })}>{sides.map(side => <option key={side}>{side}</option>)}</select></label>
				<label>Heat input type<select aria-label="Heat input type" value={settings.heatKind} onChange={e => set({ heatKind: e.target.value as EngineerSettings["heatKind"] })}><option value="heatFlux">Heat flux (W/m²)</option><option value="surfacePower">Total surface power (W)</option></select></label>
				<label>{settings.heatKind === "heatFlux" ? "Heat flux (W/m²)" : "Surface power (W)"}<input type="number" aria-label="Heat input value" value={format(settings.heatValue)} onChange={e => set({ heatValue: e.target.value === "" ? NaN : Number(e.target.value) })} /></label>
				<label>Outer sink component<select aria-label="Outer sink component" value={settings.sinkBody} onChange={e => set({ sinkBody: e.target.value })}><option value="">Select component</option>{active.map(a => <option key={a.id} value={a.id}>{a.cadName}</option>)}</select></label>
				<label>Outer sink face<select aria-label="Outer sink face" value={settings.sinkSide} onChange={e => set({ sinkSide: e.target.value as EngineerSide })}>{sides.map(side => <option key={side}>{side}</option>)}</select></label>
				<label>Sink temperature (°C)<input type="number" aria-label="Sink temperature (°C)" value={format(settings.sinkTemperatureC)} onChange={e => set({ sinkTemperatureC: e.target.value === "" ? NaN : Number(e.target.value) })} /></label></div>
				<label><input type="checkbox" checked={settings.boundariesConfirmed} onChange={e => set({ boundariesConfirmed: e.target.checked })} /> I confirm these are exterior heating and sink faces. All other exterior faces are adiabatic; touching components use perfect thermal contact.</label>
				<p>Directional faces use each box-like component's extreme flat face. Curved or oblique faces require the existing measured face-group setup.</p>
			</fieldset>
			<div className="row"><button disabled={editingDisabled} onClick={() => save(false)}>Save partial setup</button><button className="primary" disabled={editingDisabled} onClick={() => save(true)}>Confirm materials and thermal conditions</button></div>
			{confirmationErrors.length > 0 && <div className="workflow-review-blockers" role="alert"><strong>Complete these settings</strong><ul>{confirmationErrors.map((message, index) => <li key={`${index}:${message}`}>{message}</li>)}</ul></div>}
			{view.confirmedSpecHash && <p role="status">Thermal settings saved. Review and select a mesh next. Solver start has its own approval.</p>}
			{view.problems.length > 0 && <details><summary>Saved setup: {view.problems.length} missing or unconfirmed items</summary><ul>{view.problems.map(problem => <li key={problem}>{problem}</li>)}</ul></details>}
		</>}
	</section>;
}
