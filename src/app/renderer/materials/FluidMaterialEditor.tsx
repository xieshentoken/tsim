import { Select, SelectOption } from "../ui/Select.tsx";
import { useMemo, useState } from "react";
import { customFluidFrom } from "../../../spec/fluid-library.ts";
import { FLUID_PROPERTY_KEYS, fluidMaterialIssues, fluidPropertyValue, type FluidPropertyKey } from "../../../spec/fluid-properties.ts";
import type { FluidMaterial, FluidPropertyCurve } from "../../../spec/fluid-schema.ts";
import type { Provenance, UserMaterial } from "../../../spec/user-library.ts";
import { materialId } from "../../../spec/material-data.ts";
import type { MaterialIssue } from "../../../spec/material-check.ts";
import "./fluid-materials.css";

const LABELS: Record<FluidPropertyKey, [string, string]> = {
	densityKgPerM3: ["Density", "kg/m³"], specificHeatJPerKgK: ["Specific heat", "J/(kg·K)"], conductivityWPerMK: ["Conductivity", "W/(m·K)"], viscosityPaS: ["Dynamic viscosity", "Pa·s"],
};
type CurveForm = { kind: FluidPropertyCurve["kind"]; value: string; reference: string; coefficients: string; table: string };
const curveForm = (curve?: FluidPropertyCurve): CurveForm => ({ kind: curve?.kind ?? "constant", value: curve?.kind === "constant" ? String(curve.value) : "", reference: curve && "referenceTemperatureC" in curve ? String(curve.referenceTemperatureC) : "25", coefficients: curve && "coefficients" in curve ? curve.coefficients.join(", ") : "", table: curve?.kind === "table" ? curve.points.map(p => `${p.temperatureC}, ${p.value}`).join("\n") : "" });
const number = (text: string) => { if (!text.trim() || !Number.isFinite(Number(text))) throw new Error("Enter finite numbers in the stated units."); return Number(text); };
function curveFrom(f: CurveForm): FluidPropertyCurve {
	if (f.kind === "constant") return { kind: "constant", value: number(f.value) };
	if (f.kind === "table") return { kind: "table", points: f.table.trim().split(/\r?\n/).map(line => { const cells = line.trim().split(/[,;\s]+/); if (cells.length !== 2) throw new Error("Each table row needs temperature in °C and one property value, without a header."); return { temperatureC: number(cells[0]), value: number(cells[1]) }; }) };
	return { kind: f.kind, coefficients: f.coefficients.trim().split(/[,;\s]+/).map(number), referenceTemperatureC: number(f.reference) };
}

function CurvePreview({ curve, low, high, label, unit }: { curve: FluidPropertyCurve; low: number; high: number; label: string; unit: string }) {
	const samples = Array.from({ length: 41 }, (_, i) => ({ t: low + (high - low) * i / 40, v: fluidPropertyValue(curve, low + (high - low) * i / 40) }));
	const min = Math.min(...samples.map(s => s.v)), max = Math.max(...samples.map(s => s.v));
	const span = max - min || Math.max(Math.abs(min) * 0.1, 1e-9);
	const points = samples.map((s, i) => `${10 + i * 6},${52 - (s.v - min) / span * 36}`).join(" ");
	return <figure className="fluid-curve-preview"><figcaption>{label} ({unit})</figcaption><svg viewBox="0 0 260 64" role="img" aria-label={`${label} from ${low} to ${high} °C`}><path d="M10 8V54H250" className="curve-axis" /><polyline points={points} /></svg><div className="fluid-preview-values">{[samples[0], samples[20], samples[40]].map(s => <span key={s.t}>{s.t.toFixed(1)} °C: <strong>{Number(s.v.toPrecision(5))}</strong></span>)}</div></figure>;
}

