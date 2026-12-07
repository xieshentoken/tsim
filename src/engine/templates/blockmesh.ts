/**
 * Block meshes for the parametric shapes. Each body becomes a cellZone; after
 * blockMesh, `splitMeshRegions -cellZones` turns the zones into regions with
 * coupled `<a>_to_<b>` interface patches. Faces shared by two blocks are
 * conformal, so the interfaces map one to one.
 *
 * Coordinates are in mm (scale 0.001). z is up; for 2D shapes y is the depth.
 */
import { dictionary, type FoamDict } from "../foam/dict.ts";
import { lidLayout } from "../../spec/lidstack.ts";
import type { MeshInterfaceEvidence } from "../types.ts";
import type { LayeredStack, LidStack, PlateInChannel, SimulationSpec } from "../../spec/schema.ts";
import { patchCondition, patchTypeFor, type PatchType } from "./patches.ts";

export type { PatchType };

export interface RegionPlan {
	name: string;
	kind: "solid" | "fluid";
	material: string;
	cells: number;
	/** External patches with faces in this region. */
	patches: string[];
}

export interface MeshPlan {
	/** blockMesh: the case gets blockMeshDict. gmshToFoam: the case gets mshFile from the geometry worker. */
	mesher: "blockMesh" | "gmshToFoam" | "calculix";
	blockMeshDict?: string;
	structuredGeometry?: Record<string, StructuredRegionGeometry>;
	mshFile?: string;
	regions: RegionPlan[];
	/** Adjacent region pairs; each gives patches a_to_b and b_to_a. */
	interfaces: Array<[string, string]>;
	/** Counts measured on the shared CAD surfaces in the generated tetrahedral mesh. */
	interfaceFaces?: MeshInterfaceEvidence[];
	/** Independently measured CAD area for each local heating patch, in square metres. */
	cadPatchAreasM2?: Record<string, number>;
	patchTypes: Record<string, PatchType>;
	cells: number;
	/** Caveats worth showing with the numbers, e.g. that curved faces dominate the count. */
	notes?: string[];
}

export type Vec = [number, number, number];
export interface StructuredBoundaryTile {
	axis: 0 | 1 | 2;
	min: Vec;
	max: Vec;
	divisions: Vec;
}
export interface StructuredBlock { min: Vec; max: Vec; divisions: Vec }

export interface StructuredRegionGeometry {
	blocks?: StructuredBlock[];
	min: Vec;
	max: Vec;
	patches: Record<string, StructuredBoundaryTile[]>;
}
type Face = [number, number, number, number];

/** Hex face vertex order with outward normals, from the blockMesh documentation. */
const FACE = {
	xMin: [0, 4, 7, 3],
	xMax: [1, 2, 6, 5],
	yMin: [0, 1, 5, 4],
	yMax: [3, 7, 6, 2],
	zMin: [0, 3, 2, 1],
	zMax: [4, 5, 6, 7],
} as const;
export type Side = keyof typeof FACE;

export class BlockMeshBuilder {
	private vertices: Vec[] = [];
	private index = new Map<string, number>();
	private blocks: string[] = [];
	private faces = new Map<string, Face[]>();
	cellsPerZone = new Map<string, number>();

	private vertex(p: Vec): number {
		const key = p.map((c) => c.toFixed(9)).join(",");
		let i = this.index.get(key);
		if (i === undefined) {
			i = this.vertices.length;
			this.vertices.push(p);
			this.index.set(key, i);
		}
		return i;
	}

