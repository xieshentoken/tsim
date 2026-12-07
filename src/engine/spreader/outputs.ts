/**
 * What the graded-spreader designer hands to the user: a summary against the baselines, the
 * manufacturing data (layer stack with powder recipes; insert outlines as DXF for the pockets and
 * the weld path), and figures (die-side temperature maps, filler maps, a section through the
 * hottest die). Everything is computed from result.json and maps.json of the optimiser.
 */
import { createCanvas } from "@napi-rs/canvas";
import { COLORMAPS, niceTicks, thermalColor, type Stops } from "../../app/shared/colormap.ts";
import { lawAt, massFraction, type Law } from "./law.ts";

export interface Metrics {
	objective: number;
	dies: Array<{ id: string; maxC: number; meanC: number; maxSurfaceC: number }>;
	maxDieC: number;
	maxDieSurfaceC: number;
	maxTopC: number;
	maxC: number;
	diamondMm3: number;
	diamondG: number;
	meanPhi: number;
	heatOutW: number;
	heatInW: number;
	cteUnderDiePpmK?: Record<string, number>;
}

export interface LayerDesign { kind: "layers"; layers: Array<{ index: number; thicknessMm: number; phi: number }> }
export interface PlacedInsert { dies: string[]; omitted?: false; x0Mm: number; x1Mm: number; y0Mm: number; y1Mm: number; cornerRadiusMm: number; depthMm: number; through: boolean; areaMm2: number; seamLengthMm: number; phi: number[]; layersMm?: number[] }
export interface InsertDesign {
	kind: "inserts";
	/** omitted: the optimum there is the base material, so no insert (no pocket, no seam). */
	inserts: Array<PlacedInsert | { dies: string[]; omitted: true }>;
}
const placed = (d: InsertDesign) => d.inserts.filter((i): i is PlacedInsert => !i.omitted);
export interface FreeDesign { kind: "free"; phiMin: number; phiMax: number }

export interface ResultEntry {
	metrics: Metrics;
	note?: string;
	design?: LayerDesign | InsertDesign | FreeDesign;
	grades?: number[];
	stopped?: boolean;
	acceptance?: { status: "passed" | "diagnostic" | "reference"; problems: string[]; geometricFillerMm3?: number };
}

export interface SpreaderResult {
	schemaVersion: 1;
	mode: "layers" | "inserts" | "layeredInserts" | "free";
	objective: "peak" | "mean";
	referenceC: number;
	budgetMm3: number | null;
	plateMm3: number;
	grid: { cells: number; nx: number; ny: number; nz: number; minCellMm: number; maxCellMm: number; dzMm: number[] };
	results: Record<string, ResultEntry | { skipped: string }>;
	history: Array<{ label: string; iteration: number; objective: number; feasible: boolean; budgetUse: number | null }>;
	solves: number;
	seconds: number;
}

export interface FigureMaps {
	xe: number[]; ye: number[]; ze: number[];
	dies: Array<{ id: string; boxMm: number[] }>;
	topT: Record<string, number[][]>;
	topPhi: Record<string, number[][]>;
	section: { yMm: number; j: number; phi: Record<string, number[][]>; T: Record<string, number[][]> };
}

const LABEL: Record<string, string> = { base: "base plate (matrix only)", uniform: "same filler, spread evenly", max: "φmax everywhere (no budget)", design: "optimised design", freeBound: "ideal free grading (bound)", constantGradient: "constant-|∇T| rule" };

const entry = (r: SpreaderResult, k: string) => {
	const e = r.results[k];
	return e && "metrics" in e ? e : undefined;
};

