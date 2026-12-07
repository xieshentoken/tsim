/**
 * CalculiX results → the numbers the user asked for, and checks against physics.
 *
 * Thermal: junction temperature, junction-to-ambient and junction-to-case resistance, TIM
 * resistance (K/W and K·mm²/W) with the heat that actually crosses it, energy balance from
 * the film heat on every outer face. Mechanical: cover warpage (peak-to-valley after removing
 * a best-fit plane, and centre-to-corner bow), bond-line thickness under load, von Mises
 * stress per part (maximum and 99th percentile: maxima sit at sharp corners where the elastic
 * solution is singular), and peel/shear stress at the interfaces.
 *
 * References: the TIM as 1D conduction (BLT/k), a layer stack's 1D series resistance, and for
 * a two-layer stack at uniform temperature Timoshenko's bimetal curvature and, for a thin
 * film, Stoney's film stress.
 */
import type { LayeredStack, LidStack, Probe, SimulationSpec, SolidMaterial } from "../../spec/schema.ts";
import type { ProbeReading } from "../probes.ts";
import type { MetricValue, VerificationCheck } from "../types.ts";
import { type InterfaceSets, faceNodes, partMaterials } from "./deck.ts";
import { type HexMesh, FACE_NODES } from "./mesh.ts";
import type { LoadStep } from "./history.ts";
import { hasCreep } from "./materials.ts";
import { conductionRise, kAt } from "../../spec/tables.ts";
import { alongZ, zConductivity } from "../../spec/anisotropy.ts";
import { lastCycleIncrement, peeqStats, plasticChecks, residualStep } from "./plastic.ts";
import { type MappingReport, mappingCheck } from "./mapping.ts";
import { type DatResults, type FrdResults, vonMises } from "./results.ts";
import { calculixSurfacePower } from "./surface-power.ts";

const round = (x: number, d = 4) => Number(x.toPrecision(d));

export interface CcxRun {
	spec: SimulationSpec;
	mesh: HexMesh;
	frd: FrdResults;
	dat: DatResults;
	interfaces: InterfaceSets;
	fixedTemperatureSets: string[];
	/** Solver finished without errors, and its iterations. */
	solved: boolean;
	iterations: number;
	log: string;
	/** Temperatures from an OpenFOAM run (coupled case): its heat flows and the mapping check. */
	thermal?: ThermalSource;
	/** Load history (plasticity or power cycles): every step's results; frd/dat above are the last operating step. */
	history?: StepResults[];
}

export interface StepResults {
	step: LoadStep;
	frd: FrdResults;
	dat: DatResults;
}

export interface ThermalSource {
	solver: "openfoam";
	runId: string;
	/** Heat the sources put in, W. */
	inputW: number;
	/** Lid stack: heat leaving the die and the TIM directly to the air (not through the TIM's top), W. */
	bypassW?: number;
	/** Box-grid stress meshes: how the temperatures were interpolated (CAD parts use OpenFOAM's mesh itself). */
	mapping?: MappingReport;
}

const solid = (spec: SimulationSpec, part: string) => {
	const material = partMaterials(spec).find(([p]) => p === part)?.[1];
	return spec.materials[material ?? ""] as SolidMaterial;
};

const T = (r: CcxRun, node: number) => r.frd.temperature![r.frd.index.get(node)!];
const U = (r: CcxRun, node: number, c: number) => r.frd.displacement?.[3 * r.frd.index.get(node)! + c] ?? 0;
const xyz = (m: HexMesh, node: number): [number, number, number] => [m.nodes[3 * (node - 1)], m.nodes[3 * (node - 1) + 1], m.nodes[3 * (node - 1) + 2]];

/** Area-weighted mean of a nodal value over a quadratic face: corners −1/12, mid-sides 1/3. */
function faceMean(mesh: HexMesh, elem: number, face: 1 | 2 | 3 | 4 | 5 | 6, value: (n: number) => number): number {
	const base = 20 * (elem - 1);
	const { corners, mids } = FACE_NODES[face];
	let s = 0;
	for (const c of corners) s -= value(mesh.elements[base + c]) / 12;
	for (const c of mids) s += value(mesh.elements[base + c]) / 3;
	return s;
}

function elementCentre(mesh: HexMesh, e: number): [number, number, number] {
	const [i, j, k] = [mesh.cells[3 * (e - 1)], mesh.cells[3 * (e - 1) + 1], mesh.cells[3 * (e - 1) + 2]];
	return [(mesh.x[i] + mesh.x[i + 1]) / 2, (mesh.y[j] + mesh.y[j + 1]) / 2, (mesh.z[k] + mesh.z[k + 1]) / 2];
}

const fmtAt = (c: number[]) => `(${c.map((v) => round(v, 3)).join(", ")}) mm`;

// ---------------------------------------------------------------- thermal

function heatInput(spec: SimulationSpec, mesh: HexMesh): number {
	let q = spec.heatSources.reduce((s, h) => s + h.powerW, 0);
	for (const b of spec.boundaries) {
		if (b.condition.kind === "surfacePower") { q += b.condition.powerW; continue; }
		if (b.where.kind !== "faceGroup" || b.condition.kind !== "heatFlux") continue;
		const id = b.where.id;
		const area = mesh.exterior.filter((x) => x.group === id).reduce((s, x) => s + x.areaMm2, 0) * 1e-6;
		q += b.condition.wPerM2 * area;
	}
	return q;
}

/** Heat leaving through convective faces of the given groups (all if omitted), W. */
function filmHeat(r: CcxRun, groups?: string[]): number {
	let q = 0;
	for (const b of r.spec.boundaries) {
		if (b.where.kind !== "faceGroup" || b.condition.kind !== "convective") continue;
		const id = b.where.id;
		if (groups && !groups.includes(id)) continue;
		const c = b.condition;
		for (const x of r.mesh.exterior.filter((f) => f.group === id)) {
			q += c.hWPerM2K * x.areaMm2 * 1e-6 * (faceMean(r.mesh, x.elem, x.face, (n) => T(r, n)) - c.ambientTemperatureC);
		}
	}
	return q;
}

function energyBalance(r: CcxRun) {
	const inW = heatInput(r.spec, r.mesh);
	let outW = filmHeat(r);
	// RFL at prescribed temperatures: heat the boundary supplies (positive) or removes (negative).
	for (const s of r.fixedTemperatureSets) outW -= r.dat.heatFlow.get(s) ?? 0;
	return { inW, outW, imbalancePercent: (100 * Math.abs(inW - outW)) / Math.max(Math.abs(inW), Math.abs(outW), 1e-12) };
}

const ambientC = (spec: SimulationSpec) => {
	const temps = spec.boundaries.flatMap((b) => (b.condition.kind === "convective" ? [b.condition.ambientTemperatureC] : b.condition.kind === "fixedTemperature" ? [b.condition.temperatureC] : []));
	return temps.length ? Math.min(...temps) : undefined;
};

