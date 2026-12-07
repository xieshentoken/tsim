/**
 * CAD geometry → mesh plan.
 *
 * Box-shaped assemblies get an exact hexahedral mesh: every face of every body
 * lies on a grid plane, each grid cell belongs to one body (or to the fluid),
 * and each grid cell becomes a blockMesh block. Thin layers such as TIMs cost
 * only a few cells through their thickness.
 *
 * Pin-fin cold plates (fluidDomain 'coverPlate') get the extruded mesh: the
 * coolant layer and the pins are a 2D mesh of their cross-section stacked in
 * layers, the base below is tetrahedra. Anything else with curved faces is
 * meshed by gmsh with tetrahedra.
 *
 * Patches are named after the boundary ids in the spec; outer faces that no
 * boundary claims go to "exterior" (insulated).
 */
import type { CadGeometry, CoverPlate, SimulationSpec } from "../../spec/schema.ts";
import { BlockMeshBuilder, RESOLUTION, UnsupportedError, meshFactor, refinedCellSizeMm, sum, type MeshPlan, type RegionPlan, type Side, type StructuredRegionGeometry, type Vec } from "../templates/blockmesh.ts";
import { EXTERIOR, patchCondition, patchTypeFor, type PatchType } from "../templates/patches.ts";
import { num } from "../foam/dict.ts";
import { extrudedEstimate } from "../estimate.ts";
import type { FrozenCadAssignment } from "./repair-assignments.ts";
import { RectilinearGeometryError } from "../mesh-failure.ts";
import type { Enclosure, ExtrudeJob, ExtrudeResult, GridResult, InspectedBody, InspectResult, LayerJob, LayerResult, PatchRule, TetMeshJob, TetMeshResult } from "./worker.ts";

export interface CadBody {
	/** Region name: the body id in the spec. */
	id: string;
	/** CAD bodies in this region (one spec entry may match many, e.g. 'pin*'). */
	indices: number[];
	role: "solid" | "fluid";
	material: string;
	/** Combined extent of the CAD bodies. */
	cad: Omit<InspectedBody, "index">;
}

/** '*' matches any text; everything else literally. */
export function cadNameMatches(pattern: string, name: string): boolean {
	if (!pattern.includes("*")) return pattern === name;
	const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
	return re.test(name);
}

export function mapBodies(g: CadGeometry, inspected: InspectResult, frozen?: readonly FrozenCadAssignment[]): CadBody[] {
	if (inspected.geometryIssues?.length) {
		const first = inspected.geometryIssues[0];
		throw new Error(`Non-positive signed CAD volume: '${first.cadName}' (body index ${first.bodyIndex}) has ${first.volumeMm3} mm³; ${inspected.geometryIssues.length} bodies require review. Simulation preparation is blocked; no bodies were ignored or repaired.`);
	}
	if (inspected.overlapCheck?.complete === false) throw new Error(`CAD overlap checking is incomplete: ${inspected.overlapCheck.reason ?? "No complete result is available"}. Resolve the recorded geometry findings before simulation preparation.`);
	// Ordinary imports use first-match rules. An isolated repair snapshot uses
	// the fixed memberships resolved before STEP exchange.
	const owner = new Map<number, number>();
	if (frozen) {
		if (frozen.length !== inspected.bodies.length) throw new Error("Frozen CAD assignments do not cover the candidate inventory.");
		for (const row of frozen) {
			const match = inspected.bodies[row.candidateIndex];
			const entry = g.bodies.findIndex(e => e.id === row.bodyId && e.material === row.material && e.role === row.role);
			if (!match || match.index !== row.candidateIndex || match.cadName !== row.candidateName || entry < 0 || owner.has(match.index)) {
				throw new Error("The candidate CAD inventory or setup no longer matches the frozen instance assignments.");
			}
			owner.set(match.index, entry);
		}
	} else {
		for (const b of inspected.bodies) {
			const entry = g.bodies.findIndex((e) => cadNameMatches(e.cadName, b.cadName));
			if (entry >= 0) owner.set(b.index, entry);
		}
	}
	const missing = inspected.bodies.filter((b) => !owner.has(b.index)).map((b) => b.cadName);
	if (missing.length > 0) {
		const shown = missing.length > 8 ? `${missing.slice(0, 8).join(", ")} and ${missing.length - 8} more` : missing.join(", ");
		throw new Error(`The file has bodies the spec does not mention: ${shown}. Add them (a '*' pattern can cover many), or set role 'ignore'.`);
	}
	const names = inspected.bodies.map((b) => b.cadName);
	const listed = names.length > 12 ? `${names.slice(0, 12).join(", ")}, ...` : names.join(", ");

	const bodies: CadBody[] = [];
	g.bodies.forEach((entry, i) => {
		const members = inspected.bodies.filter((b) => owner.get(b.index) === i);
		if (members.length === 0) throw new Error(`No body named '${entry.cadName}' in the file${entry.cadName.includes("*") ? " (or every match is taken by an earlier entry)" : ""}. Bodies: ${listed}.`);
		if (entry.role === "ignore") return;
		const lo = [0, 1, 2].map((k) => Math.min(...members.map((m) => m.minMm[k]))) as Vec;
		const hi = [0, 1, 2].map((k) => Math.max(...members.map((m) => m.maxMm[k]))) as Vec;
		// A partially measured region still needs the geometry-based fallback.
		const surfaceMm2 = members.every((m) => Number.isFinite(m.surfaceMm2) && m.surfaceMm2! > 0)
			? members.reduce((sum, m) => sum + m.surfaceMm2!, 0)
			: undefined;
		bodies.push({
			id: entry.id,
			indices: members.map((m) => m.index),
			role: entry.role,
			material: entry.material,
			cad: {
				cadName: members.length === 1 ? members[0].cadName : `${entry.cadName} (${members.length} bodies)`,
				volumeMm3: members.reduce((s, m) => s + m.volumeMm3, 0),
				minMm: lo,
				maxMm: hi,
				thinnestMm: Math.min(...members.map((m) => m.thinnestMm)),
				boxShaped: members.every((m) => m.boxShaped),
				...(surfaceMm2 !== undefined ? { surfaceMm2 } : {}),
			},
		});
	});
	const used = new Set(bodies.flatMap((b) => b.indices.map((i) => inspected.bodies[i].cadName)));
	const clash = inspected.overlaps.find((o) => used.has(o.a) && used.has(o.b));
	if (clash) throw new Error(`'${clash.a}' and '${clash.b}' overlap by ${clash.volumeMm3.toPrecision(3)} mm³. Fix the CAD so bodies only touch.`);
	return bodies;
}

