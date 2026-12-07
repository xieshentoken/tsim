/**
 * Structured hexahedral meshes for CalculiX: quadratic 20-node bricks (C3D20R) on a grid whose
 * planes run through every edge of every part, so each grid cell belongs to one part (or is
 * empty) and parts share nodes where they touch (bonded). Thin layers get at least two elements
 * through their thickness; the central interval of x and y is split evenly so the model has a
 * node on its centre line (cover-top centre, support points).
 *
 * Deterministic: the same spec gives the same mesh, so results can be read back later without
 * storing the mesh. Coordinates in mm; the input deck converts to metres.
 */
import type { LayeredStack, LidStack, SimulationSpec } from "../../spec/schema.ts";
import { lidLayout } from "../../spec/lidstack.ts";
import { UnsupportedError, meshFactor, refinedCellSizeMm } from "../templates/blockmesh.ts";

export type Face = 1 | 2 | 3 | 4 | 5 | 6;

/** C3D20 face numbers: S1 z−, S2 z+, S3 y−, S4 x+, S5 y+, S6 x−. */
export const FACE_DIR: Record<Face, [number, number, number]> = { 1: [0, 0, -1], 2: [0, 0, 1], 3: [0, -1, 0], 4: [1, 0, 0], 5: [0, 1, 0], 6: [-1, 0, 0] };

/** Corner and mid-side nodes of each face, in element node positions (0-based). */
export const FACE_NODES: Record<Face, { corners: number[]; mids: number[] }> = {
	1: { corners: [0, 1, 2, 3], mids: [8, 9, 10, 11] },
	2: { corners: [4, 5, 6, 7], mids: [12, 13, 14, 15] },
	3: { corners: [0, 1, 5, 4], mids: [8, 17, 12, 16] },
	4: { corners: [1, 2, 6, 5], mids: [9, 18, 13, 17] },
	5: { corners: [2, 3, 7, 6], mids: [10, 19, 14, 18] },
	6: { corners: [3, 0, 4, 7], mids: [11, 16, 15, 19] },
};

export interface ExteriorFace {
	elem: number;
	face: Face;
	group: string;
	areaMm2: number;
}

export interface HexMesh {
	parts: string[];
	/** Node coordinates (mm), node id n at index 3(n−1). */
	nodes: Float64Array;
	/** 20 node ids per element; element id e at index 20(e−1). */
	elements: Int32Array;
	/** Part index per element (0-based element index). */
	elementPart: Uint16Array;
	/** Element grid indices (i, j, k) per element. */
	cells: Int32Array;
	/** Corner planes per axis, mm. */
	x: number[];
	y: number[];
	z: number[];
	/** Node id at doubled-lattice position (2i, 2j, 2k for corners), 0 if none. */
	nodeAt(I: number, J: number, K: number): number;
	/** Element id at grid cell, 0 if empty. */
	elementAt(i: number, j: number, k: number): number;
	exterior: ExteriorFace[];
	/** Elements through the thickness of each z interval, and the interval's part names. */
	layers: Array<{ z0: number; z1: number; n: number; parts: string[] }>;
	maxAspectRatio: Record<string, number>;
}

interface Axis {
	/** Breakpoints (mm), sorted. */
	breaks: number[];
	/** Divisions per interval. */
	n: number[];
}

const unique = (v: number[]) => [...new Set(v.map((x) => Number(x.toFixed(9))))].sort((a, b) => a - b);

/** Divisions per interval for target size h, at least `min`, even for the interval holding 0. */
function axis(breaks: number[], h: number, min: number): Axis {
	const b = unique(breaks);
	const n = b.slice(1).map((v, i) => {
		let k = Math.max(min, Math.ceil((v - b[i]) / h - 1e-9));
		if (b[i] < 0 && v > 0 && k % 2 === 1) k++;
		return k;
	});
	return { breaks: b, n };
}

const planes = (a: Axis) => {
	const out = [a.breaks[0]];
	a.n.forEach((k, i) => {
		for (let s = 1; s <= k; s++) out.push(a.breaks[i] + ((a.breaks[i + 1] - a.breaks[i]) * s) / k);
	});
	return out;
};