function partNodes(mesh: HexMesh, part: string): Set<number> {
	const p = mesh.parts.indexOf(part);
	const out = new Set<number>();
	for (let e = 0; e < mesh.elementPart.length; e++) if (mesh.elementPart[e] === p) for (let k = 0; k < 20; k++) out.add(mesh.elements[20 * e + k]);
	return out;
}

/**
 * Sensor points on a CalculiX mesh: the nearest node's temperature, with its distance stated. A
 * point outside the mesh's bounding box is outside the model.
 */
export function ccxProbeReadings(r: CcxRun, probes: Probe[], source: ProbeReading["source"]): ProbeReading[] {
	const n = r.mesh.nodes.length / 3;
	const lo = [Infinity, Infinity, Infinity];
	const hi = [-Infinity, -Infinity, -Infinity];
	for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
		lo[k] = Math.min(lo[k], r.mesh.nodes[3 * i + k]);
		hi[k] = Math.max(hi[k], r.mesh.nodes[3 * i + k]);
	}
	return probes.map((p) => {
		const base = { name: p.name, pointMm: [p.pointMm[0], p.pointMm[1], p.pointMm[2]] as [number, number, number], ...(p.measuredC !== undefined ? { measuredC: p.measuredC } : {}), ...(p.uncertaintyK !== undefined ? { uncertaintyK: p.uncertaintyK } : {}), ...(p.note ? { note: p.note } : {}), source };
		if (p.pointMm.some((x, k) => x < lo[k] - 1e-6 || x > hi[k] + 1e-6)) return base;
		let best = { d: Infinity, node: 0 };
		for (const node of r.frd.index.keys()) {
			const c = xyz(r.mesh, node);
			const d = Math.hypot(c[0] - p.pointMm[0], c[1] - p.pointMm[1], c[2] - p.pointMm[2]);
			if (d < best.d) best = { d, node };
		}
		return best.node ? { ...base, region: nodePart(r.mesh, best.node) ?? "solid", valueC: T(r, best.node), method: `nearest node, ${round(best.d, 3)} mm away` } : base;
	});
}

/** The first part (mesh order) with an element on the node; a node on an interface belongs to both. */
function nodePart(mesh: HexMesh, node: number): string | undefined {
	if (!mesh.parts || !mesh.elementPart || !mesh.elements) return undefined;
	const n = mesh.elements.length / mesh.elementPart.length;
	const parts = new Set<number>();
	for (let e = 0; e < mesh.elementPart.length; e++) {
		for (let k = 0; k < n; k++) if (mesh.elements[n * e + k] === node) parts.add(mesh.elementPart[e]);
	}
	const names = [...parts].sort((a, b) => a - b).map((p) => mesh.parts[p]);
	return names.length ? names.join("/") : undefined;
}

function hottest(r: CcxRun, part?: string) {
	let best = { T: -Infinity, node: 0 };
	const nodes = part ? partNodes(r.mesh, part) : r.frd.index.keys();
	for (const n of nodes) {
		const t = T(r, n);
		if (t > best.T) best = { T: t, node: n };
	}
	return best;
}

const zIndex = (mesh: HexMesh, z: number) => mesh.z.findIndex((v) => Math.abs(v - z) < 1e-9);

/** Mean temperature over the faces of `part` elements facing +z at plane z (area-weighted). */
function surfaceMeanT(r: CcxRun, part: string, z: number, face: 1 | 2): { T: number; areaMm2: number } {
	const p = r.mesh.parts.indexOf(part);
	let sum = 0;
	let area = 0;
	for (let e = 1; e <= r.mesh.elementPart.length; e++) {
		if (r.mesh.elementPart[e - 1] !== p) continue;
		const [i, j, k] = [r.mesh.cells[3 * (e - 1)], r.mesh.cells[3 * (e - 1) + 1], r.mesh.cells[3 * (e - 1) + 2]];
		const zf = face === 2 ? r.mesh.z[k + 1] : r.mesh.z[k];
		if (Math.abs(zf - z) > 1e-9) continue;
		const a = (r.mesh.x[i + 1] - r.mesh.x[i]) * (r.mesh.y[j + 1] - r.mesh.y[j]);
		sum += a * faceMean(r.mesh, e, face, (n) => T(r, n));
		area += a;
	}
	return { T: sum / area, areaMm2: area };
}

interface LidThermal {
	P: number;
	tj: number;
	tjAt: [number, number, number];
	ambient?: number;
	tCase: number;
	timDeltaT: number;
	timHeat: number;
	dieArea: number;
}

const power = (r: CcxRun) => r.thermal?.inputW ?? heatInput(r.spec, r.mesh);

function lidThermal(r: CcxRun, g: LidStack): LidThermal {
	const P = power(r);
	const hot = hottest(r, g.die.id);
	const zDie = g.die.thicknessMm;
	const zTim = zDie + g.tim.gapMm;
	const dieTop = surfaceMeanT(r, g.die.id, zDie, 2);
	const timTop = surfaceMeanT(r, g.tim.id, zTim, 2);
	const kTop = 2 * zIndex(r.mesh, zTim + g.lid.thicknessMm);
	const i0 = r.mesh.x.findIndex((v) => Math.abs(v) < 1e-9);
	const j0 = r.mesh.y.findIndex((v) => Math.abs(v) < 1e-9);
	const centre = r.mesh.nodeAt(2 * i0, 2 * j0, kTop);
	// Heat that reaches the TIM: the power minus what leaves the die and TIM directly to the air. With a
	// substrate much of it goes down instead: then the heat conducted through the TIM itself.
	const bypass = r.thermal ? (r.thermal.bypassW ?? 0) : filmHeat(r, ["dieBottom", "dieSides", "timSides"]);
	const timHeat = g.substrate ? timConduction(r, g) : P - bypass;
	return { P, tj: hot.T, tjAt: xyz(r.mesh, hot.node), ambient: ambientC(r.spec), tCase: T(r, centre), timDeltaT: dieTop.T - timTop.T, timHeat, dieArea: dieTop.areaMm2 };
}

/**
 * Heat conducted up through the TIM, W: for each TIM element k(T)·A·(mean bottom − mean top face
 * temperature)/dz (exact for the element's field by the divergence theorem), averaged over the
 * elements stacked through the gap.
 */