const bodyIndices = (bodies: CadBody[]) => bodies.flatMap((b) => b.indices.map((index) => ({ index, region: b.id })));

/** The fluid region the app builds around the parts, if any (not for coverPlate, which needs the layer analysis). */
export function enclosureFor(spec: SimulationSpec, bodies: CadBody[]): { box: Enclosure; region: string } | undefined {
	const fd = spec.fluidDomain;
	if (!fd || fd.kind === "fromCad" || fd.kind === "coverPlate") return undefined;
	if (fd.kind === "internalChannels") return undefined; // the channels are extracted by the mesher (channelsFor)
	const solids = bodies.filter((b) => b.role === "solid");
	const lo = [0, 1, 2].map((k) => Math.min(...solids.map((b) => b.cad.minMm[k])));
	const hi = [0, 1, 2].map((k) => Math.max(...solids.map((b) => b.cad.maxMm[k])));
	const p = fd.paddingMm;
	const min = [lo[0] - p.xMin, lo[1] - p.yMin, lo[2] - p.zMin].map((v) => v / 1000) as Vec;
	const max = [hi[0] + p.xMax, hi[1] + p.yMax, hi[2] + p.zMax].map((v) => v / 1000) as Vec;
	return { box: { min, max }, region: fd.material };
}

/** Independent surrounding air, never substituted for the channel coolant. */
export function exteriorAirFor(spec: SimulationSpec, bodies: CadBody[]): { box: Enclosure; region: string } | undefined {
	if (!spec.exteriorAir) return undefined;
	if (spec.fluidDomain?.kind !== "internalChannels") throw new UnsupportedError("Exterior air requires physical closed internal channels; the assumed coverPlate is not a closed solid enclosure.");
	return enclosureFor({ ...spec, fluidDomain: { kind: "enclosure", ...spec.exteriorAir } }, bodies);
}

/**
 * Internal channels: the host bodies and the ports, for the mesher to extract the coolant
 * (worker.py extract_channels). Lengths in metres.
 */
export function channelsFor(spec: SimulationSpec, bodies: CadBody[]): { region: string; job: NonNullable<TetMeshJob["channels"]>; minDiameterMm: number; hostIds: string[] } | undefined {
	const fd = spec.fluidDomain;
	if (fd?.kind !== "internalChannels") return undefined;
	const host = bodies.find((b) => b.id === fd.hostBody);
	if (!host) throw new UnsupportedError(`The channels' host body '${fd.hostBody}' is not in the model.`);
	return {
		region: fd.material,
		hostIds: [host.id],
		minDiameterMm: Math.min(...fd.ports.map((p) => p.diameterMm)),
		job: {
			hostIndices: host.indices,
			ports: fd.ports.map((p) => {
				const c = channelCap(p);
				return { name: p.id, center: c.center, normal: c.normal, diameter: 2 * c.radius, inset: c.inset };
			}),
		},
	};
}

/**
 * Where the mesher caps a port (metres): a plug from a quarter of the diameter inside the opening
 * out into the air, 25 % wider than it, is cut away; its inner end is the coolant's port face.
 * Capping in the face plane puts the cap's rim on the hole's edge, which OCC cannot resolve; a
 * shallow inset (2 %) leaves a sliver of wall in the mouth that gmsh fills with flattened cells
 * (non-orthogonality 77°, and the plate's temperature diverged). The mouth's first quarter
 * diameter is wall without coolant, which the mesh notes state.
 */
export function channelCap(p: { centerMm: readonly number[]; normal: readonly number[]; diameterMm: number }): { center: Vec; normal: Vec; radius: number; inset: number } {
	const l = Math.hypot(p.normal[0], p.normal[1], p.normal[2]);
	const n = [p.normal[0] / l, p.normal[1] / l, p.normal[2] / l] as Vec;
	const inset = 0.25 * p.diameterMm;
	return { center: [0, 1, 2].map((k) => (p.centerMm[k] - inset * n[k]) / 1000) as Vec, normal: n, radius: (1.25 * p.diameterMm) / 2000, inset: inset / 1000 };
}