export function summaryText(r: SpreaderResult, law: Law, assumptions: string[] = []): string[] {
	const d = entry(r, "design");
	const lines: string[] = [];
	const rows = ["base", "uniform", "design", "freeBound", "constantGradient", "max"].map((k) => [k, entry(r, k)] as const).filter((x): x is readonly [string, ResultEntry] => !!x[1]);
	lines.push(`Process: ${r.mode}; goal: ${r.objective === "peak" ? "coolest hottest die surface" : "coolest power-weighted die temperature"}; filler budget ${r.budgetMm3 ? `${r.budgetMm3.toFixed(1)} mm³ (mean φ ${(r.budgetMm3 / r.plateMm3).toFixed(3)})` : "none"}; ${r.grid.cells.toLocaleString("en")} cells, ${r.solves} solves, ${r.seconds.toFixed(0)} s.`);
	lines.push("Hottest die surface (°C) | filler mm³ | design");
	for (const [k, e] of rows) lines.push(`${e.metrics.maxDieSurfaceC.toFixed(2)} | ${e.metrics.diamondMm3.toFixed(1)} | ${LABEL[k] ?? k}`);
	const skipped = r.results.uniform && "skipped" in r.results.uniform ? r.results.uniform.skipped : undefined;
	if (skipped) lines.push(`Uniform plate: ${skipped}`);
	if (d) {
		const u = entry(r, "uniform"), base = entry(r, "base"), free = entry(r, "freeBound"), max = entry(r, "max");
		const dt = d.metrics.maxDieSurfaceC;
		if (u) {
			const saving = u.metrics.maxDieSurfaceC - dt;
			const uniform = Math.abs(u.metrics.diamondMm3 - d.metrics.diamondMm3) <= 1e-3 * Math.max(1, u.metrics.diamondMm3) ? "the same filler spread evenly" : "the uniform plate at the full budget";
			lines.push(`The design runs ${Math.abs(saving).toFixed(2)} K ${saving >= 0 ? "cooler" : "hotter"} than ${uniform}${base ? `; pure matrix ${base.metrics.maxDieSurfaceC.toFixed(2)} °C` : ""}.`);
		}
		if (free && r.mode !== "free") lines.push(free.acceptance?.status === "diagnostic"
			? `Free-grading comparison requires review: ${free.acceptance.problems.join(" ")}`
			: `Free-grading reference at this budget: ${free.metrics.maxDieSurfaceC.toFixed(2)} °C.`);
		if (max) {
			const left = dt - max.metrics.maxDieSurfaceC;
			lines.push(`φmax everywhere (${max.metrics.diamondMm3.toFixed(0)} mm³, ${(max.metrics.diamondMm3 / Math.max(d.metrics.diamondMm3, 1e-9)).toFixed(1)}× the filler) would reach ${max.metrics.maxDieSurfaceC.toFixed(2)} °C, ${left.toFixed(2)} K below the design.`);
		}
		if (d.stopped) lines.push("Stopped on request: this is the best design found so far, not a converged one.");
		if (d.acceptance?.status === "passed") lines.push(`Final process checks passed; geometric filler ${d.acceptance.geometricFillerMm3?.toFixed(2)} mm³.`);
		if (d.acceptance?.problems.length) lines.push("Design checks blocked manufacturing export.", ...d.acceptance.problems.map(problem => `- ${problem}`));
		lines.push(...designText(d, law));
		if (d.metrics.cteUnderDiePpmK) lines.push(`Spreader CTE under the dies (top layer, Turner estimate): ${Object.entries(d.metrics.cteUnderDiePpmK).map(([k, v]) => `${k} ${v.toFixed(1)} ppm/K`).join(", ")}.`);
		lines.push(`Per die: ${d.metrics.dies.map((x) => `${x.id} ${x.maxSurfaceC.toFixed(2)} °C`).join(", ")}. Energy balance: ${d.metrics.heatOutW.toFixed(3)} W out of ${d.metrics.heatInW.toFixed(3)} W in.`);
	}
	lines.push(...law.notes.slice(0, 2).map((n) => `Law: ${n}`));
	if (assumptions.length) lines.push("Assumptions:", ...assumptions.map((a) => `- ${a}`));
	lines.push("These are conduction-model numbers (steady state, isotropic composite, perfect contact between layers/inserts and the base except for the weld seam). verify_graded_spreader checks them with CalculiX on a refined mesh.");
	return lines;
}