function timConduction(r: CcxRun, g: LidStack): number {
	const m = solid(r.spec, g.tim.id);
	const p = r.mesh.parts.indexOf(g.tim.id);
	let sum = 0;
	for (let e = 1; e <= r.mesh.elementPart.length; e++) {
		if (r.mesh.elementPart[e - 1] !== p) continue;
		const [i, j, k] = [r.mesh.cells[3 * (e - 1)], r.mesh.cells[3 * (e - 1) + 1], r.mesh.cells[3 * (e - 1) + 2]];
		const A = (r.mesh.x[i + 1] - r.mesh.x[i]) * (r.mesh.y[j + 1] - r.mesh.y[j]) * 1e-6;
		const dz = (r.mesh.z[k + 1] - r.mesh.z[k]) * 1e-3;
		const Tb = faceMean(r.mesh, e, 1, (n) => T(r, n));
		const Tt = faceMean(r.mesh, e, 2, (n) => T(r, n));
		sum += (kAt(alongZ(m.conductivity), (Tb + Tt) / 2) * A * (Tb - Tt)) / dz;
	}
	const layers = r.mesh.layers.find((l) => l.parts.length === 1 && l.parts[0] === g.tim.id)?.n ?? 1;
	return sum / layers;
}

// ---------------------------------------------------------------- mechanical

interface Warpage {
	pvUm: number;
	bowUm: number;
	maxUzUm: number;
	minUzUm: number;
}

/** Cover top (lid stack) or stack top: peak-to-valley after a best-fit plane, and centre-to-corner bow. */
/** Warpage of the top plane (cover or stack top), or of the bottom plane (a package's substrate). */
function warpage(r: CcxRun, plane: "top" | "bottom" = "top"): Warpage | undefined {
	if (!r.frd.displacement) return undefined;
	const zPlane = plane === "top" ? r.mesh.z[r.mesh.z.length - 1] : r.mesh.z[0];
	const pts: Array<[number, number, number]> = [];
	for (const n of r.frd.index.keys()) {
		const p = xyz(r.mesh, n);
		if (Math.abs(p[2] - zPlane) < 1e-9) pts.push([p[0], p[1], U(r, n, 2) * 1e6]);
	}
	// Least-squares plane uz = a + b·x + c·y.
	let [s1, sx, sy, sxx, syy, sxy, sz, sxz, syz] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
	for (const [x, y, z] of pts) {
		s1++, (sx += x), (sy += y), (sxx += x * x), (syy += y * y), (sxy += x * y), (sz += z), (sxz += x * z), (syz += y * z);
	}
	const A = [[s1, sx, sy], [sx, sxx, sxy], [sy, sxy, syy]];
	const bvec = [sz, sxz, syz];
	const det = (m: number[][]) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
	const D = det(A);
	const col = (k: number) => A.map((row, i) => row.map((v, j) => (j === k ? bvec[i] : v)));
	const [a, b, c] = [det(col(0)) / D, det(col(1)) / D, det(col(2)) / D];
	const res = pts.map(([x, y, z]) => ({ x, y, r: z - (a + b * x + c * y), z }));
	const pv = Math.max(...res.map((p) => p.r)) - Math.min(...res.map((p) => p.r));
	const xs = [Math.min(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[0]))];
	const ys = [Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[1]))];
	const near = (px: number, py: number) => res.reduce((best, p) => ((p.x - px) ** 2 + (p.y - py) ** 2 < (best.x - px) ** 2 + (best.y - py) ** 2 ? p : best));
	const centre = near(0, 0).r;
	const corners = [near(xs[0], ys[0]), near(xs[1], ys[0]), near(xs[0], ys[1]), near(xs[1], ys[1])].map((p) => p.r);
	return { pvUm: pv, bowUm: centre - corners.reduce((s, v) => s + v, 0) / 4, maxUzUm: Math.max(...pts.map((p) => p[2])), minUzUm: Math.min(...pts.map((p) => p[2])) };
}

/** Bond-line thickness under load: nominal gap plus the cover's displacement minus the die's, µm. */
function bondLine(r: CcxRun, g: LidStack) {
	if (!r.frd.displacement) return undefined;
	const kDie = 2 * zIndex(r.mesh, g.die.thicknessMm);
	const kLid = 2 * zIndex(r.mesh, g.die.thicknessMm + g.tim.gapMm);
	const values: Array<{ blt: number; at: [number, number] }> = [];
	for (let I = 0; I < 2 * r.mesh.x.length - 1; I++)
		for (let J = 0; J < 2 * r.mesh.y.length - 1; J++) {
			const a = r.mesh.nodeAt(I, J, kDie);
			const b = r.mesh.nodeAt(I, J, kLid);
			if (!a || !b) continue;
			const p = xyz(r.mesh, a);
			if (Math.abs(p[0]) > g.die.xMm / 2 + 1e-9 || Math.abs(p[1]) > g.die.yMm / 2 + 1e-9) continue;
			values.push({ blt: g.tim.gapMm * 1000 + (U(r, b, 2) - U(r, a, 2)) * 1e6, at: [p[0], p[1]] });
		}
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((p, q) => p.blt - q.blt);
	const centre = values.reduce((best, v) => (v.at[0] ** 2 + v.at[1] ** 2 < best.at[0] ** 2 + best.at[1] ** 2 ? v : best));
	return { nominal: g.tim.gapMm * 1000, min: sorted[0], max: sorted.at(-1)!, mean: values.reduce((s, v) => s + v.blt, 0) / values.length, centre: centre.blt };
}

/** von Mises over a part's integration points: maximum (with location) and 99th percentile, MPa. */
function partVonMises(r: CcxRun, part: string) {
	const set = r.dat.stress.get(`E${part.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`);
	if (!set) return undefined;
	const all: number[] = [];
	let max = { vm: -1, elem: 0 };
	for (const [e, ips] of set) {
		for (const ip of ips) {
			const vm = vonMises(ip) / 1e6;
			all.push(vm);
			if (vm > max.vm) max = { vm, elem: e };
		}
	}
	all.sort((a, b) => a - b);
	return { max: max.vm, at: elementCentre(r.mesh, max.elem), p99: all[Math.floor(0.99 * (all.length - 1))] };
}