export type CadMesher = "rectilinear" | "gmsh" | "extruded";

export function chooseMesher(spec: SimulationSpec, bodies: CadBody[]): CadMesher {
	const curved = bodies.filter((b) => !b.cad.boxShaped);
	const cover = spec.fluidDomain?.kind === "coverPlate";
	if (spec.mesh.mesher === "extrudedHex") {
		throw new UnsupportedError("Extruded hexahedra are not available yet: where the quadrilaterals meet the tetrahedral base, a few cells fail OpenFOAM's mesh check. Use 'extruded' (prisms).");
	}
	if (spec.mesh.mesher === "extruded" || (spec.mesh.mesher === "auto" && cover)) {
		if (!cover) throw new UnsupportedError("The extruded mesher needs a coverPlate fluid domain.");
		return "extruded";
	}
	if (spec.mesh.mesher === "gmsh") return "gmsh";
	if (spec.mesh.mesher === "rectilinear" && cover) throw new UnsupportedError("The box-grid mesher cannot represent round ports; use the extruded or tetrahedral mesher.");
	if (spec.fluidDomain?.kind === "internalChannels") {
		if (spec.mesh.mesher === "rectilinear") throw new UnsupportedError("Internal channels are meshed with tetrahedra; the box-grid mesher cannot fill them.");
		return "gmsh";
	}
	if (spec.boundaries.some((b) => b.where.kind === "faceGroup")) {
		if (spec.mesh.mesher === "rectilinear") throw new UnsupportedError("The box-grid mesher cannot follow picked faces; use the tetrahedral mesher.");
		if (cover) throw new UnsupportedError("Face groups are not available with the cover-plate (extruded) mesher yet; select the base's faces with bodyFace.");
		return "gmsh";
	}
	if (spec.boundaries.some(b => b.where.kind === "cadPatch")) {
		if (spec.mesh.mesher === "rectilinear") throw new UnsupportedError("The box-grid mesher cannot imprint a CAD surface patch; use the tetrahedral mesher.");
		return "gmsh";
	}
	if (spec.mesh.mesher === "rectilinear" && curved.length > 0) {
		throw new RectilinearGeometryError(curved.map(({ id, indices, cad }) => ({ region: id, cadName: cad.cadName,
			bodyIndices: indices, boundsMm: { min: cad.minMm, max: cad.maxMm } })));
	}
	return curved.length === 0 ? "rectilinear" : "gmsh";
}

function rules(spec: SimulationSpec, cover?: CoverPlate): PatchRule[] {
	return spec.boundaries.flatMap((b): PatchRule[] => {
		const s = b.where;
		switch (s.kind) {
			case "cadPatch":
				return []; // Resolved from saved evidence and mapped by the OCC fragment, independently of plane rules.
			case "faceGroup":
				if (spec.geometry.kind === "cad" && spec.geometry.faceGroups?.some((g) => g.id === s.id)) return []; // resolved from evidence by the engine (face-groups.ts), placed first
				throw new UnsupportedError(`Boundary '${b.id}' selects face group '${s.id}', which this model does not define; pick the faces in the viewer or save them with save_face_group.`);
			case "domainFace":
				return [{ name: b.id, kind: "domainFace", side: s.face }];
			case "bodyFace":
				return [{ name: b.id, kind: "bodyFace", body: s.body, side: s.side }];
			case "bodyExterior":
				return [{ name: b.id, kind: "bodyExterior", body: s.body }];
			case "port": {
				const fd = spec.fluidDomain;
				if (fd?.kind === "internalChannels") {
					const c = fd.ports.find((x) => x.id === s.id);
					if (!c) throw new UnsupportedError(`Boundary '${b.id}' selects port '${s.id}', which the internal channels do not define.`);
					const cap = channelCap(c);
					return [{ name: b.id, kind: "channelPort", center: cap.center, normal: cap.normal, radius: cap.radius }];
				}
				const p = cover?.ports.find((x) => x.id === s.id);
				if (!p) throw new UnsupportedError(`Boundary '${b.id}' selects port '${s.id}', which the coverPlate fluid domain does not define.`);
				return [{ name: b.id, kind: "port", port: p.id, center: [p.xMm / 1000, p.yMm / 1000], radius: p.diameterMm / 2000 }];
			}
		}
	});
}

const patchTypesFor = (spec: SimulationSpec, names: Iterable<string>): Record<string, PatchType> =>
	Object.fromEntries([...names].map((n) => [n, n === EXTERIOR ? "wall" : patchTypeFor(patchCondition(spec, n))]));

// ---------------------------------------------------------------- rectilinear

const SIDES: Array<{ side: Side; axis: 0 | 1 | 2; dir: -1 | 1 }> = [
	{ side: "xMin", axis: 0, dir: -1 },
	{ side: "xMax", axis: 0, dir: 1 },
	{ side: "yMin", axis: 1, dir: -1 },
	{ side: "yMax", axis: 1, dir: 1 },
	{ side: "zMin", axis: 2, dir: -1 },
	{ side: "zMax", axis: 2, dir: 1 },
];

