/**
 * The design request of the graded-spreader designer (tool design_graded_spreader) and its checks,
 * converted to the optimiser's problem file (src/engine/spreader/py/spreader.py). Lengths in mm.
 *
 * Processes (docs/graded-spreader.md §5):
 * - layers:          powder layering; one filler fraction per layer through the thickness.
 * - inserts:         a composite insert per die (or group) laser-welded into a base plate (φ = 0,
 *                    the matrix: copper); its outline, depth and grade are designed.
 * - layeredInserts:  as inserts, the insert itself powder-layered through its depth.
 * - free:            ideal grading cell by cell: the performance bound, not a manufacturable part.
 */
import { Type, type Static } from "typebox";
import { massFraction, type Law } from "./law.ts";

const Mm = (description: string) => Type.Number({ description });
const Rect = Type.Array(Type.Number(), { minItems: 4, maxItems: 4, description: "[x0, y0, x1, y1] in mm, plate corner at (0, 0)" });

export const DieInput = Type.Object({
	id: Type.String({ description: "Die name, e.g. 'gan1'" }),
	powerW: Type.Number({ exclusiveMinimum: 0 }),
	rectMm: Type.Optional(Rect),
	circleMm: Type.Optional(Type.Array(Type.Number(), { minItems: 3, maxItems: 3, description: "[cx, cy, r] in mm" })),
	hotspots: Type.Optional(Type.Array(Type.Object({
		xMm: Type.Number(), yMm: Type.Number(), sigmaMm: Type.Number({ exclusiveMinimum: 0, description: "Gaussian width" }),
		fraction: Type.Number({ exclusiveMinimum: 0, maximum: 1, description: "Share of the die's power in this hotspot" }),
	}), { maxItems: 20 })),
	powerMapFile: Type.Optional(Type.String({ description: "CSV in the project folder: relative power density over the die's bounding box; first row at the die's lower y edge, first column at its lower x edge" })),
	cteMaxPpmK: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Upper limit of the spreader's CTE under this die (mean over the footprint, top layer), e.g. die CTE + mismatch allowed" })),
});

export const CoolingInput = Type.Object({
	face: Type.Union([Type.Literal("bottom"), Type.Literal("top"), Type.Literal("sides")]),
	hWPerM2K: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Film coefficient (e.g. cold plate + TIM as 1/(R·A))" })),
	fixedTemperatureC: Type.Optional(Type.Number({ description: "Instead of h: the face (or rectangle) held at this temperature" })),
	ambientC: Type.Optional(Type.Number({ description: "Coolant or air temperature for h" })),
	rectMm: Type.Optional(Rect),
});

