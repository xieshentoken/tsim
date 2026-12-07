/**
 * The user's material library: their measured or data-sheet values with where they come from,
 * shared by every project. Entries are added here or by the assistant (save_material); the
 * built-in typical values are listed read-only and can serve as a starting point.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { materialFromInputs, materialId, parseMaterialTable, type MaterialIssue } from "../../spec/material-data.ts";
import type { SolidMaterial, Material, FluidMaterial } from "../../spec/schema.ts";
import { fluidMaterialProperties } from "../../spec/fluid-properties.ts";
import { FluidMaterialEditor } from "./materials/FluidMaterialEditor.tsx";
import type { UserMaterial } from "../../spec/user-library.ts";
import type { MaterialLibraryContents } from "../shared/api.ts";

interface Form {
	id: string;
	idEdited: boolean;
	editing: boolean;
	name: string;
	aliases: string;
	k: string;
	rho: string;
	cp: string;
	emissivity: string;
	mech: boolean;
	E: string;
	nu: string;
	cte: string;
	yieldMPa: string;
	tangent: string;
	table: string;
	method: string;
	sample: string;
	measuredOn: string;
	tLow: string;
	tHigh: string;
	by: string;
	notes: string;
}

const EMPTY: Form = { id: "", idEdited: false, editing: false, name: "", aliases: "", k: "", rho: "", cp: "", emissivity: "", mech: false, E: "", nu: "", cte: "", yieldMPa: "", tangent: "", table: "", method: "", sample: "", measuredOn: "", tLow: "", tHigh: "", by: "", notes: "" };

const str = (x: number | undefined) => (x === undefined ? "" : String(x));
const num = (s: string) => (s.trim() === "" ? undefined : Number(s.replace(",", ".")));

/** A material's values as a table to paste back (k(T) and the mechanical table). */
function tableText(m: SolidMaterial): string {
	const k = m.conductivity.kind === "isotropicTable" ? m.conductivity.wPerMK : undefined;
	const t = m.mechanical?.temperatureTable;
	if (!k && !t) return "";
	const temps = [...new Set([...(k ?? []).map((p) => p.temperatureC), ...(t ?? []).map((r) => r.temperatureC)])].sort((a, b) => a - b);
	const header = ["T (°C)", ...(k ? ["k (W/mK)"] : []), ...(t ? ["E (GPa)", "nu", "CTE (ppm/K)"] : []), ...(t?.some((r) => r.yieldStrengthMPa !== undefined) ? ["yield (MPa)"] : [])];
	const rows = temps.map((T) => {
		const kp = k?.find((p) => p.temperatureC === T);
		const r = t?.find((x) => x.temperatureC === T);
		return [T, ...(k ? [kp?.value ?? ""] : []), ...(t ? [r?.youngsModulusGPa ?? "", r?.poissonRatio ?? "", r?.ctePpmPerK ?? ""] : []), ...(t?.some((x) => x.yieldStrengthMPa !== undefined) ? [r?.yieldStrengthMPa ?? ""] : [])].join(", ");
	});
	return [header.join(", "), ...rows].join("\n");
}

function formFrom(m: SolidMaterial, extra: Partial<Form>): Form {
	const mech = m.mechanical;
	return {
		...EMPTY,
		name: m.name,
		k: m.conductivity.kind === "isotropic" ? String(m.conductivity.wPerMK) : "",
		rho: String(m.densityKgPerM3),
		cp: String(m.specificHeatJPerKgK),
		emissivity: str(m.emissivity),
		mech: !!mech,
		E: str(mech?.youngsModulusGPa),
		nu: str(mech?.poissonRatio),
		cte: str(mech?.ctePpmPerK),
		yieldMPa: str(mech?.yieldStrengthMPa),
		tangent: str(mech?.tangentModulusGPa),
		table: tableText(m),
		...extra,
	};
}

function kText(m: SolidMaterial): string {
	const c = m.conductivity;
	if (c.kind === "isotropic") return `${c.wPerMK} W/mK`;
	if (c.kind === "isotropicTable") return `k(T) ${Math.min(...c.wPerMK.map((p) => p.value))}–${Math.max(...c.wPerMK.map((p) => p.value))} W/mK over ${c.wPerMK.length} points`;
	if (c.kind === "orthotropic") return `${c.inPlaneWPerMK} in plane / ${c.throughPlaneWPerMK} through W/mK`;
	return "tensor k";
}

function materialText(m: Material): string {
	if (m.kind === "solid") return `${kText(m)} · ${m.densityKgPerM3} kg/m³ · ${m.specificHeatJPerKgK} J/(kg·K)`;
	if (m.temperatureDependent) return `Fluid · ρ(T), cp(T), k(T), μ(T) · valid ${m.temperatureDependent.temperatureRangeC.join("–")} °C`;
	const p = fluidMaterialProperties(m);
	return `Fluid · ${p.k} W/(m·K) · ${p.rho} kg/m³ · ${p.cp} J/(kg·K) · ${p.mu} Pa·s${m.preset === "air" ? " · ideal gas" : " · constant properties"}`;
}