/** Peel (normal) and shear stress at an interface, from the integration points next to it, MPa. */
function interfaceStress(r: CcxRun, name: string) {
	const itf = r.interfaces[name];
	if (!itf) return undefined;
	const [pa, pb] = name.split("/");
	const E = (p: string) => solid(r.spec, p)?.mechanical?.youngsModulusGPa ?? Infinity;
	// The softer side carries the same traction with smaller in-plane stresses, so it reads cleaner.
	const useA = E(pa) <= E(pb);
	const set = r.dat.stress.get(useA ? itf.a : itf.b);
	if (!set) return undefined;
	const other = useA ? pb : pa;
	const normals: Array<{ v: number; e: number }> = [];
	const shears: Array<{ v: number; e: number }> = [];
	for (const [e, ips] of set) {
		const [i, j, k] = [r.mesh.cells[3 * (e - 1)], r.mesh.cells[3 * (e - 1) + 1], r.mesh.cells[3 * (e - 1) + 2]];
		const otherAt = (di: number, dj: number, dk: number) => {
			const nb = r.mesh.elementAt(i + di, j + dj, k + dk);
			return nb && r.mesh.parts[r.mesh.elementPart[nb - 1]] === other;
		};
		// Integration points 1–8: ξ fastest, then η, then ζ (each −, +).
		const pick = (axis: 0 | 1 | 2, sign: 1 | -1) => [0, 1, 2, 3, 4, 5, 6, 7].filter((ip) => ((ip >> axis) & 1) === (sign > 0 ? 1 : 0));
		const dirs: Array<[0 | 1 | 2, 1 | -1]> = itf.normal === 2 ? [[2, 1], [2, -1]] : [[0, 1], [0, -1], [1, 1], [1, -1]];
		for (const [axis, sign] of dirs) {
			const d = [0, 0, 0];
			d[axis] = sign;
			if (!otherAt(d[0], d[1], d[2])) continue;
			for (const ip of pick(axis, sign)) {
				const s = ips[ip];
				if (!s) continue;
				const [sxx, syy, szz, sxy, sxz, syz] = s;
				const n = axis === 0 ? sxx : axis === 1 ? syy : szz;
				const t = axis === 0 ? Math.hypot(sxy, sxz) : axis === 1 ? Math.hypot(sxy, syz) : Math.hypot(sxz, syz);
				normals.push({ v: n / 1e6, e });
				shears.push({ v: t / 1e6, e });
			}
		}
	}
	if (normals.length === 0) return undefined;
	const peel = normals.reduce((a, b) => (Math.abs(b.v) > Math.abs(a.v) ? b : a));
	const tens = normals.reduce((a, b) => (b.v > a.v ? b : a));
	const shear = shears.reduce((a, b) => (b.v > a.v ? b : a));
	const p99 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(0.99 * (xs.length - 1))];
	return {
		peak: peel,
		maxTension: tens,
		maxShear: shear,
		p99Normal: p99(normals.map((x) => Math.abs(x.v))),
		p99Shear: p99(shears.map((x) => x.v)),
		readFrom: useA ? pa : pb,
	};
}

// ---------------------------------------------------------------- metrics

export function ccxMetrics(r: CcxRun, wanted: string[]): MetricValue[] {
	const out: MetricValue[] = [];
	const g = r.spec.geometry;
	const lid = g.kind === "lidStack" ? lidThermal(r, g) : undefined;
	const P = power(r);
	const amb = ambientC(r.spec);
	const hot = hottest(r, g.kind === "lidStack" ? g.die.id : undefined);
	for (const m of wanted) {
		switch (m) {
			case "maxTemperature":
				out.push({ metric: m, value: round(hot.T, 5), unit: "°C", where: `${g.kind === "lidStack" ? "junction (hottest point of the die)" : "hottest point"} at ${fmtAt(xyz(r.mesh, hot.node))}` });
				break;
			case "thermalResistance":
				if (amb !== undefined && P > 0) out.push({ metric: m, value: round((hot.T - amb) / P), unit: "K/W", where: `junction to ambient (${amb} °C), for ${round(P)} W` });
				break;
			case "junctionToCaseResistance":
				if (lid) out.push({ metric: m, value: round((lid.tj - lid.tCase) / lid.P), unit: "K/W", where: `hottest die point to the cover-top centre (${round(lid.tCase, 5)} °C)` });
				break;
			case "timResistance":
				if (lid && lid.timHeat > 0) {
					const R = lid.timDeltaT / lid.timHeat;
					out.push({ metric: m, value: round(R), unit: "K/W", where: `mean die-top to mean cover-bottom temperature over the heat crossing the TIM (${round(lid.timHeat)} W of ${round(lid.P)} W)` });
					out.push({ metric: m, value: round(R * lid.dieArea), unit: "K·mm²/W", where: `per area (× die area ${round(lid.dieArea)} mm²)` });
				}
				break;
			case "bondLineThickness":
				if (g.kind === "lidStack") {
					out.push({ metric: m, value: round(g.tim.gapMm * 1000), unit: "µm", where: "nominal (the gap)" });
					const b = bondLine(r, g);
					if (b) {
						out.push({ metric: m, value: round(b.mean, 5), unit: "µm", where: "mean under operating deformation" });
						out.push({ metric: m, value: round(b.min.blt, 5), unit: "µm", where: `minimum, at ${fmtAt(b.min.at)}` });
						out.push({ metric: m, value: round(b.max.blt, 5), unit: "µm", where: `maximum, at ${fmtAt(b.max.at)}` });
					}
				}
				break;
			case "warpage": {
				const w = warpage(r);
				if (w) {
					const what = g.kind === "lidStack" ? "cover top" : "stack top";
					out.push({ metric: m, value: round(w.pvUm, 4), unit: "µm", where: `${what}, peak-to-valley after removing the best-fit plane` });
					out.push({ metric: m, value: round(w.bowUm, 4), unit: "µm", where: `${what}, centre minus corners (${w.bowUm >= 0 ? "centre higher: convex, dome" : "centre lower: concave, bowl"})` });
				}
				// A package's warpage (JEDEC): the substrate's bottom, as it would sit on a board.
				const pkg = g.kind === "lidStack" && g.substrate ? warpage(r, "bottom") : undefined;
				if (pkg) {
					out.push({ metric: m, value: round(pkg.pvUm, 4), unit: "µm", where: "substrate bottom (package warpage), peak-to-valley after removing the best-fit plane" });
					out.push({ metric: m, value: round(pkg.bowUm, 4), unit: "µm", where: `substrate bottom, centre minus corners (${pkg.bowUm >= 0 ? "centre higher: the package smiles, concave seen from below" : "centre lower: the package frowns, convex seen from below"})` });
				}
				break;
			}
			case "vonMisesStress":
				for (const part of r.mesh.parts) {
					const v = partVonMises(r, part);
					if (!v) continue;
					const y = solid(r.spec, part)?.mechanical?.yieldStrengthMPa;
					out.push({ metric: m, value: round(v.max), unit: "MPa", where: `${part}: maximum, at ${fmtAt(v.at)}` });
					out.push({ metric: m, value: round(v.p99), unit: "MPa", where: `${part}: 99th percentile${y ? ` (yield ${y} MPa)` : ""}` });
				}
				break;
			case "interfaceStress":
				for (const name of Object.keys(r.interfaces)) {
					const s = interfaceStress(r, name);
					if (!s) continue;
					out.push({ metric: m, value: round(s.peak.v), unit: "MPa", where: `${name}: largest normal stress (+ peel/tension, − compression), at ${fmtAt(elementCentre(r.mesh, s.peak.e))}` });
					out.push({ metric: m, value: round(s.maxShear.v), unit: "MPa", where: `${name}: largest shear stress, at ${fmtAt(elementCentre(r.mesh, s.maxShear.e))}` });
					out.push({ metric: m, value: round(s.p99Normal), unit: "MPa", where: `${name}: 99th percentile of |normal|` });
				}
				break;
			case "residualWarpage": {
				const h = residualStep(r.history);
				const w = h && warpage({ ...r, frd: h.frd });
				if (!h || !w) break;
				const what = g.kind === "lidStack" ? "cover top" : "stack top";
				out.push({ metric: m, value: round(w.pvUm, 4), unit: "µm", where: `${what} after ${h.step.label}: peak-to-valley after removing the best-fit plane${r.spec.mechanics?.plasticity ? " (permanent where parts yielded)" : ""}` });
				out.push({ metric: m, value: round(w.bowUm, 4), unit: "µm", where: `${what} after ${h.step.label}: centre minus corners` });
				const pkg = g.kind === "lidStack" && g.substrate ? warpage({ ...r, frd: h.frd }, "bottom") : undefined;
				if (pkg) out.push({ metric: m, value: round(pkg.pvUm, 4), unit: "µm", where: `substrate bottom (package warpage) after ${h.step.label}: peak-to-valley after removing the best-fit plane` });
				break;
			}
			case "residualStress": {
				const h = residualStep(r.history);
				if (!h) break;
				for (const part of r.mesh.parts) {
					const v = partVonMises({ ...r, dat: h.dat }, part);
					if (v) out.push({ metric: m, value: round(v.p99), unit: "MPa", where: `${part}: von Mises, 99th percentile, after ${h.step.label}` });
				}
				break;
			}
			case "plasticStrain":
				out.push(...plasticMetrics(r.spec, r.mesh.parts, r.history?.at(-1)?.dat ?? r.dat, r.history, (e) => elementCentre(r.mesh, e)));
				break;
			case "heatTransferCoefficient": {
				// Air computed by OpenFOAM: one h that would shed the same heat from the whole outer surface.
				if (!r.thermal || amb === undefined) break;
				let area = 0;
				let sum = 0;
				// The faces the air touches: not the sealed cavity inside a lid foot.
				for (const x of r.mesh.exterior) {
					if (x.group === "cavity") continue;
					area += x.areaMm2;
					sum += x.areaMm2 * faceMean(r.mesh, x.elem, x.face, (n) => T(r, n));
				}
				const Ts = sum / area;
				if (Ts - amb > 1e-6) out.push({ metric: m, value: round(P / (area * 1e-6 * (Ts - amb))), unit: "W/(m²·K)", where: `effective, over all ${round(area)} mm² of outer surface (mean ${round(Ts, 5)} °C) to ${amb} °C` });
				break;
			}
			case "averageTemperature":
				for (const part of r.mesh.parts) {
					const nodes = [...partNodes(r.mesh, part)];
					out.push({ metric: m, value: round(nodes.reduce((s, n) => s + T(r, n), 0) / nodes.length, 5), unit: "°C", where: `${part} (node average)` });
				}
				break;
		}
	}
	return out;
}