/**
 * Builds the mesh. `partAt(x, y, z)` names the part containing a cell centre (undefined: empty);
 * `group(face, centre)` names an outer face for boundary conditions.
 */
export function buildHexMesh(
	parts: string[],
	ax: Axis,
	ay: Axis,
	az: Axis,
	partAt: (x: number, y: number, z: number) => string | undefined,
	group: (dir: [number, number, number], c: [number, number, number], part: string) => string,
): HexMesh {
	const x = planes(ax);
	const y = planes(ay);
	const z = planes(az);
	const [nx, ny, nz] = [x.length - 1, y.length - 1, z.length - 1];
	const partIndex = new Map(parts.map((p, i) => [p, i]));
	const cellPart = new Int16Array(nx * ny * nz).fill(-1);
	const cid = (i: number, j: number, k: number) => i + nx * (j + ny * k);
	for (let k = 0; k < nz; k++)
		for (let j = 0; j < ny; j++)
			for (let i = 0; i < nx; i++) {
				const p = partAt((x[i] + x[i + 1]) / 2, (y[j] + y[j + 1]) / 2, (z[k] + z[k + 1]) / 2);
				if (p !== undefined) cellPart[cid(i, j, k)] = partIndex.get(p)!;
			}

	// Nodes on the doubled lattice: corners at even indices, mid-sides with exactly one odd index.
	const X2 = (I: number, a: number[]) => (I % 2 === 0 ? a[I / 2] : (a[(I - 1) / 2] + a[(I + 1) / 2]) / 2);
	const NY2 = 2 * ny + 1;
	const NZ2 = 2 * nz + 1;
	const key = (I: number, J: number, K: number) => (I * NY2 + J) * NZ2 + K;
	const ids = new Map<number, number>();
	const coords: number[] = [];
	const node = (I: number, J: number, K: number) => {
		const kk = key(I, J, K);
		let id = ids.get(kk);
		if (id === undefined) {
			id = coords.length / 3 + 1;
			ids.set(kk, id);
			coords.push(X2(I, x), X2(J, y), X2(K, z));
		}
		return id;
	};
	// Element node offsets on the doubled lattice, C3D20 order.
	const OFF: Array<[number, number, number]> = [
		[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0], [0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2],
		[1, 0, 0], [2, 1, 0], [1, 2, 0], [0, 1, 0], [1, 0, 2], [2, 1, 2], [1, 2, 2], [0, 1, 2],
		[0, 0, 1], [2, 0, 1], [2, 2, 1], [0, 2, 1],
	];
	const elems: number[] = [];
	const elemPart: number[] = [];
	const elemCell: number[] = [];
	const elemId = new Int32Array(nx * ny * nz);
	for (let k = 0; k < nz; k++)
		for (let j = 0; j < ny; j++)
			for (let i = 0; i < nx; i++) {
				const p = cellPart[cid(i, j, k)];
				if (p < 0) continue;
				for (const [a, b, c] of OFF) elems.push(node(2 * i + a, 2 * j + b, 2 * k + c));
				elemPart.push(p);
				elemCell.push(i, j, k);
				elemId[cid(i, j, k)] = elemPart.length;
			}
	const elementAt = (i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? 0 : elemId[cid(i, j, k)]);

	const exterior: ExteriorFace[] = [];
	const aspect: Record<string, number> = {};
	for (let e = 0; e < elemPart.length; e++) {
		const [i, j, k] = [elemCell[3 * e], elemCell[3 * e + 1], elemCell[3 * e + 2]];
		const d = [x[i + 1] - x[i], y[j + 1] - y[j], z[k + 1] - z[k]];
		const part = parts[elemPart[e]];
		aspect[part] = Math.max(aspect[part] ?? 1, Math.max(...d) / Math.min(...d));
		for (const f of [1, 2, 3, 4, 5, 6] as Face[]) {
			const [di, dj, dk] = FACE_DIR[f];
			if (elementAt(i + di, j + dj, k + dk)) continue;
			const c: [number, number, number] = [
				di === 0 ? (x[i] + x[i + 1]) / 2 : di > 0 ? x[i + 1] : x[i],
				dj === 0 ? (y[j] + y[j + 1]) / 2 : dj > 0 ? y[j + 1] : y[j],
				dk === 0 ? (z[k] + z[k + 1]) / 2 : dk > 0 ? z[k + 1] : z[k],
			];
			const area = di !== 0 ? d[1] * d[2] : dj !== 0 ? d[0] * d[2] : d[0] * d[1];
			exterior.push({ elem: e + 1, face: f, group: group(FACE_DIR[f], c, part), areaMm2: area });
		}
	}

	const layers = az.breaks.slice(1).map((z1, i) => {
		const z0 = az.breaks[i];
		const present = new Set<string>();
		for (let e = 0; e < elemPart.length; e++) {
			const zc = (z[elemCell[3 * e + 2]] + z[elemCell[3 * e + 2] + 1]) / 2;
			if (zc > z0 && zc < z1) present.add(parts[elemPart[e]]);
		}
		return { z0, z1, n: az.n[i], parts: [...present] };
	});

	return {
		parts,
		nodes: Float64Array.from(coords),
		elements: Int32Array.from(elems),
		elementPart: Uint16Array.from(elemPart),
		cells: Int32Array.from(elemCell),
		x,
		y,
		z,
		nodeAt: (I, J, K) => ids.get(key(I, J, K)) ?? 0,
		elementAt,
		exterior,
		layers,
		maxAspectRatio: aspect,
	};
}