export function designText(d: ResultEntry, law: Law): string[] {
	const des = d.design;
	if (!des) return [];
	if (des.kind === "layers") {
		return ["Layer stack (top = die side):", ...des.layers.map((l) => `  ${l.index + 1}. ${l.thicknessMm.toFixed(3)} mm, φ ${l.phi.toFixed(3)} (k ${lawAt(law, l.phi).toFixed(0)} W/(m·K), CTE ${lawAt(law, l.phi, "cte").toFixed(1)} ppm/K), powder ${(100 * massFraction(law.input.matrix, law.input.filler, l.phi)).toFixed(1)} wt% filler`)];
	}
	if (des.kind === "inserts") {
		const omitted = des.inserts.filter((i) => i.omitted).map((i) => i.dies.join("+"));
		return [`Inserts (${placed(des).length}), laser-welded into the base plate:`, ...placed(des).map((i, n) =>
			`  ${n + 1}. under ${i.dies.join("+")}: x ${i.x0Mm.toFixed(2)}–${i.x1Mm.toFixed(2)}, y ${i.y0Mm.toFixed(2)}–${i.y1Mm.toFixed(2)} mm (${(i.x1Mm - i.x0Mm).toFixed(2)} × ${(i.y1Mm - i.y0Mm).toFixed(2)}, corner r ${i.cornerRadiusMm.toFixed(2)}), ${i.through ? "through" : `${i.depthMm.toFixed(2)} mm deep`}, ` +
			(i.layersMm ? `layers ${i.layersMm.map((t, k) => `${t} mm φ ${i.phi[k].toFixed(2)}`).join(" / ")}` : `φ ${i.phi[0].toFixed(3)} (k ${lawAt(law, i.phi[0]).toFixed(0)} W/(m·K), ${(100 * massFraction(law.input.matrix, law.input.filler, i.phi[0])).toFixed(1)} wt% filler)`) +
			`; weld seam ${i.seamLengthMm.toFixed(1)} mm`),
		...(omitted.length ? [`  The optimiser left ${omitted.join(", ")} in the base material.`] : [])];
	}
	return [`Free grading: φ ${des.phiMin.toFixed(3)}–${des.phiMax.toFixed(3)} cell by cell (a bound, not a part).`];
}

/** Layer stack or inserts as CSV rows (for the process sheet). */
export function recipeCsv(d: ResultEntry, law: Law): string | undefined {
	const des = d.design;
	const wt = (phi: number) => (100 * massFraction(law.input.matrix, law.input.filler, phi)).toFixed(2);
	if (des?.kind === "layers") return ["layer,thickness_mm,phi,filler_wt_pct,k_W_mK,cte_ppm_K", ...des.layers.map((l) => `${l.index + 1},${l.thicknessMm},${l.phi.toFixed(4)},${wt(l.phi)},${lawAt(law, l.phi).toFixed(1)},${lawAt(law, l.phi, "cte").toFixed(2)}`)].join("\n") + "\n";
	if (des?.kind === "inserts") {
		const rows = ["insert,dies,x0_mm,x1_mm,y0_mm,y1_mm,corner_r_mm,depth_mm,layer,layer_thickness_mm,phi,filler_wt_pct,k_W_mK,seam_length_mm"];
		placed(des).forEach((i, n) => {
			const layers = i.layersMm ?? [i.depthMm];
			layers.forEach((t, k) => rows.push(`${n + 1},${i.dies.join("+")},${i.x0Mm.toFixed(3)},${i.x1Mm.toFixed(3)},${i.y0Mm.toFixed(3)},${i.y1Mm.toFixed(3)},${i.cornerRadiusMm.toFixed(3)},${i.depthMm.toFixed(3)},${k + 1},${t.toFixed(3)},${i.phi[k].toFixed(4)},${wt(i.phi[k])},${lawAt(law, i.phi[k]).toFixed(1)},${i.seamLengthMm.toFixed(2)}`));
		});
		return rows.join("\n") + "\n";
	}
	return undefined;
}