/** Cells per grid interval: about `h` wide, never fewer than nMin so thin layers are resolved. */
function divisions(coords: number[][], occupied: (i: number, j: number, k: number) => boolean, spec: SimulationSpec) {
	const f = meshFactor(spec.mesh);
	const nMin = Math.max(2, Math.round(4 * f));
	const extent = Math.max(...coords.map((c) => c.at(-1)! - c[0]));
	const count = (div: number[][]) => {
		let n = 0;
		for (let k = 0; k < coords[2].length - 1; k++)
			for (let j = 0; j < coords[1].length - 1; j++)
				for (let i = 0; i < coords[0].length - 1; i++) if (occupied(i, j, k)) n += div[0][i] * div[1][j] * div[2][k];
		return n;
	};
	const start = spec.mesh.cellSizeMm ? refinedCellSizeMm(spec.mesh)! / 1000 : extent / (40 * f);
	for (let h = start; h < extent; h *= 1.25) {
		const div = coords.map((c) => c.slice(1).map((v, i) => Math.max(nMin, Math.ceil((v - c[i]) / h))));
		const cells = count(div);
		if (cells <= spec.mesh.maxCells) return { div, cells };
	}
	throw new UnsupportedError(`Even the coarsest grid exceeds maxCells (${spec.mesh.maxCells}); the geometry has too many thin features for this budget.`);
}

