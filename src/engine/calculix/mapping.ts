/**
 * OpenFOAM solid temperatures → CalculiX nodes (one-way coupling: the deformation follows the
 * temperatures, and is too small to change the heat transfer).
 *
 * foamToVTK writes each solid region's cells with the cell temperatures and OpenFOAM's
 * interpolation of them to the points; on a region's boundary it uses the face values, so
 * interface points carry the coupled interface temperature. Lid stacks and layer stacks are
 * axis-aligned box grids in both solvers, so a node is located by binary search on its part's
 * grid lines and interpolated trilinearly from the 8 corners of the box that holds it.
 *
 * The check compares, per part, OpenFOAM's volume-weighted mean (cell values) and its point
 * minimum and maximum with the same numbers from the mapped field.
 */
import type { LegacyVtk } from "../surfaces.ts";
import type { VerificationCheck } from "../types.ts";
import type { HexMesh } from "./mesh.ts";

export interface PartMapping {
	part: string;
	/** OpenFOAM: volume-weighted mean of the cell values, and the point extremes, °C. */
	foam: { mean: number; min: number; max: number };
	/** CalculiX: element-integrated mean of the mapped nodal values, and their extremes, °C. */
	mapped: { mean: number; min: number; max: number };
}

export interface MappingReport {
	parts: PartMapping[];
	/** Nodes outside every box of their part (should be 0); given the nearest point's value. */
	fallbackNodes: number;
	maxFallbackDistanceMm: number;
	/** Hottest minus coldest mapped temperature, K: the scale the differences are judged against. */
	spanK: number;
}

const KELVIN = 273.15;
const VTK_HEXAHEDRON = 12;

interface Lattice {
	xs: number[];
	ys: number[];
	zs: number[];
	/** Point temperature (°C) by lattice key. */
	T: Map<number, number>;
	/** Boxes that are cells of the region, keyed by their lower corner. */
	cells: Set<number>;
	points: Float64Array;
	pointT: Float64Array;
	foam: PartMapping["foam"];
}

const snap = (v: number) => Math.round(v * 1e6) / 1e6;

function lattice(vtk: LegacyVtk, region: string): Lattice {
	const Tp = vtk.pointData["T"];
	const Tc = vtk.cellData["T"];
	if (!Tp || !Tc) throw new Error(`No temperatures for '${region}' in the OpenFOAM results.`);
	const n = vtk.points.length / 3;
	const mm = Float64Array.from(vtk.points, (v) => snap(v * 1000));
	const axis = (k: number) => [...new Set(Array.from({ length: n }, (_, i) => mm[3 * i + k]))].sort((a, b) => a - b);
	const [xs, ys, zs] = [axis(0), axis(1), axis(2)];
	const ix = new Map(xs.map((v, i) => [v, i]));
	const iy = new Map(ys.map((v, i) => [v, i]));
	const iz = new Map(zs.map((v, i) => [v, i]));
	const key = (i: number, j: number, k: number) => (k * ys.length + j) * xs.length + i;
	const T = new Map<number, number>();
	const pointT = new Float64Array(n);
	let min = Infinity;
	let max = -Infinity;
	for (let p = 0; p < n; p++) {
		const t = Tp[p] - KELVIN;
		pointT[p] = t;
		T.set(key(ix.get(mm[3 * p])!, iy.get(mm[3 * p + 1])!, iz.get(mm[3 * p + 2])!), t);
		min = Math.min(min, t);
		max = Math.max(max, t);
	}
	const cells = new Set<number>();
	let volume = 0;
	let weighted = 0;
	vtk.cells.forEach((cell, c) => {
		if (vtk.cellTypes[c] !== VTK_HEXAHEDRON) throw new Error(`'${region}' has a cell that is not a box; temperatures can be mapped from box grids only in this version.`);
		const lo = [0, 1, 2].map((k) => Math.min(...cell.map((p) => mm[3 * p + k])));
		const hi = [0, 1, 2].map((k) => Math.max(...cell.map((p) => mm[3 * p + k])));
		cells.add(key(ix.get(lo[0])!, iy.get(lo[1])!, iz.get(lo[2])!));
		const v = (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
		volume += v;
		weighted += v * (Tc[c] - KELVIN);
	});
	return { xs, ys, zs, T, cells, points: mm, pointT, foam: { mean: weighted / volume, min, max } };
}

/** Interval indices whose closed range holds v (two when v sits on a grid line). */
function intervals(a: number[], v: number): number[] {
	const tol = 1e-6;
	if (v < a[0] - tol || v > a[a.length - 1] + tol) return [];
	let lo = 0;
	let hi = a.length - 1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (a[mid] <= v) lo = mid;
		else hi = mid;
	}
	const out = [lo];
	if (Math.abs(v - a[lo]) < tol && lo > 0) out.push(lo - 1);
	if (Math.abs(v - a[hi]) < tol && hi < a.length - 1) out.push(hi);
	return out.filter((i) => i >= 0 && i < a.length - 1);
}

