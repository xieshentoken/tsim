import { Select, SelectOption } from "./ui/Select.tsx";
import { Modal } from "./ui/Modal.tsx";
import { ResourceScope } from "./ResourceScope.tsx";
import "./styles/mesh-choice.css";
/**
 * The mesh choice: every scheme and resolution the engine can build for this
 * geometry, with cells, memory and run time on this computer. The user picks
 * one, or enters their own cell size for the extruded mesh and sees the
 * estimate update as they type.
 */
import { useMemo, useState } from "react";
import { extrudedEstimate, memoryGB, recommendedCores, runtimeMinutes } from "../../engine/estimate.ts";
import type { MeshDecision, MeshOption } from "../../engine/types.ts";
import type { MeshRequest } from "../shared/api.ts";

/** "40 min", "3.5 h", "2.1 days". */
export function duration(minutes: number): string {
	if (minutes < 90) return `${Math.max(1, Math.round(minutes))} min`;
	if (minutes < 48 * 60) return `${(minutes / 60).toPrecision(2)} h`;
	return `${(minutes / 1440).toPrecision(2)} days`;
}

const cellsText = (n: number) => (n >= 1e6 ? `${(n / 1e6).toPrecision(3)} M` : n >= 1e3 ? `${Math.round(n / 1e3)} k` : String(n));