export function rectilinearPlan(spec: SimulationSpec, bodies: CadBody[], grid: GridResult, enclosure?: { box: Enclosure; region: string }, recordGeometry = false): MeshPlan {
	const coords = [grid.x, grid.y, grid.z];
	const n = coords.map((c) => c.length - 1);
	const zoneOf = new Map(bodies.flatMap((b) => b.indices.map((i) => [i, b] as const)));
	const at = (i: number, j: number, k: number) => grid.owner[i + n[0] * (j + n[1] * k)];
	const inGrid = (i: number, j: number, k: number) => i >= 0 && j >= 0 && k >= 0 && i < n[0] && j < n[1] && k < n[2];
	const zone = (i: number, j: number, k: number): string | undefined => {
		if (!inGrid(i, j, k)) return undefined;
		const o = at(i, j, k);
		return o >= 0 ? zoneOf.get(o)?.id : enclosure?.region;
	};
	const { div } = divisions(coords, (i, j, k) => zone(i, j, k) !== undefined, spec);

	// Extent of each body on the grid, for bodyFace selectors.
	const extremes = new Map<string, number[][]>();
	for (let k = 0; k < n[2]; k++)
		for (let j = 0; j < n[1]; j++)
			for (let i = 0; i < n[0]; i++) {
				const z = zone(i, j, k);
				if (!z) continue;
				const e = extremes.get(z) ?? [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
				[i, j, k].forEach((idx, a) => {
					e[0][a] = Math.min(e[0][a], coords[a][idx]);
					e[1][a] = Math.max(e[1][a], coords[a][idx + 1]);
				});
				extremes.set(z, e);
			}

	const ruleList = rules(spec);
	const patchFor = (region: string, side: (typeof SIDES)[number], plane: number): string => {
		for (const r of ruleList) {
			if (r.kind === "domainFace" && enclosure && r.side === side.side) {
				const bound = (side.dir > 0 ? enclosure.box.max : enclosure.box.min)[side.axis];
				if (Math.abs(plane - bound) < 1e-12) return r.name;
			}
			if (r.kind === "bodyFace" && r.body === region && r.side === side.side) {
				const e = extremes.get(region)!;
				if (Math.abs(plane - e[side.dir > 0 ? 1 : 0][side.axis]) < 1e-12) return r.name;
			}
			if (r.kind === "bodyExterior" && r.body === region) return r.name;
		}
		return EXTERIOR;
	};

	const b = new BlockMeshBuilder();
	const patchRegions = new Map<string, Set<string>>();
	const interfaces = new Set<string>();
	const mm = (v: number) => Number((v * 1000).toFixed(9));
	const metres = (p: Vec) => p.map(value => Number(num(value)) * 0.001) as Vec;
	const geometry = new Map<string, StructuredRegionGeometry>();
	if (recordGeometry) for (const [name, [min, max]] of extremes)
		geometry.set(name, { min: metres(min.map(mm) as Vec), max: metres(max.map(mm) as Vec), blocks: [], patches: Object.create(null) });
	for (let k = 0; k < n[2]; k++)
		for (let j = 0; j < n[1]; j++)
			for (let i = 0; i < n[0]; i++) {
				const z = zone(i, j, k);
				if (!z) continue;
				const lo: Vec = [mm(grid.x[i]), mm(grid.y[j]), mm(grid.z[k])];
				const hi: Vec = [mm(grid.x[i + 1]), mm(grid.y[j + 1]), mm(grid.z[k + 1])];
				const counts: Vec = [div[0][i], div[1][j], div[2][k]];
				const face = b.block(lo, hi, z, counts);
				geometry.get(z)?.blocks?.push({ min: metres(lo), max: metres(hi), divisions: counts });
				for (const side of SIDES) {
					const idx = [i, j, k];
					idx[side.axis] += side.dir;
					const neighbour = zone(idx[0], idx[1], idx[2]);
					if (neighbour === z) continue;
					const plane = coords[side.axis][[i, j, k][side.axis] + (side.dir > 0 ? 1 : 0)];
					const name = neighbour ? `${z}_to_${neighbour}` : patchFor(z, side, plane);
					const evidence = geometry.get(z);
					if (evidence) {
						const min = metres(lo), max = metres(hi);
						min[side.axis] = max[side.axis] = side.dir > 0 ? max[side.axis] : min[side.axis];
						(evidence.patches[name] ??= []).push({ axis: side.axis, min, max, divisions: counts });
					}
					if (neighbour) {
						interfaces.add([z, neighbour].sort().join("\u0000"));
						continue;
					}
					b.addFace(name, face(side.side));
					if (!patchRegions.has(name)) patchRegions.set(name, new Set());
					patchRegions.get(name)!.add(z);
				}
			}

	const patchTypes = patchTypesFor(spec, patchRegions.keys());
	const regions = regionPlans(bodies, enclosure?.region, b.cellsPerZone, patchRegions);
	return {
		mesher: "blockMesh",
		blockMeshDict: b.write(patchTypes),
		...(recordGeometry && { structuredGeometry: Object.fromEntries(geometry) }),
		regions,
		interfaces: [...interfaces].map((s) => s.split("\u0000") as [string, string]),
		patchTypes,
		cells: sum(regions),
	};
}

function regionPlans(bodies: CadBody[], fluidRegion: string | string[] | undefined, cells: Map<string, number>, patchRegions: Map<string, Set<string>>): RegionPlan[] {
	const list: Array<{ name: string; kind: "solid" | "fluid"; material: string }> = bodies.map((b) => ({ name: b.id, kind: b.role, material: b.material }));
	for (const region of typeof fluidRegion === "string" ? [fluidRegion] : fluidRegion ?? []) list.push({ name: region, kind: "fluid", material: region });
	return list
		.filter((r) => (cells.get(r.name) ?? 0) > 0)
		.map((r) => ({ ...r, cells: cells.get(r.name)!, patches: [...patchRegions].filter(([, rs]) => rs.has(r.name)).map(([p]) => p) }));
}

// ---------------------------------------------------------------- tetrahedral (gmsh)

/** Cell size for a cover-plate cavity, metres: the user's choice, else a few cells across the narrowest gap. */
export function coverCellSize(spec: SimulationSpec, layer: LayerResult): number {
	if (spec.mesh.cellSizeMm) return refinedCellSizeMm(spec.mesh)! / 1000;
	const across = { coarse: 3, medium: 4, fine: 6 }[spec.mesh.resolution] * (spec.mesh.refinement ?? 1);
	const gap = layer.minGap ?? Math.sqrt(layer.cavityArea - layer.pinArea) / 20;
	return gap / across;
}

/** Cell layers from the base to the cover for the extruded mesher. */
export function coverLayers(spec: SimulationSpec): number {
	return Math.min(60, Math.round((spec.mesh.layers ?? { coarse: 8, medium: 12, fine: 16 }[spec.mesh.resolution]) * (spec.mesh.refinement ?? 1)));
}

/** Coarsest cell size in the base, metres: well below its thickness, a few times the cavity size. */
export function baseCellSize(h: number, layer: LayerResult): number {
	const thickness = layer.floorZ - (layer.baseBottomZ ?? layer.floorZ - 4 * h);
	return Math.max(h, Math.min(4 * h, thickness / 3));
}

/** The coolant cavity as a box, metres, for the tetrahedral mesher. */
export function cavityBox(layer: LayerResult): Enclosure {
	return { min: [layer.outline.min[0], layer.outline.min[1], layer.floorZ], max: [layer.outline.max[0], layer.outline.max[1], layer.coverZ] };
}

/** Target cell size per region, metres: fine enough for each body's thinnest dimension. */
function tetSizes(spec: SimulationSpec, bodies: CadBody[], enclosure?: { box: Enclosure; region: string }, layer?: LayerResult, channels = channelsFor(spec, bodies)) {
	const f = meshFactor(spec.mesh);
	const lo = enclosure ? enclosure.box.min : ([0, 1, 2].map((k) => Math.min(...bodies.map((b) => b.cad.minMm[k] / 1000))) as Vec);
	const hi = enclosure ? enclosure.box.max : ([0, 1, 2].map((k) => Math.max(...bodies.map((b) => b.cad.maxMm[k] / 1000))) as Vec);
	const sizes: Record<string, number> = {};
	// A regular tetrahedron of edge h has volume h³/(6√2). Real counts landed within 2× of this
	// in testing: lower for blocky parts, higher where curvature refines the surface.
	const tets = (v: number, h: number) => v / (h ** 3 / (6 * Math.SQRT2));
	// Curvature: gmsh puts elements of about π·r/N on a curve of radius r (worker.py sets
	// MeshSizeFromCurvature = 36·f), so the surface of a finned part is far finer than its volume
	// size — the case that ran four hours. Two layers of tets of edge s along area A hold 12√2·A/s².
	const N = Math.max(8, Math.round(36 * f));
	const surface = (b: CadBody) => {
		const mm2 = b.cad.surfaceMm2;
		if (mm2 !== undefined && Number.isFinite(mm2) && mm2 > 0) return mm2 * 1e-6;
		const [dx, dy, dz] = [0, 1, 2].map((k) => (b.cad.maxMm[k] - b.cad.minMm[k]) / 1000);
		return 2 * (dx * dy + dy * dz + dz * dx);
	};
	const perRegion = new Map<string, number>();
	if (layer && enclosure) {
		// Cover plate: the cavity size everywhere in the layer; parts below the floor coarser.
		const h = coverCellSize(spec, layer);
		const hBase = baseCellSize(h, layer);
		for (const b of bodies) {
			const inLayer = b.cad.minMm[2] / 1000 >= layer.floorZ - 1e-9;
			sizes[b.id] = inLayer ? h : hBase;
			const pinVolume = layer.pinRegions.includes(b.id) ? layer.pinArea * layer.height : 0;
			const below = Math.max(0, b.cad.volumeMm3 * 1e-9 - pinVolume);
			perRegion.set(b.id, Math.round(tets(pinVolume, h) + tets(below, hBase) + 2.2 * (layer.cavityArea / (0.433 * h * h)) * (layer.baseRegions.includes(b.id) ? 1 : 0)));
		}
		sizes[enclosure.region] = h;
		perRegion.set(enclosure.region, Math.round(tets(layer.fluidVolume, h)));
	} else {
		const base = Math.max(...[0, 1, 2].map((k) => hi[k] - lo[k])) / (30 * f);
		const h = spec.mesh.cellSizeMm ? refinedCellSizeMm(spec.mesh)! / 1000 : base;
		for (const b of bodies) sizes[b.id] = Math.min(h, b.cad.thinnestMm / 1000 / (3 * f));
		if (enclosure) sizes[enclosure.region] = h;
		for (const b of bodies) perRegion.set(b.id, Math.round(tets(b.cad.volumeMm3 * 1e-9, sizes[b.id])));
		if (enclosure) {
			const box = enclosure.box;
			const fluidVolume = (box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]) - bodies.reduce((s, b) => s + b.cad.volumeMm3 * 1e-9, 0);
			perRegion.set(enclosure.region, Math.round(tets(fluidVolume, h)));
		}
		if (channels) {
			// Eight cells across the narrowest port at medium resolution (four at coarse: fewer leave
			// the pipe flow unresolved and SIMPLE diverges); the host as fine near its channels. The
			// cavity's volume is known only after extraction: the host's box minus its material is
			// an upper bound (exact for a block-shaped host).
			const hc = Math.min(h, channels.minDiameterMm / 1000 / (8 * f));
			sizes[channels.region] = hc;
			for (const id of channels.hostIds) sizes[id] = Math.min(sizes[id], 2 * hc);
			const host = bodies.filter((b) => channels.hostIds.includes(b.id));
			const cavity = host.reduce((s, b) => s + ([0, 1, 2].reduce((v, k) => v * (b.cad.maxMm[k] - b.cad.minMm[k]), 1) - b.cad.volumeMm3) * 1e-9, 0);
			perRegion.set(channels.region, Math.round(tets(Math.max(cavity, 0), hc)));
			for (const b of host) perRegion.set(b.id, Math.round(tets(b.cad.volumeMm3 * 1e-9, sizes[b.id])));
		}
	}
	// Floor under curvature refinement; must match the value the job carries (see tetJob).
	if (spec.exteriorAir) {
		const air = exteriorAirFor(spec, bodies)!;
		const h = spec.mesh.cellSizeMm ? refinedCellSizeMm(spec.mesh)! / 1000 : Math.max(...[0, 1, 2].map(k => air.box.max[k] - air.box.min[k])) / (30 * f);
		sizes[air.region] = h;
		const upperVolume = [0, 1, 2].reduce((v, k) => v * (air.box.max[k] - air.box.min[k]), 1);
		perRegion.set(air.region, Math.round(tets(upperVolume, h)));
	}
	const minSize = 0.25 * Math.min(...Object.values(sizes));
	let shell = 0;
	for (const b of bodies) {
		// Only curved bodies: every face of a box is flat, so curvature refinement does not touch it.
		if (b.cad.boxShaped) continue;
		const s = Math.max(minSize, (Math.PI * (b.cad.thinnestMm / 1000)) / (2 * N));
		const near = (12 * Math.SQRT2 * surface(b)) / s ** 2;
		shell += near;
		if (b.role === "solid") perRegion.set(b.id, Math.max(perRegion.get(b.id) ?? 0, Math.round(near)));
	}
	if (enclosure && shell > 0) {
		// Surface triangles are shared, so roughly half of the refined shell lands in the fluid.
		perRegion.set(enclosure.region, Math.round((perRegion.get(enclosure.region) ?? 0) + 0.5 * shell));
	}
	// Boundary-layer grading: the coolant's cells next to its walls are up to three times smaller,
	// over three of its cells (about twice the coolant's count for typical channels and pin fields).
	const fluidRegion = enclosure?.region ?? channels?.region;
	if (spec.mesh.boundaryLayers && fluidRegion && perRegion.has(fluidRegion)) perRegion.set(fluidRegion, 2 * perRegion.get(fluidRegion)!);
	// Refinement zones: each box (clipped to the model) at its own size, added to the counts.
	const bodyLo = [0, 1, 2].map((k) => Math.min(...bodies.map((b) => b.cad.minMm[k])));
	const bodyHi = [0, 1, 2].map((k) => Math.max(...bodies.map((b) => b.cad.maxMm[k])));
	const zoneLo = enclosure ? enclosure.box.min.map((v) => v * 1000) : bodyLo;
	const zoneHi = enclosure ? enclosure.box.max.map((v) => v * 1000) : bodyHi;
	let zones = 0;
	for (const z of spec.mesh.refinementZones ?? []) {
		const v = [0, 1, 2].reduce((acc, k) => acc * Math.max(0, Math.min(z.maxMm[k], zoneHi[k]) - Math.max(z.minMm[k], zoneLo[k])), 1) * 1e-9;
		zones += tets(v, z.cellSizeMm / 1000 / (spec.mesh.refinement ?? 1));
	}
	if (zones > 0) perRegion.set(fluidRegion ?? bodies[0].id, Math.round((perRegion.get(fluidRegion ?? bodies[0].id) ?? 0) + zones));
	const estimate = [...perRegion.values()].reduce((a, b) => a + b, 0);
	return { sizes, perRegion, estimate, minSize, shellShare: estimate > 0 ? shell / estimate : 0 };
}

