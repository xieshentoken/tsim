/**
 * Unstructured meshes for CalculiX, built from OpenFOAM's own solid cells (CAD parts in coupled
 * runs). Each region's tetrahedra, prisms and hexahedra (as foamToVTK writes them) become
 * quadratic elements (C3D10, C3D15, C3D20R) with a node in the middle of every edge; regions
 * share their corner points where they touch, so the parts are bonded. The temperatures carry
 * over without interpolation: corners take OpenFOAM's point values, mid-edge nodes the mean of
 * their two corners (the same linear field along the edge).
 *
 * Coordinates in mm; node ids are 1-based.
 */
import type { LegacyVtk } from "../surfaces.ts";

export type ElementType = "C3D10" | "C3D15" | "C3D20R";

export interface FeMesh {
	parts: string[];
	/** Node coordinates (mm), node n at 3(n−1). Corner nodes come first (1..corners). */
	nodes: Float64Array;
	corners: number;
	/** Per element: type code (0 C3D10, 1 C3D15, 2 C3D20R), part, offset into `connectivity`. */
	types: Uint8Array;
	elementPart: Uint16Array;
	offsets: Int32Array;
	connectivity: Int32Array;
	/** Element faces on the outside of the assembly, as corner node ids (counter-clockwise seen from outside). */
	exterior: Array<{ elem: number; corners: number[] }>;
}

export const TYPES: ElementType[] = ["C3D10", "C3D15", "C3D20R"];
const NODES_PER = [10, 15, 20];

const VTK = { tet: 10, hex: 12, wedge: 13, pyramid: 14 } as const;

/** Mid-edge nodes in CalculiX (Abaqus) order, as pairs of corner positions (0-based). */
const EDGES: Record<number, Array<[number, number]>> = {
	0: [[0, 1], [1, 2], [2, 0], [0, 3], [1, 3], [2, 3]],
	1: [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5], [5, 3], [0, 3], [1, 4], [2, 5]],
	2: [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]],
};

/** Corner faces per element type, outward when the element is positively oriented. */
const FACES: Record<number, number[][]> = {
	0: [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]],
	1: [[0, 2, 1], [3, 4, 5], [0, 1, 4, 3], [1, 2, 5, 4], [2, 0, 3, 5]],
	2: [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]],
};

const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export interface FoamSolids {
	mesh: FeMesh;
	/** °C at every node. */
	temperatures: Float64Array;
	/** OpenFOAM's volume-mean and range per part, for the carry-over check (°C). */
	foam: Array<{ part: string; mean: number; min: number; max: number }>;
}

/**
 * Builds the mesh and its temperatures from each part's region output (foamToVTK, internal
 * mesh with point and cell temperatures in K, coordinates in m).
 */