/** Rounded-rectangle outline as polyline vertices with bulges (DXF LWPOLYLINE arcs), counter-clockwise. */
export function roundedRect(x0: number, y0: number, x1: number, y1: number, r: number): Array<[number, number, number]> {
	r = Math.max(0, Math.min(r, (x1 - x0) / 2, (y1 - y0) / 2));
	if (r === 0) return [[x0, y0, 0], [x1, y0, 0], [x1, y1, 0], [x0, y1, 0]];
	const b = Math.tan(Math.PI / 8); // bulge of a 90° arc
	return [[x0 + r, y0, 0], [x1 - r, y0, b], [x1, y0 + r, 0], [x1, y1 - r, b], [x1 - r, y1, 0], [x0 + r, y1, b], [x0, y1 - r, 0], [x0, y0 + r, b]];
}

/** DXF (R12-compatible entities, mm) of the plate outline, insert pockets and dies, one layer each. */
export function insertsDxf(des: InsertDesign, plate: { lengthMm: number; widthMm: number }, dies: Array<{ id: string; boxMm: number[] }>): string {
	const out: string[] = ["0", "SECTION", "2", "HEADER", "9", "$INSUNITS", "70", "4", "0", "ENDSEC", "0", "SECTION", "2", "ENTITIES"];
	const poly = (layer: string, pts: Array<[number, number, number]>) => {
		out.push("0", "LWPOLYLINE", "8", layer, "90", String(pts.length), "70", "1");
		for (const [x, y, bulge] of pts) { out.push("10", x.toFixed(4), "20", y.toFixed(4)); if (bulge) out.push("42", bulge.toFixed(8)); }
	};
	poly("PLATE", [[0, 0, 0], [plate.lengthMm, 0, 0], [plate.lengthMm, plate.widthMm, 0], [0, plate.widthMm, 0]]);
	placed(des).forEach((i) => poly(i.through ? "INSERT_THROUGH" : `INSERT_DEPTH_${i.depthMm.toFixed(2)}`, roundedRect(i.x0Mm, i.y0Mm, i.x1Mm, i.y1Mm, i.cornerRadiusMm)));
	for (const d of dies) poly("DIE", [[d.boxMm[0], d.boxMm[1], 0], [d.boxMm[2], d.boxMm[1], 0], [d.boxMm[2], d.boxMm[3], 0], [d.boxMm[0], d.boxMm[3], 0]]);
	out.push("0", "ENDSEC", "0", "EOF");
	return out.join("\n") + "\n";
}

// ------------------------------------------------------------------ figures

type Grid2 = { xe: number[]; ye: number[]; values: number[][] };

function drawMap(ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>, g: Grid2, box: { x: number; y: number; w: number; h: number }, lo: number, hi: number, stops: Stops, flipY = true) {
	const sx = box.w / (g.xe.at(-1)! - g.xe[0]);
	const sy = box.h / (g.ye.at(-1)! - g.ye[0]);
	for (let j = 0; j < g.values.length; j++) {
		for (let i = 0; i < g.values[j].length; i++) {
			const [r, gg, b] = thermalColor(g.values[j][i], lo, hi, stops);
			ctx.fillStyle = `rgb(${Math.round(255 * r)},${Math.round(255 * gg)},${Math.round(255 * b)})`;
			const x = box.x + (g.xe[i] - g.xe[0]) * sx;
			const yTop = flipY ? box.y + box.h - (g.ye[j + 1] - g.ye[0]) * sy : box.y + (g.ye[j] - g.ye[0]) * sy;
			ctx.fillRect(x, yTop, (g.xe[i + 1] - g.xe[i]) * sx + 1, (g.ye[j + 1] - g.ye[j]) * sy + 1);
		}
	}
	ctx.strokeStyle = "#444"; ctx.lineWidth = 1; ctx.strokeRect(box.x, box.y, box.w, box.h);
	return { sx, sy };
}