/** Cell counts only, without meshing: for resource estimates before the case exists. */
export function estimatedTetPlan(spec: SimulationSpec, bodies: CadBody[], enclosure?: { box: Enclosure; region: string }, layer?: LayerResult): MeshPlan {
	const { perRegion, shellShare, minSize } = tetSizes(spec, bodies, enclosure, layer);
	const regions = regionPlans(bodies, [enclosure?.region, channelsFor(spec, bodies)?.region, spec.exteriorAir?.material].filter((s): s is string => !!s), perRegion, new Map());
	const notes: string[] = [];
	if (spec.fluidDomain?.kind === "internalChannels") notes.push("The coolant's cell count is an upper bound until the channels are extracted (the host's bounding box minus its material).");
	if (shellShare > 0.5) {
		notes.push(
			`Most of these cells (${Math.round(100 * shellShare)} %) sit in the refined layer along curved faces: ` +
				`gmsh puts elements of about ${(minSize * 1e3).toPrecision(2)} mm there. A coarser resolution grows that floor and shrinks the mesh quickly.`,
		);
	}
	return { mesher: "gmshToFoam", regions, interfaces: [], patchTypes: {}, cells: sum(regions), notes };
}

export function tetJob(spec: SimulationSpec, bodies: CadBody[], enclosure: { box: Enclosure; region: string } | undefined, file: string, msh: string, layer?: LayerResult, previewOnly = false): TetMeshJob {
	const { sizes, estimate, minSize, shellShare } = tetSizes(spec, bodies, enclosure, layer);
	if (!previewOnly && estimate > spec.mesh.maxCells) {
		throw new UnsupportedError(
			`A tetrahedral mesh needs about ${estimate} cells, over maxCells (${spec.mesh.maxCells})` +
				(shellShare > 0.5 ? `; ${Math.round(100 * shellShare)} % of them are in the refined layer along curved faces` : "") +
				`. Thin curved parts are expensive; consider a coarser resolution${layer ? " or the extruded mesher" : ""}.`,
		);
	}
	const cover = spec.fluidDomain?.kind === "coverPlate" ? spec.fluidDomain : undefined;
	return {
		file,
		bodies: bodyIndices(bodies),
		enclosure: enclosure?.box,
		exteriorAir: exteriorAirFor(spec, bodies) ? { region: spec.exteriorAir!.material, enclosure: exteriorAirFor(spec, bodies)!.box } : undefined,
		fluidRegion: enclosure?.region,
		ports: cover?.ports.map((p) => ({ name: p.id, center: [p.xMm / 1000, p.yMm / 1000], diameter: p.diameterMm / 1000 })),
		...(channelsFor(spec, bodies) ? { channels: channelsFor(spec, bodies)!.job, fluidRegion: channelsFor(spec, bodies)!.region } : {}),
		...wallAndZones(spec, sizes, enclosure?.region ?? channelsFor(spec, bodies)?.region),
		patches: rules(spec, cover),
		sizes,
		curvatureElements: Math.round(36 * meshFactor(spec.mesh)),
		minSize,
		msh,
	};
}