export function MeshChoiceCard({ request, onDecide, pending = false, error }: { request: MeshRequest; onDecide: (d: MeshDecision) => void; pending?: boolean; error?: string }) {
	const { report, summary } = request;
	const recommended = report.options.find((o) => o.recommended && o.available && o.fits);
	const [selected, setSelected] = useState<string>(recommended?.id ?? "");
	const [customScheme, setCustomScheme] = useState<"extruded" | "extrudedHex">("extruded");
	const firstExtruded = report.options.find((o) => o.scheme === "extruded" && o.available);
	const hexAvailable = report.options.some((o) => o.scheme === "extrudedHex" && o.available);
	const [customSize, setCustomSize] = useState(String(firstExtruded?.cellSizeMm ?? ""));
	const [customLayers, setCustomLayers] = useState(String(firstExtruded?.layers ?? 12));
	const [changing, setChanging] = useState(false);
	const [feedback, setFeedback] = useState("");
	const m = report.machine;

	// Live estimate for a custom extruded mesh, with the same formulas the engine uses.
	const custom = useMemo(() => {
		const size = Number(customSize);
		const layers = Math.round(Number(customLayers));
		if (!report.extruded || !(size > 0) || !(layers >= 4 && layers <= 60)) return undefined;
		const e = extrudedEstimate(report.extruded, size / 1000, layers, customScheme === "extrudedHex");
		const cores = Math.min(report.timing.speedup.length, recommendedCores(e.total, report.timing.speedup.length));
		const fluid = e.coolant;
		const memory = memoryGB(e.total, cores);
		return { size, layers, cells: e.total, cores, memory, minutes: runtimeMinutes({ fluid, solid: e.total - fluid }, report.timing, cores), fits: memory <= report.memoryBudgetGB };
	}, [report, customSize, customLayers, customScheme]);

	const choice = selected === "custom" ? undefined : report.options.find((o) => o.id === selected);
	const canUse = selected === "custom" ? !!custom?.fits : !!choice?.available && !!choice.fits;
	const noFittingOption = !report.options.some(o => o.available && o.fits);
	const diagnose = () => { if (!pending) onDecide({ cancelled: true, feedback: "Diagnose why no mesh option is suitable and explain safe alternatives. Use existing evidence and bounded read-only diagnostics. Distinguish solver memory from unknown CAD, meshing and result-processing costs. Preserve the current draft and results; do not change the setup, generate a mesh, start a solver or request another mesh choice until I choose a proposed change." }); };
	const back = () => { if (!pending) onDecide({ cancelled: true, returnToSetup: true, ...(feedback.trim() ? { feedback: feedback.trim() } : {}) }); };
	const use = () => {
		if (!canUse || pending) return;
		if (selected === "custom" && custom) onDecide({ custom: { scheme: customScheme, cellSizeMm: custom.size, layers: custom.layers } });
		else if (choice) onDecide({ optionId: choice.id });
	};
	const gap = report.extruded?.minGapMm;

	const row = (o: MeshOption) => (
		<tr key={o.id} className={`${o.available && o.fits ? "" : "unavailable"} ${selected === o.id ? "selected" : ""}`} onClick={() => !pending && o.available && o.fits && setSelected(o.id)}>
			<td>
				<input type="radio" name="mesh" aria-label={o.label} disabled={!o.available || !o.fits} checked={selected === o.id} onChange={() => setSelected(o.id)} />
			</td>
			<td>
				<strong>{o.label}</strong>
				{o.recommended && o.available && o.fits && <span className="badge badge-recommended">Recommended</span>}
				<div className="muted small">{o.available ? o.detail : o.reason}</div>
			</td>
			<td className="num">{o.available ? cellsText(o.cells) : "–"}</td>
			<td className={`num ${o.available && !o.fits ? "warn" : ""}`}>{o.available ? `${o.memoryGB} GB` : "–"}</td>
			<td className="num">
				{o.available ? `${duration(o.runtimeMinutes[0])} – ${duration(o.runtimeMinutes[1])}` : "–"}
				{o.available && <div className="muted small">{o.cores} core{o.cores > 1 ? "s" : ""}</div>}
			</td>
		</tr>
	);

	return (
		<Modal label="Choose the mesh" className="mesh-choice" onClose={back}>
			<fieldset className="dialog-fields mesh-choice-frame" disabled={pending} aria-busy={pending}>
				<header className="mesh-choice-heading"><h2>Choose the mesh</h2><button autoFocus onClick={back}>Back to setup</button></header>
				<div className="mesh-choice-scroll">
				{noFittingOption && <p className="mesh-budget-note" role="status">{report.options.some(o => o.available) ? `None of the available meshes fits the ${report.memoryBudgetGB} GB effective solver budget.` : `No supported mesh option is available. The effective solver budget is ${report.memoryBudgetGB} GB; more RAM alone may not resolve this.`} Go back to revise the setup{firstExtruded ? ", or adjust a custom mesh below" : ""}. No mesh has been selected.</p>}
				<p>{summary}</p>
				<p className="muted small">
					This computer: {m.cpu}, {m.performanceCores} cores for the solver, {m.memoryGB} GB memory ({report.memoryBudgetGB} GB effective solver budget). Solver timing: {report.timing.source}. Ranges use assumed work counts; they are not completion guarantees.
				</p>
				<ResourceScope assessment={report.resourceAssessment} noFit={noFittingOption} />
				{report.notes.length > 0 && (
					<ul className="review-list small">
						{report.notes.map((n) => (
							<li key={n}>{n}</li>
						))}
					</ul>
				)}
				<table className="mesh-table">
					<thead>
						<tr>
							<th />
							<th>Scheme</th>
							<th className="num">Cells</th>
									<th className="num">Solver memory</th>
									<th className="num">Solver time</th>
						</tr>
					</thead>
					<tbody>
						{report.options.map(row)}
						{report.extruded && firstExtruded && (
							<tr className={selected === "custom" ? "selected" : ""} onClick={() => !pending && setSelected("custom")}>
								<td>
									<input type="radio" name="mesh" aria-label="Custom" checked={selected === "custom"} onChange={() => setSelected("custom")} />
								</td>
								<td>
									<strong>Custom</strong>
									<div className="custom-fields">
										<Select value={customScheme} onValueChange={value => setCustomScheme(value as "extruded" | "extrudedHex")} aria-label="Scheme">
											<SelectOption value="extruded">Extruded prisms</SelectOption>
											{hexAvailable && <SelectOption value="extrudedHex">Extruded hexahedra</SelectOption>}
										</Select>
										<label>
											cell <input type="number" min="0.01" step="0.01" value={customSize} onChange={(e) => setCustomSize(e.target.value)} onFocus={() => setSelected("custom")} /> mm
										</label>
										<label>
											<input type="number" min="4" max="60" step="1" value={customLayers} onChange={(e) => setCustomLayers(e.target.value)} onFocus={() => setSelected("custom")} /> layers
										</label>
									</div>
									{custom && gap !== undefined && <div className="muted small">{(gap / custom.size).toFixed(1)} cells across the narrowest gap ({gap} mm).</div>}
								</td>
								<td className="num">{custom ? `≈ ${cellsText(custom.cells)}` : "–"}</td>
								<td className={`num ${custom && !custom.fits ? "warn" : ""}`}>{custom ? `${custom.memory} GB` : "–"}</td>
								<td className="num">
									{custom ? `${duration(custom.minutes[0])} – ${duration(custom.minutes[1])}` : "–"}
									{custom && <div className="muted small">{custom.cores} core{custom.cores > 1 ? "s" : ""}</div>}
								</td>
							</tr>
						)}
					</tbody>
				</table>
				{choice && choice.available && !choice.fits && <p className="warn">{choice.reason}</p>}
				{selected === "custom" && custom && !custom.fits && <p className="warn">Needs about {custom.memory} GB; the effective solver budget is {report.memoryBudgetGB} GB.</p>}
				</div>
				<footer className="mesh-choice-actions">
				{error && <div className="decision-error msg-error" role="alert">{error}</div>}
				{changing ? (
					<div className="review-feedback">
						<textarea autoFocus aria-label="Requested mesh changes" value={feedback} placeholder="What would you like instead?" onChange={(e) => setFeedback(e.target.value)} />
						<div className="row">
							<button onClick={() => setChanging(false)}>Keep reviewing</button>
							<button className="primary" disabled={!feedback.trim()} onClick={() => onDecide({ cancelled: true, feedback: feedback.trim() })}>
								Send
							</button>
						</div>
					</div>
				) : (
					<div className="row">
						{noFittingOption && <button onClick={diagnose} title="Ask the assistant to explain alternatives without selecting a mesh or starting a simulation">Diagnose alternatives</button>}
						<button onClick={() => setChanging(true)}>Request changes…</button>
						<button className="primary" disabled={!canUse} onClick={use}>
							Use this mesh
						</button>
					</div>
				)}
				<p className="mesh-return-note muted small">Back to setup stops this assistant turn and keeps your current settings. Nothing will run.</p>
				</footer>
			</fieldset>
		</Modal>
	);
}