// ---------------------------------------------------------------- verification

/** Timoshenko (1925) bimetal curvature for equal biaxial bending, 1/m: layers 1 (bottom) and 2. */
export function timoshenkoCurvature(t1: number, t2: number, E1: number, E2: number, nu1: number, nu2: number, a1: number, a2: number, dT: number): number {
	const m = t1 / t2;
	const n = E1 / (1 - nu1) / (E2 / (1 - nu2));
	const h = t1 + t2;
	return (6 * (a2 - a1) * dT * (1 + m) ** 2) / (h * (3 * (1 + m) ** 2 + (1 + m * n) * (m * m + 1 / (m * n))));
}

/** Curvature of the top surface near the centre from a quadratic fit uz = a + b(x² + y²)/2 (1/m). */
function centreCurvature(r: CcxRun, radiusMm: number): number {
	const top = r.mesh.z[r.mesh.z.length - 1];
	let [s1, sr, srr, sz, srz] = [0, 0, 0, 0, 0];
	for (const n of r.frd.index.keys()) {
		const p = xyz(r.mesh, n);
		if (Math.abs(p[2] - top) > 1e-9) continue;
		const rr = (p[0] ** 2 + p[1] ** 2) / 2;
		if (Math.sqrt(2 * rr) > radiusMm) continue;
		const z = U(r, n, 2) * 1000; // mm
		s1++, (sr += rr), (srr += rr * rr), (sz += z), (srz += rr * z);
	}
	const b = (s1 * srz - sr * sz) / (s1 * srr - sr * sr);
	return b * 1000; // 1/mm → 1/m (z and r in mm: d²z/dx² in 1/mm)
}