/**
 * Boundary-layer grading and refinement zones for the tetrahedral mesher (metres). Next to the
 * coolant's walls cells start at a third of the coolant's size and grow to it over three cells;
 * zones are boxes at their own size. Both follow the mesh study's refinement.
 */
export function wallAndZones(spec: SimulationSpec, sizes: Record<string, number>, fluidRegion?: string): Pick<TetMeshJob, "wallRefinement" | "zones"> {
	const f = spec.mesh.refinement ?? 1;
	const h = fluidRegion ? sizes[fluidRegion] : undefined;
	return {
		...(spec.mesh.boundaryLayers && h ? { wallRefinement: { size: h / 3, thickness: 3 * h } } : {}),
		...(spec.mesh.refinementZones?.length ? { zones: spec.mesh.refinementZones.map((z) => ({ name: z.id, min: z.minMm.map((v) => v / 1000) as Vec, max: z.maxMm.map((v) => v / 1000) as Vec, size: z.cellSizeMm / 1000 / f })) } : {}),
	};
}

export function tetPlan(spec: SimulationSpec, bodies: CadBody[], result: TetMeshResult, enclosure?: { region: string }): MeshPlan {
	const cells = new Map(Object.entries(result.cells));
	const patchRegions = new Map(Object.entries(result.patches).map(([p, rs]) => [p, new Set(rs)]));
	const regions = regionPlans(bodies, [enclosure?.region, channelsFor(spec, bodies)?.region, spec.exteriorAir?.material].filter((s): s is string => !!s), cells, patchRegions);
	return {
		mesher: "gmshToFoam",
		mshFile: "mesh.msh",
		regions,
		interfaces: result.interfaces,
		...(result.interfaceFaces ? { interfaceFaces: result.interfaceFaces } : {}),
		...(result.notes?.length ? { notes: [...result.notes] } : {}),
		patchTypes: patchTypesFor(spec, patchRegions.keys()),
		cells: sum(regions),
	};
}