function legend(ctx: ReturnType<ReturnType<typeof createCanvas>["getContext"]>, x: number, y: number, h: number, lo: number, hi: number, stops: Stops, unit: string) {
	for (let k = 0; k < h; k++) {
		const [r, g, b] = thermalColor(hi - ((hi - lo) * k) / h, lo, hi, stops);
		ctx.fillStyle = `rgb(${Math.round(255 * r)},${Math.round(255 * g)},${Math.round(255 * b)})`;
		ctx.fillRect(x, y + k, 16, 1.5);
	}
	ctx.strokeStyle = "#444"; ctx.strokeRect(x, y, 16, h);
	ctx.fillStyle = "#222"; ctx.font = "13px sans-serif";
	for (const t of niceTicks(lo, hi, 5)) ctx.fillText(`${Number(t.toPrecision(4))}`, x + 22, y + h - ((t - lo) / (hi - lo || 1)) * h + 4);
	ctx.fillText(unit, x, y - 8);
}

/** Die-side temperature maps (base, uniform, design[, free bound]) on one colour scale, with the dies outlined. */
export function temperatureFigure(m: FigureMaps, labels: string[] = ["base", "uniform", "design", "freeBound"], hottestSurfaceC: Record<string, number> = {}): Buffer {
	const shown = labels.filter((l) => m.topT[l]);
	const W = 330 * shown.length + 90, H = 400;
	const canvas = createCanvas(W, H);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
	const all = shown.flatMap((l) => m.topT[l].flat());
	const lo = Math.min(...all), hi = Math.max(...all);
	const stops = COLORMAPS.inferno.stops;
	const aspect = (m.ye.at(-1)! - m.ye[0]) / (m.xe.at(-1)! - m.xe[0]);
	const w = 300, h = Math.min(300, w * aspect);
	shown.forEach((l, n) => {
		const box = { x: 15 + 330 * n, y: 50, w, h };
		const { sx, sy } = drawMap(ctx, { xe: m.xe, ye: m.ye, values: m.topT[l] }, box, lo, hi, stops);
		ctx.strokeStyle = "#39f"; ctx.lineWidth = 1.5;
		for (const d of m.dies) ctx.strokeRect(box.x + d.boxMm[0] * sx, box.y + box.h - d.boxMm[3] * sy, (d.boxMm[2] - d.boxMm[0]) * sx, (d.boxMm[3] - d.boxMm[1]) * sy);
		ctx.fillStyle = "#222"; ctx.font = "15px sans-serif";
		ctx.fillText(LABEL[l] ?? l, box.x, 30);
		ctx.font = "13px sans-serif";
		const surf = hottestSurfaceC[l];
		ctx.fillText(surf !== undefined ? `hottest die surface ${surf.toFixed(1)} °C` : `top-layer cells up to ${Math.max(...m.topT[l].flat()).toFixed(1)} °C`, box.x, box.y + box.h + 22);
	});
	legend(ctx, W - 70, 60, 260, lo, hi, stops, "°C");
	ctx.fillStyle = "#555"; ctx.font = "12px sans-serif";
	ctx.fillText("Maps: centres of the top-layer cells (the die surface is slightly hotter); dies outlined.", 15, box0Bottom(m, w) + 50);
	return canvas.toBuffer("image/png");
}

const box0Bottom = (m: FigureMaps, w: number) => 50 + Math.min(300, w * ((m.ye.at(-1)! - m.ye[0]) / (m.xe.at(-1)! - m.xe[0])));