export function feMeshFromFoam(regions: Map<string, LegacyVtk>): FoamSolids {
	const parts = [...regions.keys()];
	const coords: number[] = [];
	const T: number[] = [];
	const ids = new Map<string, number>();
	const key = (x: number, y: number, z: number) => `${Math.round(x * 1e6)},${Math.round(y * 1e6)},${Math.round(z * 1e6)}`;
	const cornerOf = (x: number, y: number, z: number, t: number) => {
		const k = key(x, y, z);
		let id = ids.get(k);
		if (id === undefined) {
			id = coords.length / 3 + 1;
			ids.set(k, id);
			coords.push(x, y, z);
			T.push(t);
		} else {
			// A point on an interface: both regions give its temperature; they agree to the solver's tolerance.
			T[id - 1] = (T[id - 1] + t) / 2;
		}
		return id;
	};

	const elements: Array<{ type: number; part: number; corners: number[] }> = [];
	const foam: FoamSolids["foam"] = [];
	parts.forEach((part, p) => {
		const vtk = regions.get(part)!;
		const Tp = vtk.pointData["T"];
		const Tc = vtk.cellData["T"];
		if (!Tp || !Tc) throw new Error(`No temperatures for '${part}' in the OpenFOAM results.`);
		const local = Array.from({ length: vtk.points.length / 3 }, (_, i) => cornerOf(vtk.points[3 * i] * 1000, vtk.points[3 * i + 1] * 1000, vtk.points[3 * i + 2] * 1000, Tp[i] - 273.15));
		let volume = 0;
		let weighted = 0;
		vtk.cells.forEach((cell, c) => {
			const vt = vtk.cellTypes[c];
			const type = vt === VTK.tet ? 0 : vt === VTK.wedge ? 1 : vt === VTK.hex ? 2 : -1;
			if (type < 0) throw new Error(`'${part}' has a ${vt === VTK.pyramid ? "pyramid" : `type-${vt}`} cell, which CalculiX has no element for; use tetrahedra or extruded prisms for this part.`);
			const corners = orient(type, cell.map((i) => local[i]), coords);
			elements.push({ type, part: p, corners });
			const v = Math.abs(volumeOf(type, corners, coords));
			volume += v;
			weighted += v * (Tc[c] - 273.15);
		});
		let min = Infinity;
		let max = -Infinity;
		for (const t of Tp) (min = Math.min(min, t - 273.15)), (max = Math.max(max, t - 273.15));
		foam.push({ part, mean: weighted / volume, min, max });
	});

	const corners = coords.length / 3;
	// Mid-edge nodes, shared by every element on the edge.
	const mids = new Map<string, number>();
	const midOf = (a: number, b: number) => {
		const k = a < b ? `${a}:${b}` : `${b}:${a}`;
		let id = mids.get(k);
		if (id === undefined) {
			id = coords.length / 3 + 1;
			mids.set(k, id);
			coords.push((coords[3 * (a - 1)] + coords[3 * (b - 1)]) / 2, (coords[3 * (a - 1) + 1] + coords[3 * (b - 1) + 1]) / 2, (coords[3 * (a - 1) + 2] + coords[3 * (b - 1) + 2]) / 2);
			T.push((T[a - 1] + T[b - 1]) / 2);
		}
		return id;
	};
	const types = new Uint8Array(elements.length);
	const elementPart = new Uint16Array(elements.length);
	const offsets = new Int32Array(elements.length + 1);
	const conn: number[] = [];
	elements.forEach((e, i) => {
		types[i] = e.type;
		elementPart[i] = e.part;
		offsets[i] = conn.length;
		conn.push(...e.corners, ...EDGES[e.type].map(([a, b]) => midOf(e.corners[a], e.corners[b])));
	});
	offsets[elements.length] = conn.length;

	// Faces that only one element has are outside (faces shared by two parts are bonded interfaces).
	const faceCount = new Map<string, { elem: number; corners: number[]; n: number }>();
	elements.forEach((e, i) => {
		for (const f of FACES[e.type]) {
			const c = f.map((k) => e.corners[k]);
			const k = [...c].sort((a, b) => a - b).join(":");
			const seen = faceCount.get(k);
			if (seen) seen.n++;
			else faceCount.set(k, { elem: i + 1, corners: c, n: 1 });
		}
	});
	const exterior = [...faceCount.values()].filter((f) => f.n === 1).map(({ elem, corners: c }) => ({ elem, corners: c }));

	return {
		mesh: { parts, nodes: Float64Array.from(coords), corners, types, elementPart, offsets, connectivity: Int32Array.from(conn), exterior },
		temperatures: Float64Array.from(T),
		foam,
	};
}

/** Signed volume (mm³, positive for CalculiX's orientation) of an element from its corners. */
function volumeOf(type: number, c: number[], xyz: number[]): number {
	const p = (n: number) => [xyz[3 * (n - 1)], xyz[3 * (n - 1) + 1], xyz[3 * (n - 1) + 2]];
	const tet = (a: number, b: number, d: number, e: number) => dot(cross(sub(p(b), p(a)), sub(p(d), p(a))), sub(p(e), p(a))) / 6;
	if (type === 0) return tet(c[0], c[1], c[2], c[3]);
	// Prism and hexahedron as tetrahedra fanned from their first corner (exact for planar faces).
	if (type === 1) return tet(c[0], c[1], c[2], c[3]) + tet(c[1], c[2], c[3], c[4]) + tet(c[2], c[3], c[4], c[5]);
	return (
		tet(c[0], c[1], c[3], c[4]) + tet(c[1], c[2], c[3], c[6]) + tet(c[1], c[4], c[5], c[6]) + tet(c[3], c[4], c[6], c[7]) + tet(c[1], c[3], c[4], c[6])
	);
}

