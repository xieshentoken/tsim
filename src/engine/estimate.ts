/**
 * Solver runtime and memory heuristics from cell counts and measured or typical
 * speed. CAD, mesh generation and result processing are not included. Pure
 * functions (no Node APIs): the engine uses them for the mesh
 * options, and the mesh-choice card uses them to update a custom choice live.
 */

/** Solver speed from a calibration run or an explicitly labelled typical estimate. */
export interface Timing {
	/** Seconds per cell and iteration on one core. */
	fluid: number;
	solid: number;
	/** Speed-up with n processes over one, measured or modelled; [1] for serial only. */
	speedup: number[];
	/** Where the numbers come from, for the user. */
	source: string;
}

/** Iterations a steady CHT run typically needs before results settle (low, high). */
export function typicalIterations(hasFluid: boolean): [number, number] {
	return hasFluid ? [800, 3000] : [300, 1500];
}

export function speedupFor(timing: Timing, cores: number): number {
	return timing.speedup[Math.min(cores, timing.speedup.length) - 1] ?? 1;
}

export function secondsPerIteration(cells: { fluid: number; solid: number }, timing: Timing, cores: number): number {
	return (cells.fluid * timing.fluid + cells.solid * timing.solid) / speedupFor(timing, cores);
}

/** Solver wall-clock minutes for assumed typical iterations; not confidence bounds or a convergence guarantee. */
export function runtimeMinutes(cells: { fluid: number; solid: number }, timing: Timing, cores: number): [number, number] {
	const perIt = secondsPerIteration(cells, timing, cores);
	const [lo, hi] = typicalIterations(cells.fluid > 0);
	const round = (m: number) => Number(m.toPrecision(m < 10 ? 2 : 3));
	return [round((lo * perIt) / 60), round((hi * perIt) / 60)];
}

/** Solver memory, GB: about 2 kB per cell for chtMultiRegionSimpleFoam plus each process's own share. */
export function memoryGB(cells: number, cores: number): number {
	return Number((0.3 + 0.15 * Math.max(0, cores - 1) + cells * 2e-6).toFixed(2));
}

/** Processes worth using: no more than the fast cores, and at least ~30k cells each. */
export function recommendedCores(cells: number, performanceCores: number): number {
	return Math.max(1, Math.min(performanceCores, Math.floor(cells / 30_000)));
}

/**
 * Extruded mesh size for any cell size, from triangle counts measured at a few sizes:
 * cross-section triangles scale with 1/h² between the measured points.
 */
export interface ExtrudedModel {
	/** Cross-section faces at measured sizes; quads: recombined into quadrilaterals. */
	counts: Array<{ size: number; fluidTriangles: number; pinTriangles: number; quads?: boolean }>;
	baseVolume: number;
	/** Thickness of the parts below the floor, metres. */
	baseThickness: number;
	/** Cavity area in plan view, m²: the base is refined under it. */
	cavityArea?: number;
}

/** Tetrahedra of edge s fill s³/(6√2) each. */
const tetsIn = (volume: number, s: number) => volume / (s ** 3 / (6 * Math.SQRT2));

/**
 * Base tetrahedra: under the cavity the size grows linearly from h at the floor to S over a
 * transition thickness T (worker.py transition_thickness), elsewhere it is S.
 * ∫₀ᵀ dz / s(z)³ = T / (S − h) · (1/h² − 1/S²) / 2.
 */
export function baseTets(model: ExtrudedModel, h: number, S: number): number {
	const T = Math.min(model.baseThickness, Math.max(6 * h, Math.min(2 * S, model.baseThickness / 4)));
	const A = model.cavityArea ?? 0;
	const graded = S > h * 1.0001 ? (T / (S - h)) * 0.5 * (1 / h ** 2 - 1 / S ** 2) : T / h ** 3;
	return Math.round(6 * Math.SQRT2 * A * graded + tetsIn(Math.max(0, model.baseVolume - A * T), S));
}

export function extrudedEstimate(model: ExtrudedModel, sizeM: number, layers: number, quads = false) {
	const nearest = (list: ExtrudedModel["counts"]) => [...list].sort((a, b) => Math.abs(Math.log(a.size / sizeM)) - Math.abs(Math.log(b.size / sizeM)))[0];
	const triangles = model.counts.filter((c) => !c.quads);
	const quadCounts = model.counts.filter((c) => c.quads);
	// Quads are counted at one size; their ratio to triangles there carries over to other sizes.
	let ref = nearest(triangles.length > 0 ? triangles : model.counts);
	let shapeFactor = 1;
	if (quads) {
		const q = quadCounts[0];
		const t = q && triangles.find((c) => Math.abs(c.size / q.size - 1) < 1e-6);
		if (q && t) shapeFactor = (q.fluidTriangles + q.pinTriangles) / (t.fluidTriangles + t.pinTriangles);
		else if (q) ref = q;
		else shapeFactor = 0.5;
	}
	const scale = shapeFactor * (ref.size / sizeM) ** 2;
	const fluidTriangles = Math.round(ref.fluidTriangles * scale);
	const pinTriangles = Math.round(ref.pinTriangles * scale);
	const baseSize = Math.max(sizeM, Math.min(4 * sizeM, model.baseThickness / 3));
	const coolant = fluidTriangles * layers;
	const pins = pinTriangles * layers;
	const base = model.cavityArea !== undefined ? baseTets(model, sizeM, baseSize) : Math.round(2.2 * (fluidTriangles + pinTriangles) * (quads ? 2 : 1) + tetsIn(model.baseVolume, baseSize));
	return { coolant, pins, base, total: coolant + pins + base, baseSize };
}