export const SpreaderInput = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 120, description: "Display name of the new graded-spreader run" }),
	plate: Type.Object({ lengthMm: Mm("Along x"), widthMm: Mm("Along y"), thicknessMm: Mm("Through z; the dies sit on the top face") }),
	dies: Type.Array(DieInput, { minItems: 1, maxItems: 24 }),
	cooling: Type.Array(CoolingInput, { minItems: 1, maxItems: 8 }),
	law: Type.String({ description: "Name of a material law saved with spreader_material_law" }),
	process: Type.Union([Type.Literal("layers"), Type.Literal("inserts"), Type.Literal("layeredInserts"), Type.Literal("free")]),
	budget: Type.Object({
		meanPhi: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 0.95, description: "Filler volume over the plate volume" })),
		fillerVolumeMm3: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
		fillerMassG: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	}, { description: "Exactly one: how much filler (diamond) the plate may hold" }),
	phiMax: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 0.95, description: "Highest makeable filler fraction; default the law's" })),
	phiMin: Type.Optional(Type.Number({ minimum: 0, description: "Lowest designable fraction (0: the matrix, copper)" })),
	grades: Type.Optional(Type.Array(Type.Number({ minimum: 0, maximum: 0.95 }), { maxItems: 12, description: "Powder grades available (filler fractions); compositions are rounded to these" })),
	layers: Type.Optional(Type.Object({
		thicknessesMm: Type.Array(Type.Number({ exclusiveMinimum: 0 }), { minItems: 1, maxItems: 10, description: "From the top (die side) down; must add up to the plate thickness" }),
		maxStep: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Largest change of φ between adjacent layers (cracking, CTE mismatch)" })),
	})),
	inserts: Type.Optional(Type.Object({
		cornerRadiusMm: Type.Optional(Type.Number({ minimum: 0, description: "Pocket corner radius (milling tool); default 1" })),
		dieMarginMm: Type.Optional(Type.Number({ minimum: 0, description: "Insert edge to die edge, at least; keeps the weld seam away from the die; default 0.5" })),
		edgeMarginMm: Type.Optional(Type.Number({ minimum: 0, description: "Insert to plate edge, at least; default 1" })),
		gapMm: Type.Optional(Type.Number({ minimum: 0, description: "Between neighbouring inserts (weld access); default 2" })),
		depth: Type.Optional(Type.Union([Type.Literal("through"), Type.Literal("optimize"), Type.Number({ exclusiveMinimum: 0 })], { description: "Insert depth from the top in mm, 'through' (default) or 'optimize'" })),
		minDepthMm: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
		seamWidthMm: Type.Optional(Type.Number({ minimum: 0, description: "Laser-weld fusion zone width along the outline; default 0.5" })),
		seamConductivityWPerMK: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Conductivity of the weld seam; default 300 (assumed: copper fusion zone with some porosity)" })),
		layersMm: Type.Optional(Type.Array(Type.Number({ exclusiveMinimum: 0 }), { maxItems: 8, description: "layeredInserts: the insert's layer thicknesses from the top; add up to the depth" })),
		groups: Type.Optional(Type.Array(Type.Array(Type.String()), { description: "Dies sharing one insert, e.g. [['a','b'],['c']]; default one insert per die" })),
	})),
	objective: Type.Optional(Type.Union([Type.Literal("peak"), Type.Literal("mean")], { description: "peak: hottest die surface (default); mean: power-weighted mean die temperature" })),
	resolution: Type.Optional(Type.Union([Type.Literal("coarse"), Type.Literal("medium"), Type.Literal("fine")])),
	compareFree: Type.Optional(Type.Boolean({ description: "Also compute the ideal free grading as a bound (default true)" })),
	maxIterations: Type.Optional(Type.Integer({ minimum: 5, maximum: 400 })),
});
export type SpreaderInput = Static<typeof SpreaderInput>;

const RES = { coarse: { die: 8, plate: 35 }, medium: { die: 12, plate: 50 }, fine: { die: 20, plate: 80 } } as const;

export interface PreparedProblem {
	problem: Record<string, unknown>;
	assumptions: string[];
}

function boxOf(d: SpreaderInput["dies"][number]): [number, number, number, number] | undefined {
	if (d.rectMm) return d.rectMm as [number, number, number, number];
	if (d.circleMm) { const [cx, cy, r] = d.circleMm; return [cx - r, cy - r, cx + r, cy + r]; }
	return undefined;
}