export function ccxVerify(r: CcxRun): VerificationCheck[] {
	if (!r.thermal && r.spec.boundaries.some(b => b.condition.kind === "surfacePower")) r = { ...r, spec: calculixSurfacePower(r.spec, r.mesh).spec };
	const checks: VerificationCheck[] = [];
	const check = (name: string, status: VerificationCheck["status"], detail: string) => checks.push({ name, status, detail });
	const g = r.spec.geometry;

	const step = r.thermal ? "static step at the temperatures from OpenFOAM" : "coupled step";
	const steps = r.history ? `${r.history.length} load step${r.history.length === 1 ? "" : "s"} (${r.history.map((h) => h.step.label).join("; ")})${r.thermal ? " at the temperatures from OpenFOAM" : ", after the heat-transfer job"}` : undefined;
	check("Solved", r.solved ? "pass" : "fail", r.solved ? (steps ? `CalculiX finished ${steps}.` : `CalculiX finished in ${r.iterations} iteration${r.iterations === 1 ? "" : "s"} of the ${step}.`) : `CalculiX did not finish: ${r.log.split("\n").filter((l) => /ERROR/.test(l)).slice(0, 3).join(" ") || "see the log"}.`);
	if (r.thermal?.mapping) checks.push(mappingCheck(r.thermal.mapping, r.spec.mechanics?.referenceTemperatureC ?? 25));
	if (!r.solved || !r.frd.temperature) return checks;

	const thin = r.mesh.layers.filter((l) => l.n < 2);
	const worstAspect = Object.entries(r.mesh.maxAspectRatio).sort((a, b) => b[1] - a[1])[0];
	check(
		"Mesh quality",
		thin.length > 0 ? "fail" : worstAspect[1] > 30 ? "warning" : "pass",
		`${r.mesh.layers.map((l) => `${l.parts.join("+")}: ${l.n} elements through ${round(l.z1 - l.z0, 3)} mm`).join("; ")}. Most elongated elements: ${worstAspect[0]}, aspect ratio ${round(worstAspect[1], 3)}${worstAspect[1] > 30 ? " (above 30: in-plane stresses in that layer are less accurate; a finer in-plane size helps)" : ""}.`,
	);

	// With mapped temperatures the heat transfer was solved (and balanced) by OpenFOAM.
	const e = r.thermal ? undefined : energyBalance(r);
	if (!e) {
		/* checked on the OpenFOAM side */
	} else if (Math.abs(e.inW) < 1e-9 && Math.abs(e.outW) < 1e-6) check("Energy balance", "notApplicable", "No heat enters the model (temperatures are prescribed).");
	else check("Energy balance", e.imbalancePercent < 1 ? "pass" : "fail", `Heat in ${round(e.inW)} W, heat out ${round(e.outW)} W (difference ${round(e.imbalancePercent, 2)} %; limit 1 %).`);

	const amb = ambientC(r.spec);
	let lowest = Infinity;
	for (const t of r.frd.temperature) lowest = Math.min(lowest, t);
	const cooled = r.spec.boundaries.some((b) => b.condition.kind === "heatFlux" && b.condition.wPerM2 < 0);
	if (amb !== undefined && !cooled) {
		check("Temperatures physically possible", lowest >= amb - 1e-3 ? "pass" : "fail", `Lowest temperature ${round(lowest, 6)} °C; coldest boundary ${amb} °C.`);
	}

	// Elastic model: stresses above a material's yield strength are not physical.
	if (r.frd.displacement) {
		const over: string[] = [];
		const peaky: string[] = [];
		const plastic = !!r.spec.mechanics?.plasticity || hasCreep(r.spec);
		for (const part of r.mesh.parts) {
			const v = partVonMises(r, part);
			const y = solid(r.spec, part)?.mechanical?.yieldStrengthMPa;
			if (!v) continue;
			if (y && v.p99 > y && !plastic) over.push(`${part} (99th percentile ${round(v.p99, 3)} MPa > yield ${y} MPa)`);
			// On the lid stack the insert-corner maximum grew 88 → 114 MPa from coarse to medium while the
			// 99th percentile moved 63 → 66 MPa: a corner singularity at 1.7×.
			if (v.max > 1.5 * v.p99 && v.max > 1) peaky.push(`${part} (max ${round(v.max, 3)} vs 99th percentile ${round(v.p99, 3)} MPa)`);
		}
		if (plastic) checks.push(...plasticChecks(r.spec, r.mesh.parts, r.dat, r.history));
		else
			check(
				"Stresses within the elastic range",
				over.length ? "warning" : "pass",
				over.length
					? `Above yield: ${over.join(", ")}. The elastic model then overstates stress and understates permanent deformation there; turn on plasticity (mechanics.plasticity) for the permanent deformation and residual stress.`
					: "No part exceeds its yield strength (where one is given).",
			);
		if (peaky.length) {
			check("Stress concentrations", "warning", `Peaks at sharp corners, where an elastic model has no finite limit and the value depends on the mesh: ${peaky.join(", ")}. Compare designs with the 99th-percentile values.`);
		}
	}

	checks.push(reference(r, g));
	return checks;
}

function reference(r: CcxRun, g: SimulationSpec["geometry"]): VerificationCheck {
	const name = "Textbook reference";
	const na = (why: string): VerificationCheck => ({ name, status: "notApplicable", detail: `No textbook reference applies: ${why}.` });
	const within = (label: string, sim: number, exp: number, tol: number, unit: string, source: string): VerificationCheck => {
		const dev = (sim / exp - 1) * 100;
		return { name: label, status: Math.abs(dev) <= tol ? "pass" : "fail", detail: `simulated ${round(sim)} ${unit}, expected ${round(exp)} ${unit} (${dev >= 0 ? "+" : ""}${round(dev, 2)} %; allowed ±${tol} %). ${source}` };
	};
	if (g.kind === "lidStack") {
		if (g.substrate) return na("with a substrate the heat through the TIM is taken from the TIM's own temperature field, so BLT/k is no independent check");
		const lid = lidThermal(r, g);
		const c = solid(r.spec, g.tim.id)?.conductivity;
		const kz = c && c.kind !== "isotropicTable" ? zConductivity(c) : undefined;
		if (!kz || !kz.zPrincipal || lid.timHeat <= 0) return na("the TIM conductivity along the gap or the heat through it is unknown");
		const k = { wPerMK: kz.kz };
		const sim = (lid.timDeltaT / lid.timHeat) * lid.dieArea;
		const exp = (g.tim.gapMm / k.wPerMK) * 1000; // mm / (W/mK) = 1e-3 m²K/W → ×1e6 mm²/m² ... (mm·1e-3)/k m²K/W = gap/k·1e3 K·mm²/W
		return within("TIM as 1D conduction", sim, exp, 10, "K·mm²/W", `BLT/k = ${g.tim.gapMm * 1000} µm / ${k.wPerMK} W/mK; the TIM is a thin, nearly one-dimensional layer.`);
	}
	if (g.kind === "layeredStack") return stackReference(r, g);
	return na("none is built in for this geometry");
}