/** In-plane target size (mm): the cell-size override, else a fraction of the smallest footprint. */
function inPlaneSize(spec: SimulationSpec, smallest: number): number {
	if (spec.mesh.cellSizeMm) return refinedCellSizeMm(spec.mesh)!;
	return smallest / (16 * meshFactor(spec.mesh));
}

/** Elements through a layer: at least 2 (4 at fine), more if the layer is thick compared with h. */
const through = (t: number, h: number, spec: SimulationSpec, min = 2) => Math.max(min * (spec.mesh.resolution === "fine" ? 2 : 1), Math.ceil(t / h - 1e-9));

export function lidStackMesh(spec: SimulationSpec, g: LidStack): HexMesh {
	const h = inPlaneSize(spec, Math.min(g.die.xMm, g.die.yMm));
	const L = lidLayout(g);
	const ax = axis(L.xs, h, 1);
	const ay = axis(L.ys, h, 1);
	// Through the thickness: at least 2 elements per layer (3 in the cover plate), more if thick.
	const zb = [...new Set(L.zs.map((v) => Number(v.toFixed(9))))].sort((a, b) => a - b);
	const az: Axis = { breaks: zb, n: zb.slice(1).map((z1, i) => through(z1 - zb[i], h, spec, zb[i] >= L.zTim - 1e-9 ? 3 : 2)) };
	return buildHexMesh(
		L.parts.map(([id]) => id),
		ax,
		ay,
		az,
		L.partAt,
		(dir, c, part) => L.groupOf(part, dir, c),
	);
}

export function layeredStackMesh(spec: SimulationSpec, g: LayeredStack): HexMesh {
	const h = inPlaneSize(spec, Math.min(g.footprintMm.x, g.footprintMm.y));
	const ax = axis([-g.footprintMm.x / 2, g.footprintMm.x / 2], h, 2);
	const ay = axis([-g.footprintMm.y / 2, g.footprintMm.y / 2], h, 2);
	const breaks = [0];
	for (const l of g.layers) breaks.push(breaks.at(-1)! + l.thicknessMm);
	const az: Axis = { breaks, n: g.layers.map((l) => through(l.thicknessMm, h, spec)) };
	const top = breaks.at(-1)!;
	return buildHexMesh(
		g.layers.map((l) => l.id),
		ax,
		ay,
		az,
		(_x, _y, z) => g.layers[breaks.findIndex((b, i) => i > 0 && z < b) - 1]?.id,
		(dir, c) => (dir[2] < 0 && Math.abs(c[2]) < 1e-9 ? "bottom" : dir[2] > 0 && Math.abs(c[2] - top) < 1e-9 ? "top" : "sides"),
	);
}

export function hexMeshFor(spec: SimulationSpec): HexMesh {
	const g = spec.geometry;
	if (g.kind === "lidStack") return lidStackMesh(spec, g);
	if (g.kind === "layeredStack") return layeredStackMesh(spec, g);
	throw new UnsupportedError("CalculiX meshes lid stacks and layer stacks in this version.");
}