export function FluidMaterialEditor({ initial, onSaved, onCancel }: { initial?: { material: FluidMaterial; entry?: UserMaterial }; onSaved: () => void; onCancel: () => void }) {
	const material = initial && customFluidFrom(initial.material);
	const [name, setName] = useState(material?.name ?? "");
	const [id, setId] = useState(initial?.entry?.id ?? (material ? materialId(`${material.name} mine`) : ""));
	const [idEdited, setIdEdited] = useState(!!initial?.entry);
	const [aliases, setAliases] = useState(initial?.entry?.names.join(", ") ?? "");
	const [temperature, setTemperature] = useState(!!material?.temperatureDependent);
	const [low, setLow] = useState(String(material?.temperatureDependent?.temperatureRangeC[0] ?? 0));
	const [high, setHigh] = useState(String(material?.temperatureDependent?.temperatureRangeC[1] ?? 100));
	const [curves, setCurves] = useState(() => Object.fromEntries(FLUID_PROPERTY_KEYS.map(key => [key, curveForm(material?.temperatureDependent?.[key] ?? (material?.custom ? { kind: "constant", value: material.custom[key] } : undefined))])) as Record<FluidPropertyKey, CurveForm>);
	const [provenance, setProvenance] = useState<Provenance>(initial?.entry?.provenance ?? { method: "" });
	const [pressure, setPressure] = useState(String(provenance.pressurePa ?? ""));
	const [issues, setIssues] = useState<MaterialIssue[]>([]);
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);
	const setCurve = (key: FluidPropertyKey, patch: Partial<CurveForm>) => { setIssues([]); setCurves(c => ({ ...c, [key]: { ...c[key], ...patch } })); };
	const built = useMemo(() => {
		try {
			const m: FluidMaterial = { kind: "fluid", name: name.trim(), preset: "custom" };
			if (temperature) m.temperatureDependent = { temperatureRangeC: [number(low), number(high)], ...Object.fromEntries(FLUID_PROPERTY_KEYS.map(key => [key, curveFrom(curves[key])])) } as NonNullable<FluidMaterial["temperatureDependent"]>;
			else m.custom = Object.fromEntries(FLUID_PROPERTY_KEYS.map(key => [key, number(curves[key].value)])) as NonNullable<FluidMaterial["custom"]>;
			return { material: m, issues: fluidMaterialIssues(m) };
		} catch (e) { return { issues: [{ level: "error" as const, field: "properties", message: (e as Error).message }] }; }
	}, [name, temperature, low, high, curves]);
	const save = async (acceptWarnings = false) => {
		setError(""); setIssues(built.issues);
		if (!built.material || built.issues.some(i => i.level === "error")) return;
		setSaving(true);
		try {
			const { temperatureRangeC: _oldRange, pressurePa: _oldPressure, ...source } = provenance;
			const r = await window.thermal.saveMaterial({ id: id.trim(), names: aliases.split(",").map(s => s.trim()).filter(Boolean), material: built.material, provenance: { ...source, method: source.method.trim(), ...(pressure.trim() ? { pressurePa: number(pressure) } : {}), ...(temperature ? { temperatureRangeC: [number(low), number(high)] as [number, number] } : _oldRange ? { temperatureRangeC: _oldRange } : {}) } }, acceptWarnings, !!initial?.entry);
			if (r.saved) onSaved(); else setIssues(r.issues);
		} catch (e) { setError((e as Error).message); } finally { setSaving(false); }
	};
	const sourceField = (label: string, key: "method" | "sourceUrl" | "retrievedOn" | "composition" | "notes", type = "text") => <label className="mat-field"><span>{label}</span><input type={type} value={provenance[key] ?? ""} onChange={e => { setIssues([]); setProvenance(p => ({ ...p, [key]: e.target.value })); }} /></label>;
	return <section className="mat-form fluid-editor" aria-label={initial?.entry ? "Edit fluid" : "New fluid"}>
		<h3>{initial?.entry ? "Edit fluid" : "New fluid"}</h3><p className="small muted">Custom liquid properties in SI units. Keep the supplier's composition, pressure and valid temperature range with the data.</p>
		<div className="mat-grid"><label className="mat-field"><span>Name</span><input value={name} onChange={e => { setName(e.target.value); if (!idEdited) setId(materialId(e.target.value)); }} /></label><label className="mat-field"><span>Id</span><input value={id} disabled={!!initial?.entry} onChange={e => { setIdEdited(true); setId(e.target.value); }} /></label><label className="mat-field"><span>Other names</span><input value={aliases} onChange={e => setAliases(e.target.value)} /></label><label className="mat-field"><span>Property model</span><Select aria-label="Property model" value={temperature ? "temperature" : "constant"} onValueChange={value => { setIssues([]); setTemperature(value === "temperature"); }}><SelectOption value="constant">Constant approximation</SelectOption><SelectOption value="temperature">Temperature dependent</SelectOption></Select></label></div>
		{temperature && <div className="mat-grid"><label className="mat-field"><span>Valid from (°C)</span><input value={low} onChange={e => setLow(e.target.value)} /></label><label className="mat-field"><span>Valid to (°C)</span><input value={high} onChange={e => setHigh(e.target.value)} /></label><p className="small muted wide">No extrapolation. Tables are fitted for the solver; fits exceeding 1% error are rejected.</p></div>}
		<div className="fluid-property-grid">{FLUID_PROPERTY_KEYS.map(key => { const f = curves[key], [label, unit] = LABELS[key]; return <fieldset className="fluid-property" key={key}><legend>{label} ({unit})</legend>{temperature && <label><span className="sr-only">{label} function</span><Select aria-label={`${label} function`} value={f.kind} onValueChange={value => setCurve(key, { kind: value as CurveForm["kind"] })}><SelectOption value="constant">Constant</SelectOption><SelectOption value="table">Temperature table</SelectOption><SelectOption value="polynomial">Polynomial</SelectOption><SelectOption value="expPolynomial">Exp. polynomial</SelectOption></Select></label>}
			{!temperature || f.kind === "constant" ? <label className="mat-field"><span>Value ({unit})</span><input aria-label={`${label} value`} value={f.value} onChange={e => setCurve(key, { value: e.target.value })} /></label> : f.kind === "table" ? <label className="mat-field"><span>Rows: °C, {unit} (no header)</span><textarea aria-label={`${label} table`} rows={4} value={f.table} onChange={e => setCurve(key, { table: e.target.value })} /></label> : <><label className="mat-field"><span>Reference temperature (°C)</span><input aria-label={`${label} reference temperature`} value={f.reference} onChange={e => setCurve(key, { reference: e.target.value })} /></label><label className="mat-field"><span>Coefficients a₀, a₁, …</span><textarea rows={2} aria-label={`${label} coefficients`} value={f.coefficients} onChange={e => setCurve(key, { coefficients: e.target.value })} /></label><p className="small muted">{f.kind === "expPolynomial" ? "exp(a₀ + a₁θ + a₂θ² + …)" : "a₀ + a₁θ + a₂θ² + …"}; θ = T − Tref. Output in {unit}.</p></>}
		</fieldset>; })}</div>
		{temperature && built.material?.temperatureDependent && !built.issues.some(i => i.level === "error") && <div className="fluid-preview-grid" role="region" aria-label="Fluid property preview">{FLUID_PROPERTY_KEYS.map(key => <CurvePreview key={key} curve={built.material!.temperatureDependent![key]} low={number(low)} high={number(high)} label={LABELS[key][0]} unit={LABELS[key][1]} />)}</div>}
		<h4>Where the values come from</h4><div className="mat-grid">{sourceField("Method or source", "method")}{sourceField("Source URL", "sourceUrl", "url")}{sourceField("Retrieved on", "retrievedOn", "date")}{sourceField("Composition (include mass or volume %)", "composition")}<label className="mat-field"><span>Reference pressure (Pa)</span><input value={pressure} onChange={e => setPressure(e.target.value)} /></label>{sourceField("Notes", "notes")}</div>
		{error && <p className="msg msg-error" role="alert">{error}</p>}{issues.length > 0 && <ul className="mat-issues" role="alert">{issues.map((i, n) => <li key={n}>{i.message}</li>)}</ul>}
		<div className="row"><button className="primary" disabled={saving || !name.trim() || !provenance.method.trim()} onClick={() => void save(issues.length > 0 && issues.every(i => i.level === "warning"))}>{saving ? "Saving…" : issues.length > 0 && issues.every(i => i.level === "warning") ? "Values are right, save" : "Save fluid"}</button><button disabled={saving} onClick={onCancel}>Cancel</button></div>
	</section>;
}