/** Filler fraction at the die side (plan) and in the section through the hottest die. */
export function fillerFigure(m: FigureMaps, label = "design", phiMax = 0.7): Buffer {
	const W = 1000, H = 470;
	const canvas = createCanvas(W, H);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
	const stops = COLORMAPS.viridis.stops;
	const plan = m.topPhi[label];
	const sec = m.section.phi[label];
	const aspect = (m.ye.at(-1)! - m.ye[0]) / (m.xe.at(-1)! - m.xe[0]);
	const planBox = { x: 15, y: 50, w: 340, h: Math.min(340, 340 * aspect) };
	ctx.fillStyle = "#222"; ctx.font = "15px sans-serif";
	if (plan) {
		const { sx, sy } = drawMap(ctx, { xe: m.xe, ye: m.ye, values: plan }, planBox, 0, phiMax, stops);
		ctx.fillStyle = "#222"; ctx.fillText(`${LABEL[label] ?? label}: filler φ at the die side`, 15, 30);
		ctx.strokeStyle = "#f33"; ctx.lineWidth = 1.5;
		for (const d of m.dies) ctx.strokeRect(planBox.x + d.boxMm[0] * sx, planBox.y + planBox.h - d.boxMm[3] * sy, (d.boxMm[2] - d.boxMm[0]) * sx, (d.boxMm[3] - d.boxMm[1]) * sy);
		ctx.strokeStyle = "#fff"; ctx.setLineDash([5, 4]);
		const yl = planBox.y + planBox.h - m.section.yMm * sy;
		ctx.beginPath(); ctx.moveTo(planBox.x, yl); ctx.lineTo(planBox.x + planBox.w, yl); ctx.stroke(); ctx.setLineDash([]);
	}
	if (sec) {
		const t = m.ze.at(-1)! - m.ze[0], L = m.xe.at(-1)! - m.xe[0];
		const exaggerate = Math.max(1, Math.min(8, (0.35 * 540) / (540 * (t / L))));
		const box = { x: 400, y: 80, w: 540, h: Math.min(300, 540 * (t / L) * exaggerate) };
		drawMap(ctx, { xe: m.xe, ye: m.ze, values: sec }, box, 0, phiMax, stops);
		ctx.fillStyle = "#222";
		ctx.fillText(`Section at y = ${m.section.yMm.toFixed(2)} mm (thickness ×${exaggerate.toFixed(1)}; top = die side)`, 400, 60);
	}
	legend(ctx, W - 50, 80, 260, 0, phiMax, stops, "φ");
	return canvas.toBuffer("image/png");
}

export function historyFigure(r: SpreaderResult): Buffer {
	const W = 800, H = 360;
	const canvas = createCanvas(W, H);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
	const rows = r.history;
	if (!rows.length) return canvas.toBuffer("image/png");
	const ys = rows.map((h) => h.objective);
	const lo = Math.min(...ys), hi = Math.max(...ys);
	const box = { x: 70, y: 30, w: W - 100, h: H - 80 };
	ctx.strokeStyle = "#444"; ctx.strokeRect(box.x, box.y, box.w, box.h);
	const colors: Record<string, string> = { layers: "#1f77b4", inserts: "#d62728", layeredInserts: "#9467bd", free: "#2ca02c", grades: "#ff7f0e" };
	let prev: { x: number; y: number; label: string } | undefined;
	rows.forEach((h, i) => {
		const x = box.x + (i / Math.max(1, rows.length - 1)) * box.w;
		const y = box.y + box.h - ((h.objective - lo) / (hi - lo || 1)) * box.h;
		ctx.fillStyle = colors[h.label] ?? "#333";
		ctx.fillRect(x - 2, y - 2, 4, 4);
		if (prev && prev.label === h.label) { ctx.strokeStyle = colors[h.label] ?? "#333"; ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(x, y); ctx.stroke(); }
		prev = { x, y, label: h.label };
	});
	ctx.fillStyle = "#222"; ctx.font = "13px sans-serif";
	for (const t of niceTicks(lo, hi, 5)) ctx.fillText(`${Number(t.toPrecision(4))}`, 10, box.y + box.h - ((t - lo) / (hi - lo || 1)) * box.h + 4);
	ctx.fillText("Objective (°C, smooth maximum of the die-side cells) per iteration", box.x, 20);
	let lx = box.x;
	for (const l of [...new Set(rows.map((h) => h.label))]) { ctx.fillStyle = colors[l] ?? "#333"; ctx.fillText(l, lx, H - 15); lx += 120; }
	return canvas.toBuffer("image/png");
}