	/** Adds an axis-aligned block and returns a function giving its faces. */
	block(min: Vec, max: Vec, zone: string, cells: Vec, grading: Vec = [1, 1, 1]): (side: Side) => Face {
		const [x0, y0, z0] = min;
		const [x1, y1, z1] = max;
		const v = [
			[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
			[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
		].map((p) => this.vertex(p as Vec));
		this.blocks.push(`hex (${v.join(" ")}) ${zone} (${cells.join(" ")}) simpleGrading (${grading.join(" ")})`);
		this.cellsPerZone.set(zone, (this.cellsPerZone.get(zone) ?? 0) + cells[0] * cells[1] * cells[2]);
		return (side) => FACE[side].map((k) => v[k]) as Face;
	}

	addFace(patch: string, face: Face): void {
		const list = this.faces.get(patch) ?? [];
		list.push(face);
		this.faces.set(patch, list);
	}

	write(patchTypes: Record<string, PatchType>): string {
		const boundary: FoamDict[] = [...this.faces.entries()].map(([name, faces]) => ({
			[name]: { type: patchTypes[name] ?? "wall", faces: faces.map((f) => [...f]) },
		}));
		return dictionary("system", "blockMeshDict", {
			scale: 0.001,
			vertices: this.vertices.map((p) => [...p]),
			blocks: this.blocks,
			edges: [],
			boundary,
			mergePatchPairs: [],
		});
	}
}

export const RESOLUTION = { coarse: 0.5, medium: 1, fine: 2 } as const;

/**
 * Cells across a length, relative to medium: the resolution times the mesh study's refinement.
 * Every mesher sizes its cells from this, so a refinement of 1.5 makes cells 1.5 times smaller in
 * each direction (about 3.4 times as many in 3D).
 */
export function meshFactor(mesh: { resolution: keyof typeof RESOLUTION; refinement?: number }): number {
	return RESOLUTION[mesh.resolution] * (mesh.refinement ?? 1);
}

/** The user's cell size (mm) refined by the mesh study, if one is set. */
export const refinedCellSizeMm = (mesh: { cellSizeMm?: number; refinement?: number }) => (mesh.cellSizeMm ? mesh.cellSizeMm / (mesh.refinement ?? 1) : undefined);

/** Cell counts at medium resolution; also used by the mesh-resolution check. */
export const STACK_MESH = { lateralCells: 10, cellsThroughStack: 60, minCellsPerLayer: 8 } as const;
export const PLATE_MESH = {
	fluidCellsZ: 50,
	plateCellsX: 60,
	upstreamCellsX: 20,
	downstreamCellsX: 30,
	plateCellsZ: 10,
	/** Last/first cell height above the wall. */
	wallGrading: 30,
	/** Cell growth along the plate from its leading edge. */
	plateGrading: 4,
} as const;

export function layeredStackMesh(spec: SimulationSpec, g: LayeredStack): MeshPlan {
	const f = meshFactor(spec.mesh);
	const b = new BlockMeshBuilder();
	const total = g.layers.reduce((s, l) => s + l.thicknessMm, 0);
	const lateral = Math.max(4, Math.round(STACK_MESH.lateralCells * f));
	const minPerLayer = Math.max(4, Math.round(STACK_MESH.minCellsPerLayer * f));
	const patchTypes: Record<string, PatchType> = {};
	for (const name of ["bottom", "top", "sides"]) patchTypes[name] = patchTypeFor(patchCondition(spec, name));

	let z = 0;
	g.layers.forEach((layer, i) => {
		const nz = Math.max(minPerLayer, Math.ceil((STACK_MESH.cellsThroughStack * f * layer.thicknessMm) / total));
		const face = b.block([0, 0, z], [g.footprintMm.x, g.footprintMm.y, z + layer.thicknessMm], layer.id, [lateral, lateral, nz]);
		if (i === 0) b.addFace("bottom", face("zMin"));
		if (i === g.layers.length - 1) b.addFace("top", face("zMax"));
		for (const side of ["xMin", "xMax", "yMin", "yMax"] as const) b.addFace("sides", face(side));
		z += layer.thicknessMm;
	});

	const regions: RegionPlan[] = g.layers.map((l, i) => ({
		name: l.id,
		kind: "solid",
		material: l.material,
		cells: b.cellsPerZone.get(l.id)!,
		patches: [...(i === 0 ? ["bottom"] : []), ...(i === g.layers.length - 1 ? ["top"] : []), "sides"],
	}));
	const interfaces = g.layers.slice(1).map((l, i) => [g.layers[i].id, l.id] as [string, string]);
	return { mesher: "blockMesh", blockMeshDict: b.write(patchTypes), regions, interfaces, patchTypes, cells: sum(regions) };
}

export function plateInChannelMesh(spec: SimulationSpec, g: PlateInChannel): MeshPlan {
	const f = meshFactor(spec.mesh);
	const b = new BlockMeshBuilder();
	const n = (base: number) => Math.max(4, Math.round(base * f));
	const { lengthMm: L, thicknessMm: t } = g.plate;
	const H = g.channelHeightMm;
	const W = g.widthMm;
	const fluid = g.fluid.id;
	const plate = g.plate.id;

	const patchTypes: Record<string, PatchType> = { frontAndBack: "empty" };
	for (const name of ["inlet", "outlet", "channelTop", "floorUpstream", "floorDownstream", "plateBottom", "plateEnds"]) {
		patchTypes[name] = patchTypeFor(patchCondition(spec, name));
	}

	// Cells cluster at the wall (z = 0) and at the plate's leading edge (x = 0).
	const nzFluid = n(PLATE_MESH.fluidCellsZ);
	const nxPlate = n(PLATE_MESH.plateCellsX);
	const { wallGrading, plateGrading } = PLATE_MESH;

	const columns: Array<{ x0: number; x1: number; nx: number; gx: number; floor?: string }> = [];
	if (g.upstreamMm > 0) columns.push({ x0: -g.upstreamMm, x1: 0, nx: n(PLATE_MESH.upstreamCellsX), gx: 0.1, floor: "floorUpstream" });
	columns.push({ x0: 0, x1: L, nx: nxPlate, gx: plateGrading });
	columns.push({ x0: L, x1: L + g.downstreamMm, nx: n(PLATE_MESH.downstreamCellsX), gx: 8, floor: "floorDownstream" });

	columns.forEach((c, i) => {
		const face = b.block([c.x0, 0, 0], [c.x1, W, H], fluid, [c.nx, 1, nzFluid], [c.gx, 1, wallGrading]);
		if (i === 0) b.addFace("inlet", face("xMin"));
		if (i === columns.length - 1) b.addFace("outlet", face("xMax"));
		b.addFace("channelTop", face("zMax"));
		if (c.floor) b.addFace(c.floor, face("zMin"));
		b.addFace("frontAndBack", face("yMin"));
		b.addFace("frontAndBack", face("yMax"));
	});

	const solid = b.block([0, 0, -t], [L, W, 0], plate, [nxPlate, 1, n(PLATE_MESH.plateCellsZ)], [plateGrading, 1, 1]);
	b.addFace("plateBottom", solid("zMin"));
	b.addFace("plateEnds", solid("xMin"));
	b.addFace("plateEnds", solid("xMax"));
	b.addFace("frontAndBack", solid("yMin"));
	b.addFace("frontAndBack", solid("yMax"));

	const regions: RegionPlan[] = [
		{
			name: fluid,
			kind: "fluid",
			material: g.fluid.material,
			cells: b.cellsPerZone.get(fluid)!,
			patches: ["inlet", "outlet", "channelTop", ...(g.upstreamMm > 0 ? ["floorUpstream"] : []), "floorDownstream", "frontAndBack"],
		},
		{
			name: plate,
			kind: "solid",
			material: g.plate.material,
			cells: b.cellsPerZone.get(plate)!,
			patches: ["plateBottom", "plateEnds", "frontAndBack"],
		},
	];
	return { mesher: "blockMesh", blockMeshDict: b.write(patchTypes), regions, interfaces: [[fluid, plate]], patchTypes, cells: sum(regions) };
}

/**
 * Lid stack: cells across the die at medium resolution, minimum cells through each part, how
 * fast air cells grow away from the parts (1.2 per cell at medium), and the first air cell as a
 * fraction of the parts' cell size: the buoyant boundary layer on a 30 mm cover is about 5 mm
 * thick, which 1 mm first cells crossed with only 3 cells.
 */
export const LID_MESH = { acrossDie: 10, die: 4, tim: 2, lid: 6, growth: 0.2, firstAirCell: 0.5 } as const;

/** Cells and simpleGrading expansion (last/first cell) for an interval graded from h0 at one end. */
function graded(length: number, h0: number, ratio: number, smallAtStart: boolean): { n: number; expansion: number } {
	if (length <= h0 * 1.5) return { n: 1, expansion: 1 };
	const n = Math.max(1, Math.ceil(Math.log(1 + (length * (ratio - 1)) / h0) / Math.log(ratio)));
	const e = ratio ** (n - 1);
	return { n, expansion: smallAtStart ? e : 1 / e };
}

/**
 * Lid stack for OpenFOAM: a tensor grid through every edge of every part, one block per grid box.
 * Alone, the parts' outer faces are patches named like CalculiX's face groups (dieBottom, ...).
 * In an 'enclosure', the remaining boxes are air (a fluid region named after its material), cells
 * grow away from the parts, and the enclosure's faces are patches named after the boundary on
 * each side ('exterior', an insulated wall, if none).
 */
export function lidStackFoamMesh(spec: SimulationSpec, g: LidStack): MeshPlan {
	const f = meshFactor(spec.mesh);
	const h = refinedCellSizeMm(spec.mesh) ?? Math.min(g.die.xMm, g.die.yMm) / Math.max(4, Math.round(LID_MESH.acrossDie * f));
	const ratio = 1 + LID_MESH.growth / f;
	const enc = spec.fluidDomain?.kind === "enclosure" ? spec.fluidDomain : undefined;
	const L = lidLayout(g);
	const xs = [...L.xs];
	const ys = [...L.ys];
	const zs = [...L.zs];
	if (enc) {
		const p = enc.paddingMm;
		xs.push(-L.outline.x / 2 - p.xMin, L.outline.x / 2 + p.xMax);
		ys.push(-L.outline.y / 2 - p.yMin, L.outline.y / 2 + p.yMax);
		zs.push(L.zSub - p.zMin, L.zTop + p.zMax);
	}
	const unique = (v: number[]) => [...new Set(v.map((x) => Number(x.toFixed(9))))].sort((a, b) => a - b);
	// Cells through each layer: the die 4, the TIM 2, the cover 6 at medium; other layers (substrate,
	// interconnect, adhesive, the foot's height) 3; more if thick.
	const minCells = (z0: number) => {
		const [base, floor] = z0 >= L.zTim - 1e-9 ? [LID_MESH.lid, 4] : z0 >= L.zDie - 1e-9 ? [LID_MESH.tim, 2] : z0 >= -1e-9 ? [LID_MESH.die, 3] : [3, 2];
		return Math.max(floor, Math.round(base * f));
	};
	// Divisions per interval: uniform inside the parts' extent, graded in the air around them.
	const divisions = (breaks: number[], lo: number, hi: number, inside: (a: number) => number) =>
		breaks.slice(1).map((b, i) => {
			const a = breaks[i];
			if (b <= lo + 1e-9) return graded(b - a, h * LID_MESH.firstAirCell, ratio, false);
			if (a >= hi - 1e-9) return graded(b - a, h * LID_MESH.firstAirCell, ratio, true);
			return { n: inside(a), expansion: 1 };
		});
	const bx = unique(xs);
	const by = unique(ys);
	const bz = unique(zs);
	const dx = divisions(bx, -L.outline.x / 2, L.outline.x / 2, (a) => Math.max(1, Math.ceil((bx[bx.indexOf(a) + 1] - a) / h - 1e-9)));
	const dy = divisions(by, -L.outline.y / 2, L.outline.y / 2, (a) => Math.max(1, Math.ceil((by[by.indexOf(a) + 1] - a) / h - 1e-9)));
	const dz = divisions(bz, L.zSub, L.zTop, (a) => Math.max(minCells(a), Math.ceil((bz[bz.indexOf(a) + 1] - a) / h - 1e-9)));

	const air = enc?.material;
	// A sealed cavity inside a lid foot stays empty (an insulated void), also in an enclosure of air.
	const zoneAt = (x: number, y: number, z: number): string | undefined => {
		const part = L.partAt(x, y, z);
		if (part) return part;
		return air && !L.isCavity(x, y, z) ? air : undefined;
	};
	const domainPatch = (side: Side) => spec.boundaries.find((b) => b.where.kind === "domainFace" && b.where.face === side)?.id ?? "exterior";

	const [nx, ny, nz] = [bx.length - 1, by.length - 1, bz.length - 1];
	const zones: Array<string | undefined> = [];
	const at = (i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz ? null : zones[i + nx * (j + ny * k)]);
	for (let k = 0; k < nz; k++)
		for (let j = 0; j < ny; j++)
			for (let i = 0; i < nx; i++) zones.push(zoneAt((bx[i] + bx[i + 1]) / 2, (by[j] + by[j + 1]) / 2, (bz[k] + bz[k + 1]) / 2));

	const b = new BlockMeshBuilder();
	const patchesOf = new Map<string, Set<string>>();
	const pairs = new Map<string, [string, string]>();
	const STEP: Record<Side, [number, number, number]> = { xMin: [-1, 0, 0], xMax: [1, 0, 0], yMin: [0, -1, 0], yMax: [0, 1, 0], zMin: [0, 0, -1], zMax: [0, 0, 1] };
	for (let k = 0; k < nz; k++)
		for (let j = 0; j < ny; j++)
			for (let i = 0; i < nx; i++) {
				const zone = at(i, j, k);
				if (!zone) continue;
				const face = b.block([bx[i], by[j], bz[k]], [bx[i + 1], by[j + 1], bz[k + 1]], zone, [dx[i].n, dy[j].n, dz[k].n], [dx[i].expansion, dy[j].expansion, dz[k].expansion]);
				for (const side of Object.keys(STEP) as Side[]) {
					const [di, dj, dk] = STEP[side];
					const nb = at(i + di, j + dj, k + dk);
					if (nb) {
						if (nb !== zone) {
							const pair = [zone, nb].sort() as [string, string];
							pairs.set(pair.join("|"), pair);
						}
						continue;
					}
					// The face's centre, for its name.
					const c: [number, number, number] = [
						di === 0 ? (bx[i] + bx[i + 1]) / 2 : di > 0 ? bx[i + 1] : bx[i],
						dj === 0 ? (by[j] + by[j + 1]) / 2 : dj > 0 ? by[j + 1] : by[j],
						dk === 0 ? (bz[k] + bz[k + 1]) / 2 : dk > 0 ? bz[k + 1] : bz[k],
					];
					const patch = nb === null && enc ? domainPatch(side) : zone === air ? "cavity" : L.groupOf(zone, STEP[side], c);
					b.addFace(patch, face(side));
					patchesOf.set(zone, (patchesOf.get(zone) ?? new Set()).add(patch));
				}
			}

	const patchTypes: Record<string, PatchType> = {};
	for (const set of patchesOf.values()) for (const p of set) patchTypes[p] = p === "exterior" ? "wall" : patchTypeFor(patchCondition(spec, p));
	const regions: RegionPlan[] = L.parts.map(([id, material]) => ({ name: id, kind: "solid" as const, material, cells: b.cellsPerZone.get(id) ?? 0, patches: [...(patchesOf.get(id) ?? [])] }));
	if (air) regions.unshift({ name: air, kind: "fluid", material: air, cells: b.cellsPerZone.get(air) ?? 0, patches: [...(patchesOf.get(air) ?? [])] });
	return { mesher: "blockMesh", blockMeshDict: b.write(patchTypes), regions, interfaces: [...pairs.values()], patchTypes, cells: sum(regions) };
}

export const sum = (regions: RegionPlan[]) => regions.reduce((s, r) => s + r.cells, 0);

export function meshPlan(spec: SimulationSpec): MeshPlan {
	const g = spec.geometry;
	switch (g.kind) {
		case "layeredStack":
			return layeredStackMesh(spec, g);
		case "plateInChannel":
			return plateInChannelMesh(spec, g);
		case "cad":
			throw new Error("CAD geometry is meshed by the geometry worker; pass its plan to buildCase.");
		case "lidStack":
			return lidStackFoamMesh(spec, g);
	}
}

/** A spec feature this engine version cannot simulate yet. The message is shown to the user. */
export class UnsupportedError extends Error {}