/** Problems with the request, as sentences the agent can act on; empty when it can run. */
export function checkInput(input: SpreaderInput, law: Law): string[] {
	const out: string[] = [];
	const { lengthMm: L, widthMm: W, thicknessMm: t } = input.plate;
	if (!(L > 0 && W > 0 && t > 0)) out.push("The plate needs positive length, width and thickness.");
	if (![L, W, t].every(v => Number.isFinite(v) && v <= 2000)) out.push("Each plate dimension must be finite and at most 2,000 mm.");
	if (t > Math.min(L, W)) out.push("The plate is thicker than it is wide: this designer is for spreader plates (thin in z).");
	const ids = new Set<string>();
	for (const d of input.dies) {
		if (ids.has(d.id)) out.push(`Die id '${d.id}' is used twice.`);
		ids.add(d.id);
		if (!!d.rectMm === !!d.circleMm) { out.push(`Die '${d.id}': give exactly one of rectMm or circleMm.`); continue; }
		const b = boxOf(d)!;
		if (!(b[2] > b[0] && b[3] > b[1])) out.push(`Die '${d.id}': the footprint has no area.`);
		if (b[0] < -1e-9 || b[1] < -1e-9 || b[2] > L + 1e-9 || b[3] > W + 1e-9) out.push(`Die '${d.id}': the footprint [${b.map((v) => v.toFixed(2)).join(", ")}] mm leaves the ${L} × ${W} mm plate.`);
		const hs = (d.hotspots ?? []).reduce((s, h) => s + h.fraction, 0);
		if (hs > 1 + 1e-9) out.push(`Die '${d.id}': hotspot fractions add up to ${hs.toFixed(2)} > 1.`);
		for (const h of d.hotspots ?? []) {
			const outside = d.circleMm
				? Math.hypot(h.xMm - d.circleMm[0], h.yMm - d.circleMm[1]) > d.circleMm[2]
				: h.xMm < b[0] || h.xMm > b[2] || h.yMm < b[1] || h.yMm > b[3];
			if (outside) out.push(`Die '${d.id}': hotspot at (${h.xMm}, ${h.yMm}) lies outside the die.`);
		}
		if (d.cteMaxPpmK !== undefined && input.process === "free") out.push(`Die '${d.id}': CTE limits apply to the process designs, not the free bound.`);
	}
	if (!input.cooling.length) out.push("Specify at least one cooled face.");
	const coolingBounds = (c: SpreaderInput["cooling"][number]) => c.rectMm ?? [0, 0, L, W];
	for (const [index, c] of input.cooling.entries()) {
		if ((c.hWPerM2K === undefined) === (c.fixedTemperatureC === undefined)) out.push(`Cooling on ${c.face}: give either hWPerM2K (with ambientC) or fixedTemperatureC.`);
		if (c.hWPerM2K !== undefined && c.ambientC === undefined) out.push(`Cooling on ${c.face}: hWPerM2K needs ambientC.`);
		if (c.rectMm && c.face === "sides") out.push("A cooling rectangle applies to the top or bottom face only.");
		const [x0, y0, x1, y1] = coolingBounds(c);
		if (!(x0 >= 0 && y0 >= 0 && x1 > x0 && y1 > y0 && x1 <= L && y1 <= W))
			out.push(`The cooling rectangle on ${c.face} must be within the plate and have positive area.`);
		if (input.cooling.slice(0, index).some(other => {
			if (other.face !== c.face) return false;
			const [a, b, z, w] = coolingBounds(other);
			return x0 < z && x1 > a && y0 < w && y1 > b;
		})) out.push(`Cooling regions on ${c.face} overlap.`);
	}
	const b = input.budget;
	const n = [b.meanPhi, b.fillerVolumeMm3, b.fillerMassG].filter((v) => v !== undefined).length;
	if (n !== 1) out.push("Give exactly one budget: meanPhi, fillerVolumeMm3 or fillerMassG.");
	const phiMax = input.phiMax ?? law.input.phiMax;
	const phiMin = input.phiMin ?? 0;
	if (phiMax > law.input.phiMax + 1e-9) out.push(`phiMax ${phiMax} is beyond the law's range (${law.input.phiMax}); rebuild the law with a larger phiMax.`);
	if (phiMin >= phiMax) out.push("phiMin must be below phiMax.");
	for (const g of input.grades ?? []) if (g < phiMin - 1e-9 || g > phiMax + 1e-9) out.push(`Grade ${g} is outside φ ${phiMin}–${phiMax}.`);
	if (input.process === "layers") {
		const th = input.layers?.thicknessesMm;
		if (!th) out.push("process 'layers' needs layers.thicknessesMm (from the top down).");
		else if (Math.abs(th.reduce((a, v) => a + v, 0) - t) > 1e-6) out.push(`The layers add up to ${th.reduce((a, v) => a + v, 0)} mm, not the plate's ${t} mm.`);
	}
	if (input.process === "inserts" || input.process === "layeredInserts") {
		const ins = input.inserts ?? {};
		const depth = ins.depth ?? "through";
		if (typeof depth === "number" && depth > t + 1e-9) out.push(`Insert depth ${depth} mm exceeds the plate thickness ${t} mm.`);
		if (input.process === "layeredInserts") {
			if (!ins.layersMm?.length) out.push("process 'layeredInserts' needs inserts.layersMm (insert layers from the top).");
			if (depth === "optimize") out.push("A layered insert needs a fixed depth (a number or 'through').");
			const d = depth === "through" ? t : typeof depth === "number" ? depth : NaN;
			if (ins.layersMm && Math.abs(ins.layersMm.reduce((a, v) => a + v, 0) - d) > 1e-6) out.push(`The insert layers add up to ${ins.layersMm.reduce((a, v) => a + v, 0)} mm, not the insert depth ${d} mm.`);
		}
		for (const g of ins.groups ?? []) for (const id of g) if (!ids.has(id)) out.push(`Insert group names an unknown die '${id}'.`);
		if (ins.groups && (ins.groups.some(group => !group.length) || ins.groups.flat().length !== input.dies.length || new Set(ins.groups.flat()).size !== input.dies.length))
			out.push("Each insert group must name at least one die; assign every die exactly once.");
	}
	return out;
}