function interpolate(l: Lattice, x: number, y: number, z: number): number | undefined {
	const key = (i: number, j: number, k: number) => (k * l.ys.length + j) * l.xs.length + i;
	for (const i of intervals(l.xs, x))
		for (const j of intervals(l.ys, y))
			for (const k of intervals(l.zs, z)) {
				if (!l.cells.has(key(i, j, k))) continue;
				const u = Math.min(1, Math.max(0, (x - l.xs[i]) / (l.xs[i + 1] - l.xs[i])));
				const v = Math.min(1, Math.max(0, (y - l.ys[j]) / (l.ys[j + 1] - l.ys[j])));
				const w = Math.min(1, Math.max(0, (z - l.zs[k]) / (l.zs[k + 1] - l.zs[k])));
				let t = 0;
				for (const [di, wi] of [[0, 1 - u], [1, u]])
					for (const [dj, wj] of [[0, 1 - v], [1, v]])
						for (const [dk, wk] of [[0, 1 - w], [1, w]]) t += wi * wj * wk * l.T.get(key(i + di, j + dj, k + dk))!;
				return t;
			}
	return undefined;
}

function nearest(l: Lattice, x: number, y: number, z: number): { T: number; d: number } {
	let best = { T: NaN, d: Infinity };
	for (let p = 0; p < l.pointT.length; p++) {
		const d = Math.hypot(l.points[3 * p] - x, l.points[3 * p + 1] - y, l.points[3 * p + 2] - z);
		if (d < best.d) best = { T: l.pointT[p], d };
	}
	return best;
}

/**
 * Temperatures (°C) at every CalculiX node. `regions` holds each part's OpenFOAM region output
 * (internal mesh), keyed by part id; nodes shared by parts take the mean of their parts' values.
 */