function stackReference(r: CcxRun, g: LayeredStack): VerificationCheck {
	const name = "Textbook reference";
	const spec = r.spec;
	const cond = (face: string) => spec.boundaries.find((b) => b.where.kind === "faceGroup" && b.where.id === face)?.condition;
	const [bottom, top, sides] = [cond("bottom"), cond("top"), cond("sides")];
	// Uniform temperature everywhere (all faces fixed at one value): bimetal bending.
	const uniform = [bottom, top, sides].every((c) => c?.kind === "fixedTemperature" && c.temperatureC === (bottom as { temperatureC: number }).temperatureC);
	if (hasCreep(spec) && uniform && g.layers.length === 2 && r.history) return creepFilmReference(r, g, (bottom as { temperatureC: number }).temperatureC);
	if (spec.mechanics?.plasticity && uniform && g.layers.length === 2 && r.frd.displacement) return plasticFilmReference(r, g, (bottom as { temperatureC: number }).temperatureC);
	if (spec.mechanics && uniform && g.layers.length === 2 && r.frd.displacement) {
		const [l1, l2] = g.layers;
		const [m1, m2] = [spec.materials[l1.material] as SolidMaterial, spec.materials[l2.material] as SolidMaterial];
		const dT = (bottom as { temperatureC: number }).temperatureC - spec.mechanics.referenceTemperatureC;
		const kappa = timoshenkoCurvature(l1.thicknessMm / 1000, l2.thicknessMm / 1000, m1.mechanical!.youngsModulusGPa, m2.mechanical!.youngsModulusGPa, m1.mechanical!.poissonRatio, m2.mechanical!.poissonRatio, m1.mechanical!.ctePpmPerK * 1e-6, m2.mechanical!.ctePpmPerK * 1e-6, dT);
		const sim = -centreCurvature(r, 0.25 * Math.min(g.footprintMm.x, g.footprintMm.y));
		const res = (() => {
			const dev = (sim / kappa - 1) * 100;
			return { name: "Timoshenko bimetal curvature", status: Math.abs(dev) <= 3 ? "pass" : "fail", detail: `centre curvature ${round(sim)} 1/m, expected ${round(kappa)} 1/m (${dev >= 0 ? "+" : ""}${round(dev, 2)} %; allowed ±3 %). Timoshenko (1925) with biaxial moduli E/(1−ν), ΔT = ${dT} K; edges excluded (central quarter).` } as VerificationCheck;
		})();
		// Stoney: a film much thinner than its substrate carries the biaxial mismatch stress.
		const [film, sub, mf, ms] = l1.thicknessMm < l2.thicknessMm ? [l1, l2, m1, m2] : [l2, l1, m2, m1];
		if (film.thicknessMm / sub.thicknessMm < 0.05) {
			const sigma = (mf.mechanical!.youngsModulusGPa * 1e3) / (1 - mf.mechanical!.poissonRatio) * (ms.mechanical!.ctePpmPerK - mf.mechanical!.ctePpmPerK) * 1e-6 * dT;
			const set = r.dat.stress.get(`E${film.id.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`);
			let sim2 = NaN;
			if (set) {
				// Film elements near the centre: mean in-plane stress.
				const vals: number[] = [];
				for (const [e, ips] of set) {
					const c = elementCentre(r.mesh, e);
					if (Math.hypot(c[0], c[1]) < 0.15 * Math.min(g.footprintMm.x, g.footprintMm.y)) for (const s of ips) vals.push((s[0] + s[1]) / 2 / 1e6);
				}
				sim2 = vals.reduce((a, b) => a + b, 0) / vals.length;
			}
			const dev = (sim2 / sigma - 1) * 100;
			const ok = Math.abs(dev) <= 5 && res.status === "pass";
			return {
				name: "Timoshenko curvature and Stoney film stress",
				status: ok ? "pass" : "fail",
				detail: `${res.detail} Film stress at the centre ${round(sim2)} MPa, Stoney (thin film) ${round(sigma)} MPa (${dev >= 0 ? "+" : ""}${round(dev, 2)} %; allowed ±5 %).`,
			};
		}
		return res;
	}
	// 1D conduction: heat flux on one face, fixed temperature on the other, insulated sides.
	if (bottom?.kind === "heatFlux" && top?.kind === "fixedTemperature" && (!sides || sides.kind === "adiabatic")) {
		// From the cold top down: each layer rises until ∫k dT = q″·t (Σ q″·t/k for constant k).
		let T = top.temperatureC;
		let R = 0;
		const variable = g.layers.some((l) => (spec.materials[l.material] as SolidMaterial).conductivity.kind === "isotropicTable");
		if (g.layers.some((l) => !zConductivity((spec.materials[l.material] as SolidMaterial).conductivity).zPrincipal)) return { name, status: "notApplicable", detail: "No textbook reference applies: a layer's conductivity axis is tilted to the stack, so no 1D value is exact." };
		for (const l of [...g.layers].reverse()) {
			const c = alongZ((spec.materials[l.material] as SolidMaterial).conductivity);
			T += conductionRise(c, l.thicknessMm / 1000, bottom.wPerM2, T);
			if (c.kind === "isotropic") R += l.thicknessMm / 1000 / c.wPerMK;
		}
		const sim = surfaceMeanT(r, g.layers[0].id, 0, 1).T - top.temperatureC;
		const exp = T - top.temperatureC;
		const dev = (sim / exp - 1) * 100;
		const how = variable ? `layer by layer from the top, each rising until ∫k(T) dT = q″·t, q″ = ${bottom.wPerM2} W/m²` : `q″ × Σ t/k = ${bottom.wPerM2} W/m² × ${round(R)} m²·K/W`;
		return { name: "1D thermal resistance", status: Math.abs(dev) <= 1 ? "pass" : "fail", detail: `temperature rise across the stack: simulated ${round(sim)} K, expected ${round(exp)} K (${dev >= 0 ? "+" : ""}${round(dev, 2)} %; allowed ±1 %). ${how}.` };
	}
	return { name, status: "notApplicable", detail: "No textbook reference applies: the loads match neither 1D conduction nor a uniformly heated bilayer." };
}

export { faceNodes };

/** Plastic strain per part (final, %) and its increment over the last cycle; shared with CAD parts. */
export function plasticMetrics(spec: SimulationSpec, parts: string[], dat: DatResults, history: StepResults[] | undefined, centre: (e: number) => number[]): MetricValue[] {
	const out: MetricValue[] = [];
	const creep = hasCreep(spec);
	if (!spec.mechanics?.plasticity && !creep) return out;
	const what = creep ? "inelastic (plastic and creep) strain" : "plastic strain";
	for (const part of parts) {
		const p = peeqStats(dat, part);
		// Parts that never yield (no yield strength, or elastic throughout) are left out.
		if (!p || p.max <= 1e-9) continue;
		out.push({ metric: "plasticStrain", value: round(100 * p.max), unit: "%", where: `${part}: largest equivalent ${what} at the end, at ${fmtAt(centre(p.elem))}` });
		out.push({ metric: "plasticStrain", value: round(100 * p.p99), unit: "%", where: `${part}: 99th percentile at the end` });
		const d = history && (spec.mechanics?.cycle?.cycles ?? 0) >= 2 ? lastCycleIncrement(history, part) : undefined;
		if (d !== undefined) out.push({ metric: "plasticStrain", value: round(100 * d), unit: "%", where: `${part}: increment over the last cycle (${what} range per cycle, for Coffin–Manson)` });
	}
	return out;
}

/**
 * Thin elastic–perfectly-plastic film on a thick substrate, heated uniformly and cooled back: the
 * film's in-plane stress is the biaxial mismatch M·Δα·ΔT (M = E/(1−ν)) capped at the yield
 * strength; cooling back reverses it by the same elastic amount, capped again.
 */