/**
 * CalculiX wants the first face (1-2-3 or 1-2-3-4) counter-clockwise seen from the opposite
 * corners' side... equivalently a positive volume above; VTK's orientation depends on the writer,
 * so mirrored elements are flipped by reversing that face (and the matching top face).
 */
function orient(type: number, c: number[], xyz: number[]): number[] {
	if (volumeOf(type, c, xyz) > 0) return c;
	if (type === 0) return [c[0], c[2], c[1], c[3]];
	if (type === 1) return [c[0], c[2], c[1], c[3], c[5], c[4]];
	return [c[0], c[3], c[2], c[1], c[4], c[7], c[6], c[5]];
}

export const elementNodes = (m: FeMesh, e: number) => m.connectivity.subarray(m.offsets[e - 1], m.offsets[e]);

export function elementCentroid(m: FeMesh, e: number): [number, number, number] {
	const n = elementNodes(m, e);
	const k = [4, 6, 8][m.types[e - 1]];
	const c: [number, number, number] = [0, 0, 0];
	for (let i = 0; i < k; i++) for (let a = 0; a < 3; a++) c[a] += m.nodes[3 * (n[i] - 1) + a] / k;
	return c;
}

/** Volume of each part, mm³. */
export function partVolumes(m: FeMesh): number[] {
	const v = m.parts.map(() => 0);
	const xyz = Array.from(m.nodes);
	for (let e = 1; e <= m.types.length; e++) {
		const n = elementNodes(m, e);
		v[m.elementPart[e - 1]] += volumeOf(m.types[e - 1], Array.from(n.subarray(0, [4, 6, 8][m.types[e - 1]])), xyz);
	}
	return v;
}

export { NODES_PER };

// ---------------------------------------------------------------- storage

/** The mesh as one binary file (it cannot be rebuilt from the spec): a JSON header line, then the arrays. */
export function encodeFeMesh(m: FeMesh): Buffer {
	const arrays = [m.nodes, m.types, m.elementPart, m.offsets, m.connectivity, Int32Array.from(m.exterior.flatMap((f) => [f.elem, f.corners.length, ...f.corners]))];
	const header = JSON.stringify({ parts: m.parts, corners: m.corners, lengths: arrays.map((a) => a.length) });
	const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((8 - (b.length % 8)) % 8)]);
	return Buffer.concat([pad(Buffer.from(`${header}\n`)), ...arrays.map((a) => pad(Buffer.from(a.buffer, a.byteOffset, a.byteLength)))]);
}

export function decodeFeMesh(buf: Buffer): FeMesh {
	const nl = buf.indexOf(10);
	const header = JSON.parse(buf.subarray(0, nl).toString()) as { parts: string[]; corners: number; lengths: number[] };
	let at = Math.ceil((nl + 1) / 8) * 8;
	const take = <T>(ctor: { new (b: ArrayBuffer, o: number, l: number): T; BYTES_PER_ELEMENT: number }, n: number): T => {
		const copy = new Uint8Array(buf.subarray(at, at + n * ctor.BYTES_PER_ELEMENT)).buffer;
		at += Math.ceil((n * ctor.BYTES_PER_ELEMENT) / 8) * 8;
		return new ctor(copy, 0, n);
	};
	const [ln, lt, lp, lo, lc, lx] = header.lengths;
	const nodes = take(Float64Array, ln);
	const types = take(Uint8Array, lt);
	const elementPart = take(Uint16Array, lp);
	const offsets = take(Int32Array, lo);
	const connectivity = take(Int32Array, lc);
	const ext = take(Int32Array, lx);
	const exterior: FeMesh["exterior"] = [];
	for (let i = 0; i < ext.length; ) {
		const k = ext[i + 1];
		exterior.push({ elem: ext[i], corners: Array.from(ext.subarray(i + 2, i + 2 + k)) });
		i += 2 + k;
	}
	return { parts: header.parts, nodes, corners: header.corners, types, elementPart, offsets, connectivity, exterior };
}