export function MaterialsPanel({ onClose, onAsk }: { onClose: () => void; onAsk: (text: string) => void }) {
	const [lib, setLib] = useState<MaterialLibraryContents>();
	const [form, setForm] = useState<Form>();
	const [fluidForm, setFluidForm] = useState<{ material?: FluidMaterial; entry?: UserMaterial }>();
	const [issues, setIssues] = useState<MaterialIssue[]>([]);
	const [error, setError] = useState<string>();
	const [confirmDelete, setConfirmDelete] = useState<string>();
	const [showBuiltin, setShowBuiltin] = useState(false);
	const load = useCallback(() => void window.thermal.materials().then(setLib, (e: Error) => setError(e.message)), []);
	useEffect(() => {
		load();
	}, [load]);

	const set = (patch: Partial<Form>) => {
		setIssues([]);
		setForm((f) => {
			const next = { ...f!, ...patch };
			if (patch.name !== undefined && !next.idEdited && !next.editing) next.id = materialId(patch.name);
			return next;
		});
	};
	const parsed = useMemo(() => (form?.table.trim() ? parseMaterialTable(form.table) : undefined), [form?.table]);

	const save = async (acceptWarnings: boolean) => {
		if (!form) return;
		setError(undefined);
		const mechanical = form.mech
			? {
					youngsModulusGPa: num(form.E) ?? NaN,
					poissonRatio: num(form.nu) ?? NaN,
					ctePpmPerK: num(form.cte) ?? NaN,
					...(num(form.yieldMPa) !== undefined ? { yieldStrengthMPa: num(form.yieldMPa)! } : {}),
					...(num(form.tangent) !== undefined ? { tangentModulusGPa: num(form.tangent)! } : {}),
				}
			: undefined;
		const built = materialFromInputs({
			name: form.name.trim(),
			conductivityWPerMK: num(form.k),
			densityKgPerM3: num(form.rho) ?? NaN,
			specificHeatJPerKgK: num(form.cp),
			emissivity: num(form.emissivity),
			// Without the checkbox a pasted E/CTE table is still taken; then ν must be in the table.
			mechanical: mechanical && Object.values(mechanical).every((v) => Number.isFinite(v)) ? mechanical : undefined,
			table: form.table,
			method: form.method.trim(),
		});
		if (!built.material) {
			setIssues(built.errors.map((message) => ({ level: "error", field: "values", message })));
			return;
		}
		if (form.mech && !built.material.mechanical) {
			setIssues([{ level: "error", field: "mechanical", message: "Fill in E, ν and CTE (or paste a table with E and CTE), or untick the mechanical properties." }]);
			return;
		}
		const lo = num(form.tLow);
		const hi = num(form.tHigh);
		const r = await window.thermal.saveMaterial(
			{
				id: form.id.trim(),
				names: form.aliases.split(",").map((a) => a.trim()).filter(Boolean),
				material: built.material,
				provenance: {
					method: form.method.trim(),
					...(form.sample.trim() ? { sample: form.sample.trim() } : {}),
					...(form.measuredOn ? { measuredOn: form.measuredOn } : {}),
					...(lo !== undefined && hi !== undefined ? { temperatureRangeC: [lo, hi] as [number, number] } : {}),
					...(form.by.trim() ? { by: form.by.trim() } : {}),
					...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
				},
			},
			acceptWarnings,
		);
		if (r.saved) {
			setForm(undefined);
			setIssues([]);
			load();
		} else setIssues(r.issues);
	};

	const edit = (m: UserMaterial) => {
		if (m.material.kind === "fluid" && m.material.preset === "air") { onAsk(`Review air entry '${m.id}' using its ideal-gas model. Do not convert it to a custom liquid.`); return; }
		if (m.material.kind === "fluid") { setForm(undefined); setFluidForm({ material: m.material, entry: m }); return; }
		setFluidForm(undefined);
		const p = m.provenance;
		setIssues([]);
		setForm(formFrom(m.material, { id: m.id, editing: true, aliases: m.names.join(", "), method: p.method, sample: p.sample ?? "", measuredOn: p.measuredOn ?? "", tLow: str(p.temperatureRangeC?.[0]), tHigh: str(p.temperatureRangeC?.[1]), by: p.by ?? "", notes: p.notes ?? "" }));
	};

	const field = (label: string, key: keyof Form, opts: { unit?: string; type?: string; placeholder?: string; wide?: boolean } = {}) => (
		<label className={`mat-field${opts.wide ? " wide" : ""}`}>
			<span>{label}</span>
			<span className="mat-input">
				<input type={opts.type ?? "text"} value={form![key] as string} placeholder={opts.placeholder} onChange={(e) => set({ [key]: e.target.value } as Partial<Form>)} />
				{opts.unit && <span className="muted small">{opts.unit}</span>}
			</span>
		</label>
	);

	const errors = issues.filter((i) => i.level === "error");
	const warnings = issues.filter((i) => i.level === "warning");

	return (
		<aside className="project-panel materials-panel" aria-label="Materials">
			<div className="row spread">
				<h2>Materials</h2>
				<button onClick={onClose}>Close</button>
			</div>
			<p className="muted small">Your own values, with where they come from. They are kept in the app folder and available in every project; the assistant finds them first.</p>
			{error && <div className="msg msg-error" role="alert">{error}</div>}
			{!lib && !error && <p className="muted small" role="status">Loading materials…</p>}

			{!form && !fluidForm && (
				<div className="row">
					<button className="primary" onClick={() => setForm({ ...EMPTY })}>Add material…</button>
					<button onClick={() => setFluidForm({})}>Add fluid…</button>
				</div>
			)}
			{fluidForm && <FluidMaterialEditor key={fluidForm.entry?.id ?? fluidForm.material?.name ?? "new"} initial={fluidForm.material ? { material: fluidForm.material, entry: fluidForm.entry } : undefined} onSaved={() => { setFluidForm(undefined); load(); }} onCancel={() => setFluidForm(undefined)} />}

			{form && (
				<div className="mat-form" role="form" aria-label={form.editing ? `Edit ${form.name}` : "New material"}>
					<h3>{form.editing ? `Edit ${form.name}` : "New material"}</h3>
					<div className="mat-grid">
						{field("Name", "name", { placeholder: "BN grease, batch 7", wide: true })}
						<label className="mat-field">
							<span>Id</span>
							<input value={form.id} disabled={form.editing} onChange={(e) => set({ id: e.target.value, idEdited: true })} />
						</label>
						{field("Other names", "aliases", { placeholder: "comma separated" })}
						{field("Conductivity k", "k", { unit: "W/(m·K)", placeholder: "or a table below" })}
						{field("Density", "rho", { unit: "kg/m³" })}
						{field("Specific heat", "cp", { unit: "J/(kg·K)" })}
						{field("Emissivity", "emissivity", { placeholder: "optional, 0–1" })}
					</div>
					<label className="toggle">
						<input type="checkbox" checked={form.mech} onChange={(e) => set({ mech: e.target.checked })} /> Mechanical properties (warpage and stress)
					</label>
					{form.mech && (
						<div className="mat-grid">
							{field("Young's modulus E", "E", { unit: "GPa" })}
							{field("Poisson's ratio ν", "nu")}
							{field("CTE", "cte", { unit: "ppm/K" })}
							{field("Yield strength", "yieldMPa", { unit: "MPa", placeholder: "metals, optional" })}
							{field("Tangent modulus", "tangent", { unit: "GPa", placeholder: "after yield, optional" })}
						</div>
					)}
					<label className="mat-field wide">
						<span>Values over temperature (optional): paste from a spreadsheet or CSV, with a header row</span>
						<textarea className="mat-table" value={form.table} placeholder={"T (°C), k (W/mK), E (GPa), nu, CTE (ppm/K)\n25, 5.2, 2.0, 0.4, 65\n125, 5.6, 1.2, 0.4, 70"} onChange={(e) => set({ table: e.target.value })} />
					</label>
					{parsed && (
						<div className="small">
							{parsed.errors.map((e) => <div key={e} className="warn">{e}</div>)}
							{parsed.conductivity && <div>k(T): {parsed.conductivity.length} points, {parsed.conductivity[0].temperatureC}–{parsed.conductivity.at(-1)!.temperatureC} °C</div>}
							{parsed.mechanical && <div>E/CTE table: {parsed.mechanical.length} rows</div>}
							{parsed.notes.map((n) => <div key={n} className="muted">{n}</div>)}
						</div>
					)}
					<h4>Where the values come from</h4>
					<div className="mat-grid">
						{field("Method or source", "method", { placeholder: "laser flash + DSC; supplier data sheet …", wide: true })}
						{field("Sample", "sample")}
						{field("Measured on", "measuredOn", { type: "date" })}
						{field("Valid from", "tLow", { unit: "°C" })}
						{field("to", "tHigh", { unit: "°C" })}
						{field("By", "by")}
						{field("Notes", "notes", { wide: true })}
					</div>
					{errors.length > 0 && (
						<ul className="mat-issues">
							{errors.map((i) => <li key={i.field + i.message} className="warn">{i.message}</li>)}
						</ul>
					)}
					{warnings.length > 0 && (
						<div className="mat-warnings">
							<strong>Please check:</strong>
							<ul className="mat-issues">
								{warnings.map((i) => <li key={i.field + i.message}>{i.message}</li>)}
							</ul>
						</div>
					)}
					<div className="row">
						{warnings.length > 0 && errors.length === 0 ? (
							<button className="primary" onClick={() => void save(true).catch((e: Error) => setError(e.message))}>Values are right, save</button>
						) : (
							<button className="primary" onClick={() => void save(false).catch((e: Error) => setError(e.message))} disabled={!form.name.trim() || !form.method.trim()}>
								Save
							</button>
						)}
						<button onClick={() => (setForm(undefined), setIssues([]))}>Cancel</button>
					</div>
				</div>
			)}

			<h3>Your materials</h3>
			{lib && lib.user.length === 0 && <p className="muted small">None yet. Add one here, or give the assistant your values and ask it to save them.</p>}
			<ul className="file-list">
				{lib?.user.map((m) => (
					<li key={m.id}>
						<div>
							<strong>{m.material.name}</strong> <code>{m.id}</code>
							<div className="small">
								{materialText(m.material)}
								{m.material.kind === "solid" && m.material.mechanical && ` · E ${m.material.mechanical.youngsModulusGPa} GPa, CTE ${m.material.mechanical.ctePpmPerK} ppm/K${m.material.mechanical.temperatureTable ? ` (table, ${m.material.mechanical.temperatureTable.length} rows)` : ""}`}
							</div>
							<div className="muted small">
								{m.provenance.method}
								{m.provenance.sample && ` · ${m.provenance.sample}`}
								{m.provenance.measuredOn && ` · ${m.provenance.measuredOn}`}
								{m.provenance.temperatureRangeC && ` · ${m.provenance.temperatureRangeC[0]}–${m.provenance.temperatureRangeC[1]} °C`}
								{m.provenance.composition && ` · ${m.provenance.composition}`}
								{m.provenance.sourceUrl && <div>{m.provenance.sourceUrl}{m.provenance.retrievedOn && ` · read ${m.provenance.retrievedOn}`}</div>}
							</div>
						</div>
						<div className="mat-actions">
							{m.material.kind === "fluid" ? <button className="link" onClick={() => onAsk(`Use my fluid '${m.id}' (${m.material.name}) from lookup_material in the current setup. Check its valid temperature range, source and composition, then show the updated setup for review before running.`)}>Use in setup…</button> : <button className="link" onClick={() => onAsk(`Compare my material '${m.id}' (${m.material.name}) in the current setup against what it uses now.`)}>Compare…</button>}
							<button className="link" onClick={() => edit(m)}>Edit</button>
							{confirmDelete === m.id ? (
								<>
									<button className="link warn" onClick={() => void window.thermal.deleteMaterial(m.id).then(load, (e: Error) => setError(e.message)).finally(() => setConfirmDelete(undefined))}>Delete</button>
									<button className="link" onClick={() => setConfirmDelete(undefined)}>Keep</button>
								</>
							) : (
								<button className="link" onClick={() => setConfirmDelete(m.id)}>Delete…</button>
							)}
						</div>
					</li>
				))}
			</ul>

			<div className="row spread section-head">
				<h3>Typical values (built in)</h3>
				<button className="link" onClick={() => setShowBuiltin(!showBuiltin)}>{showBuiltin ? "Hide" : `Show ${lib?.builtin.length ?? ""}`}</button>
			</div>
			{showBuiltin && (
				<ul className="file-list">
					{lib?.builtin.map((b) => (
						<li key={b.id}>
							<div>
								<strong>{b.material.name}</strong> <code>{b.id}</code>
								<div className="small">{materialText(b.material)}</div>
								{b.note && <div className="muted small">{b.note}</div>}
							</div>
							<button className="link" title="Start a new entry from these values; enter your own and where they come from" onClick={() => { setIssues([]); if (b.material.kind === "fluid") { if (b.material.preset === "air") { onAsk("Use the built-in ideal-gas air material in my cooling setup. Review geometry and boundary conditions before changing the case."); return; } setForm(undefined); setFluidForm({ material: { ...b.material, name: `${b.material.name} (mine)` } }); } else { setFluidForm(undefined); setForm(formFrom(b.material, { name: `${b.material.name} (mine)`, id: materialId(`${b.material.name} mine`) })); } }}>
								{b.material.kind === "fluid" && b.material.preset === "air" ? "Use air…" : "Start from this"}
							</button>
						</li>
					))}
				</ul>
			)}
			{lib && <p className="muted small">Stored in <code>{lib.file}</code></p>}
		</aside>
	);
}