// ---------------------------------------------------------------- extruded (cover plate)

function coverOf(spec: SimulationSpec): CoverPlate {
	const fd = spec.fluidDomain;
	if (fd?.kind !== "coverPlate") throw new UnsupportedError("The extruded mesher needs a coverPlate fluid domain.");
	return fd;
}

/** The layer analysis job; with sizes (metres), the worker also counts cross-section triangles. */
export const quadsIn = (spec: SimulationSpec) => spec.mesh.mesher === "extrudedHex";

export function layerJob(spec: SimulationSpec, bodies: CadBody[], file: string, sizes: number[] = [], baseSize?: number): LayerJob {
	const cover = coverOf(spec);
	const o = cover.outline;
	return {
		file,
		bodies: bodyIndices(bodies),
		fluidRegion: cover.material,
		outline: o.kind === "auto" ? { kind: "auto", margin: o.marginMm / 1000 } : { kind: "rectangle", min: [o.xMinMm / 1000, o.yMinMm / 1000], max: [o.xMaxMm / 1000, o.yMaxMm / 1000] },
		ports: cover.ports.map((p) => ({ name: p.id, center: [p.xMm / 1000, p.yMm / 1000], diameter: p.diameterMm / 1000 })),
		sizes,
		shapes: [quadsIn(spec) ? "quads" : "triangles"],
		baseSize: baseSize ?? (sizes.length > 0 ? 4 * Math.max(...sizes) : 0),
	};
}

export function extrudeJob(spec: SimulationSpec, bodies: CadBody[], file: string, msh: string, layer: LayerResult): ExtrudeJob {
	const h = coverCellSize(spec, layer);
	// Boundary layers: the layers crowd more strongly toward the floor and the cover (0.5 is the
	// usual blend of uniform and cosine spacing; 0.85 is nearly cosine: about 2.5 times thinner next to the walls).
	return { ...layerJob(spec, bodies, file), size: h, layers: coverLayers(spec), quads: quadsIn(spec), baseSize: baseCellSize(h, layer), patches: rules(spec, coverOf(spec)), msh, ...(spec.mesh.boundaryLayers ? { clustering: 0.85 } : {}) };
}

export function estimatedExtrudedPlan(spec: SimulationSpec, bodies: CadBody[], layer: LayerResult): MeshPlan {
	if (layer.counts.length === 0) throw new Error("The layer analysis has no triangle counts.");
	const model = { counts: layer.counts, baseVolume: layer.baseVolume, baseThickness: layer.floorZ - (layer.baseBottomZ ?? layer.floorZ), cavityArea: layer.cavityArea };
	const c = extrudedEstimate(model, coverCellSize(spec, layer), coverLayers(spec), quadsIn(spec));
	const cover = coverOf(spec);
	const cells = new Map<string, number>([[cover.material, c.coolant]]);
	// Pins and base may be one region or several; split by role.
	for (const r of layer.pinRegions) cells.set(r, (cells.get(r) ?? 0) + Math.round(c.pins / layer.pinRegions.length));
	for (const r of layer.baseRegions) cells.set(r, (cells.get(r) ?? 0) + Math.round(c.base / layer.baseRegions.length));
	const regions = regionPlans(bodies, cover.material, cells, new Map());
	return { mesher: "gmshToFoam", regions, interfaces: [], patchTypes: {}, cells: sum(regions) };
}

export function extrudedPlan(spec: SimulationSpec, bodies: CadBody[], result: ExtrudeResult): MeshPlan {
	const cells = new Map(Object.entries(result.cells));
	const patchRegions = new Map(Object.entries(result.patches).map(([p, rs]) => [p, new Set(rs)]));
	const regions = regionPlans(bodies, coverOf(spec).material, cells, patchRegions);
	return {
		mesher: "gmshToFoam",
		mshFile: "mesh.msh",
		regions,
		interfaces: result.interfaces,
		patchTypes: patchTypesFor(spec, patchRegions.keys()),
		cells: sum(regions),
	};
}