export function readPowerMap(text: string, file: string): { nx: number; ny: number; values: number[] } {
	const rows = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split(/[,;\t ]+/).map(Number));
	if (!rows.length || rows.some((r) => r.length !== rows[0].length || r.some((v) => !Number.isFinite(v) || v < 0)))
		throw new Error(`${file}: need a rectangular table of non-negative numbers (no header).`);
	if (rows.length * rows[0].length > 200_000 || !rows.some(row => row.some(value => value > 0)))
		throw new Error(`${file}: use at most 200,000 values and include a positive power density.`);
	return { nx: rows[0].length, ny: rows.length, values: rows.flat() };
}

/** The optimiser's problem file, and the assumptions the defaults introduced (for the summary). */
export function prepareProblem(input: SpreaderInput, law: Law, readFile: (path: string) => string): PreparedProblem {
	const problems = checkInput(input, law);
	if (problems.length) throw new Error(problems.join("\n"));
	const assumptions: string[] = [];
	const t = input.plate.thicknessMm;
	const plateMm3 = input.plate.lengthMm * input.plate.widthMm * t;
	const b = input.budget;
	const filler = law.input.filler;
	let budget: Record<string, number>;
	if (b.meanPhi !== undefined) budget = { meanPhi: b.meanPhi };
	else if (b.fillerVolumeMm3 !== undefined) budget = { diamondVolumeMm3: b.fillerVolumeMm3 };
	else budget = { diamondVolumeMm3: (b.fillerMassG! / filler.densityKgM3) * 1e6 };
	const meanPhi = budget.meanPhi ?? budget.diamondVolumeMm3 / plateMm3;
	if (meanPhi > (input.phiMax ?? law.input.phiMax)) assumptions.push(`The budget (mean φ ${meanPhi.toFixed(3)}) exceeds the plate's capacity at φmax. The budget remains an upper limit.`);
	const dies = input.dies.map((d) => ({
		id: d.id, powerW: d.powerW,
		...(d.rectMm ? { rectMm: d.rectMm } : { circleMm: d.circleMm }),
		...(d.hotspots?.length ? { hotspots: d.hotspots } : {}),
		...(d.powerMapFile ? { map: readPowerMap(readFile(d.powerMapFile), d.powerMapFile) } : {}),
		...(d.cteMaxPpmK !== undefined ? { cteMaxPpmK: d.cteMaxPpmK } : {}),
	}));
	const cooling = input.cooling.map((c) => c.fixedTemperatureC !== undefined
		? { face: c.face, fixed: true, ambientC: c.fixedTemperatureC, ...(c.rectMm ? { rectMm: c.rectMm } : {}) }
		: { face: c.face, hWPerM2K: c.hWPerM2K, ambientC: c.ambientC, ...(c.rectMm ? { rectMm: c.rectMm } : {}) });
	const minDie = Math.min(...input.dies.map((d) => { const bx = boxOf(d)!; return Math.min(bx[2] - bx[0], bx[3] - bx[1]); }));
	const res = RES[input.resolution ?? "medium"];
	const fineMm = Math.max(0.05, Math.min(minDie / res.die, t / 4));
	const grid = { fineMm, coarseMm: Math.max(fineMm, Math.min(Math.max(input.plate.lengthMm, input.plate.widthMm) / res.plate, 2)), growth: 1.2, zMm: Math.min(fineMm, t / 8) };
	const ins = input.inserts ?? {};
	const inserts = {
		cornerRadiusMm: ins.cornerRadiusMm ?? 1.0, dieMarginMm: ins.dieMarginMm ?? 0.5, edgeMarginMm: ins.edgeMarginMm ?? 1.0, gapMm: ins.gapMm ?? 2.0,
		depth: ins.depth === undefined || ins.depth === "through" ? "through" : ins.depth === "optimize" ? "optimize" : { mm: ins.depth },
		minDepthMm: ins.minDepthMm ?? Math.min(0.3, t),
		seam: { widthMm: ins.seamWidthMm ?? 0.5, kWPerMK: ins.seamConductivityWPerMK ?? 300 },
		...(ins.layersMm ? { layersMm: ins.layersMm } : {}),
		...(ins.groups ? { groups: ins.groups } : {}),
	};
	if (input.process === "inserts" || input.process === "layeredInserts") {
		if (ins.cornerRadiusMm === undefined) assumptions.push("Pocket corner radius 1 mm (assumed milling tool).");
		if (ins.seamWidthMm === undefined || ins.seamConductivityWPerMK === undefined) assumptions.push(`Laser-weld seam ${inserts.seam.widthMm} mm wide with k = ${inserts.seam.kWPerMK} W/(m·K) (assumed: a copper fusion zone; welding through diamond-rich material would graphitise it, so the seam is meant to run in a copper-rich rim). Replace with measured values.`);
		if (ins.depth === undefined) assumptions.push("Inserts run through the plate thickness (depth 'through').");
		if (ins.dieMarginMm === undefined || ins.gapMm === undefined || ins.edgeMarginMm === undefined) assumptions.push(`Margins: insert ≥ ${inserts.dieMarginMm} mm beyond each die, ≥ ${inserts.edgeMarginMm} mm from the plate edge, ≥ ${inserts.gapMm} mm between inserts (assumed).`);
	}
	if (input.process === "layers" && input.layers?.maxStep === undefined) assumptions.push("No limit on the φ step between adjacent layers.");
	const problem: Record<string, unknown> = {
		plate: input.plate, sources: dies, cooling, law: law.table,
		phiMin: input.phiMin ?? 0, phiMax: input.phiMax ?? law.input.phiMax, basePhi: 0,
		fillerDensityKgM3: filler.densityKgM3,
		budget, mode: input.process, objective: input.objective ?? "peak", grid,
		...(input.layers ? { layers: { thicknessesMm: input.layers.thicknessesMm, maxStep: input.layers.maxStep ?? null } } : {}),
		inserts, ...(input.grades?.length ? { grades: input.grades } : {}),
		options: { compareFree: input.compareFree ?? true, maxIterations: input.maxIterations ?? (input.process === "free" ? 100 : 60) },
	};
	return { problem, assumptions };
}

/** Powder recipe of a layer or insert: filler mass fraction to weigh in. */
export function recipe(law: Law, phi: number) {
	return { phi, fillerMassFraction: massFraction(law.input.matrix, law.input.filler, phi) };
}