function plasticFilmReference(r: CcxRun, g: LayeredStack, hotC: number): VerificationCheck {
	const name = "Thin-film plasticity (closed form)";
	const spec = r.spec;
	const [l1, l2] = g.layers;
	const [film, sub] = l1.thicknessMm < l2.thicknessMm ? [l1, l2] : [l2, l1];
	const [mf, ms] = [spec.materials[film.material] as SolidMaterial, spec.materials[sub.material] as SolidMaterial];
	const room = residualStep(r.history);
	const y = mf.mechanical?.yieldStrengthMPa;
	if (film.thicknessMm / sub.thicknessMm >= 0.05 || !y || (mf.mechanical?.tangentModulusGPa ?? 0) > 0 || !room || spec.mechanics!.cycle!.roomTemperatureC !== spec.mechanics!.referenceTemperatureC) {
		return { name: "Textbook reference", status: "notApplicable", detail: "No textbook reference applies: the closed form needs a thin, perfectly plastic film heated from and cooled back to its stress-free temperature." };
	}
	const M = (mf.mechanical!.youngsModulusGPa * 1e3) / (1 - mf.mechanical!.poissonRatio);
	const elastic = M * (ms.mechanical!.ctePpmPerK - mf.mechanical!.ctePpmPerK) * 1e-6 * (hotC - spec.mechanics!.referenceTemperatureC);
	const clip = (v: number) => Math.max(-y, Math.min(y, v));
	const hot = clip(elastic);
	const cold = clip(hot - elastic);
	const centreStress = (dat: DatResults) => {
		const set = dat.stress.get(`E${film.id.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`);
		const vals: number[] = [];
		for (const [e, ips] of set ?? []) {
			const c = elementCentre(r.mesh, e);
			if (Math.hypot(c[0], c[1]) < 0.15 * Math.min(g.footprintMm.x, g.footprintMm.y)) for (const s of ips) vals.push((s[0] + s[1]) / 2 / 1e6);
		}
		return vals.reduce((a, b) => a + b, 0) / vals.length;
	};
	const [simHot, simCold] = [centreStress(r.dat), centreStress(room.dat)];
	// Equibiaxial plastic strain ε in plane (−2ε through): PEEQ = 2|ε|, with ε the mismatch beyond the elastic range.
	const peeqHot = (2 * Math.max(0, Math.abs(elastic) - y)) / M;
	const peeqCold = peeqHot + (2 * Math.max(0, Math.abs(elastic) - 2 * y)) / M;
	const centrePeeq = (() => {
		const set = room.dat.peeq?.get(`E${film.id.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`);
		const vals: number[] = [];
		for (const [e, ips] of set ?? []) {
			const c = elementCentre(r.mesh, e);
			if (Math.hypot(c[0], c[1]) < 0.15 * Math.min(g.footprintMm.x, g.footprintMm.y)) vals.push(...ips);
		}
		return vals.reduce((a, b) => a + b, 0) / vals.length;
	})();
	const dev = (sim: number, exp: number) => (Math.abs(exp) > 1e-9 ? (sim / exp - 1) * 100 : sim);
	// The substrate is not rigid: it bends a little and takes some of the mismatch (about 2 % here).
	const ok = Math.abs(dev(simHot, hot)) <= 5 && Math.abs(dev(simCold, cold)) <= 5 && Math.abs(dev(centrePeeq, peeqCold)) <= 5;
	return {
		name,
		status: ok ? "pass" : "fail",
		detail: `Film stress at the centre, hot: simulated ${round(simHot)} MPa, expected ${round(hot)} MPa (${round(dev(simHot, hot), 3)} %); back at the stress-free temperature: ${round(simCold)} MPa, expected ${round(cold)} MPa (${round(dev(simCold, cold), 3)} %); equivalent plastic strain after the cycle ${round(centrePeeq)}, expected ${round(peeqCold)} (${round(dev(centrePeeq, peeqCold), 3)} %); allowed ±5 % each. Elastic mismatch stress ${round(elastic)} MPa, yield ${y} MPa.`,
	};
}

/**
 * Thin creeping film on a thick substrate at a uniform temperature: the in-plane mismatch strain is
 * held, so the film's biaxial stress relaxes by Norton creep. With the equibiaxial creep rate
 * ε̇_in-plane = A·|σ|ⁿ/2: |σ|^(1−n) = |σ₀|^(1−n) + (n − 1)·M·A·t/2, σ₀ = M·Δα·ΔT, M = E/(1−ν).
 */
function creepFilmReference(r: CcxRun, g: LayeredStack, hotC: number): VerificationCheck {
	const name = "Thin-film creep relaxation (closed form)";
	const spec = r.spec;
	const [l1, l2] = g.layers;
	const [film, sub] = l1.thicknessMm < l2.thicknessMm ? [l1, l2] : [l2, l1];
	const [mf, ms] = [spec.materials[film.material] as SolidMaterial, spec.materials[sub.material] as SolidMaterial];
	const c = mf.mechanical?.creep;
	const cycle = spec.mechanics?.cycle;
	const dwell = r.history?.find((h) => h.step.kind === "operating" && h.step.phase === "dwell" && h.step.cycle === 1);
	const ramp = r.history?.find((h) => h.step.kind === "operating" && h.step.phase === "ramp" && h.step.cycle === 1);
	if (!c || ms.mechanical?.creep || spec.mechanics?.plasticity || mf.mechanical?.temperatureTable || !cycle || !dwell || !ramp || film.thicknessMm / sub.thicknessMm >= 0.05 || ramp.step.durationS > 0.01 * dwell.step.durationS || cycle.roomTemperatureC !== spec.mechanics!.referenceTemperatureC) {
		return { name: "Textbook reference", status: "notApplicable", detail: "No textbook reference applies: the closed form needs a thin creeping film (no plasticity, no temperature table) heated quickly from its stress-free temperature and held." };
	}
	const M = (mf.mechanical!.youngsModulusGPa * 1e9) / (1 - mf.mechanical!.poissonRatio);
	const s0 = M * (ms.mechanical!.ctePpmPerK - mf.mechanical!.ctePpmPerK) * 1e-6 * (hotC - spec.mechanics!.referenceTemperatureC);
	const A = c.aPerMPaNPerS * 1e-6 ** c.n * Math.exp((-c.activationEnergyKJPerMol * 1e3) / (8.314462618 * (hotC + 273.15)));
	const t = dwell.step.durationS + ramp.step.durationS;
	const relaxed = Math.sign(s0) * (Math.abs(s0) ** (1 - c.n) + ((c.n - 1) * M * A * t) / 2) ** (1 / (1 - c.n)) / 1e6;
	const set = dwell.dat.stress.get(`E${film.id.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`);
	const vals: number[] = [];
	for (const [e, ips] of set ?? []) {
		const cc = elementCentre(r.mesh, e);
		if (Math.hypot(cc[0], cc[1]) < 0.15 * Math.min(g.footprintMm.x, g.footprintMm.y)) for (const s of ips) vals.push((s[0] + s[1]) / 2 / 1e6);
	}
	const sim = vals.reduce((a, b) => a + b, 0) / vals.length;
	const dev = (sim / relaxed - 1) * 100;
	return {
		name,
		status: Math.abs(dev) <= 5 ? "pass" : "fail",
		detail: `Film stress at the centre after ${round(t / 60, 3)} min at ${hotC} °C: simulated ${round(sim)} MPa, expected ${round(relaxed)} MPa from ${round(s0 / 1e6)} MPa (${dev >= 0 ? "+" : ""}${round(dev, 3)} %; allowed ±5 %; the substrate is not rigid, so slightly less is held).`,
	};
}