export function mapTemperatures(mesh: HexMesh, regions: Map<string, LegacyVtk>): { temperatures: Float64Array; report: MappingReport } {
	const lattices = mesh.parts.map((p) => {
		const vtk = regions.get(p);
		if (!vtk) throw new Error(`OpenFOAM has no region '${p}' to take temperatures from.`);
		return lattice(vtk, p);
	});
	const nNodes = mesh.nodes.length / 3;
	const sum = new Float64Array(nNodes);
	const count = new Uint8Array(nNodes);
	const done = new Map<number, Set<number>>();
	let fallbackNodes = 0;
	let maxFallback = 0;
	for (let e = 0; e < mesh.elementPart.length; e++) {
		const p = mesh.elementPart[e];
		for (let k = 0; k < 20; k++) {
			const node = mesh.elements[20 * e + k];
			const seen = done.get(node) ?? new Set<number>();
			if (seen.has(p)) continue;
			seen.add(p);
			done.set(node, seen);
			const [x, y, z] = [mesh.nodes[3 * (node - 1)], mesh.nodes[3 * (node - 1) + 1], mesh.nodes[3 * (node - 1) + 2]];
			let t = interpolate(lattices[p], x, y, z);
			if (t === undefined) {
				const n = nearest(lattices[p], x, y, z);
				fallbackNodes++;
				maxFallback = Math.max(maxFallback, n.d);
				t = n.T;
			}
			sum[node - 1] += t;
			count[node - 1]++;
		}
	}
	const temperatures = new Float64Array(nNodes);
	for (let n = 0; n < nNodes; n++) temperatures[n] = count[n] ? sum[n] / count[n] : NaN;

	// Element means of the 20-node serendipity field: corners weigh −1/8, mid-sides 1/6.
	const parts: PartMapping[] = mesh.parts.map((part, p) => {
		let volume = 0;
		let weighted = 0;
		let min = Infinity;
		let max = -Infinity;
		for (let e = 0; e < mesh.elementPart.length; e++) {
			if (mesh.elementPart[e] !== p) continue;
			const [i, j, k] = [mesh.cells[3 * e], mesh.cells[3 * e + 1], mesh.cells[3 * e + 2]];
			const v = (mesh.x[i + 1] - mesh.x[i]) * (mesh.y[j + 1] - mesh.y[j]) * (mesh.z[k + 1] - mesh.z[k]);
			let mean = 0;
			for (let q = 0; q < 20; q++) {
				const t = temperatures[mesh.elements[20 * e + q] - 1];
				mean += q < 8 ? -t / 8 : t / 6;
				min = Math.min(min, t);
				max = Math.max(max, t);
			}
			volume += v;
			weighted += v * mean;
		}
		return { part, foam: lattices[p].foam, mapped: { mean: weighted / volume, min, max } };
	});
	let lo = Infinity;
	let hi = -Infinity;
	for (const t of temperatures) if (Number.isFinite(t)) (lo = Math.min(lo, t)), (hi = Math.max(hi, t));
	return { temperatures, report: { parts, fallbackNodes, maxFallbackDistanceMm: maxFallback, spanK: hi - lo } };
}

const r4 = (x: number) => Number(x.toPrecision(4));

/**
 * Did the mapping keep each part's temperatures? Mean within 0.5 % of the temperature span (or
 * 0.02 K) passes, within 2 % is a warning; extremes are compared the same way.
 */
export function mappingCheck(report: MappingReport, referenceC: number): VerificationCheck {
	// The scale differences are judged on: the rise above the stress-free temperature, at least the span.
	const scale = Math.max(report.spanK, ...report.parts.map((p) => Math.abs(p.foam.max - referenceC)), 1e-9);
	let worst = 0;
	const rows = report.parts.map((p) => {
		const d = Math.max(Math.abs(p.mapped.mean - p.foam.mean), Math.abs(p.mapped.max - p.foam.max), Math.abs(p.mapped.min - p.foam.min));
		worst = Math.max(worst, d <= 0.02 ? 0 : d / scale);
		return `${p.part}: mean ${r4(p.foam.mean)} → ${r4(p.mapped.mean)} °C, ${r4(p.foam.min)}–${r4(p.foam.max)} → ${r4(p.mapped.min)}–${r4(p.mapped.max)} °C`;
	});
	const status = report.fallbackNodes > 0 || worst > 0.02 ? "fail" : worst > 0.005 ? "warning" : "pass";
	return {
		name: "Temperatures carried over to the stress mesh",
		status,
		detail:
			`OpenFOAM → CalculiX per part (volume mean, range): ${rows.join("; ")}. Largest difference ${r4(100 * worst)} % of the ${r4(scale)} K scale (pass ≤ 0.5 %, fail > 2 %).` +
			(report.fallbackNodes > 0 ? ` ${report.fallbackNodes} nodes lay outside their part in the OpenFOAM mesh (up to ${r4(report.maxFallbackDistanceMm)} mm) and took the nearest value.` : ""),
	};
}
