/**
 * Results → surfaces for the 3D viewer and for figure snapshots.
 *
 * foamToVTK writes each region's patches as legacy ASCII VTK; this turns them
 * into a compact bundle: triangles in mm, temperature in °C per point. 2D
 * cases have no visible patches (their front and back are "empty"), so the
 * front face is taken from the volume mesh instead.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseMeta } from "./analysis.ts";
import type { RuntimeAdapter } from "./runtime.ts";
import { geometryPreviewBundle } from "./geometry-preview.ts";
import type { PreviewResult } from "./cad/worker.ts";

export interface GeometryPart {
	/** Stable within this STEP import; display names may repeat. */
	id: string;
	bodyIndex: number;
	name: string;
	/** CAD selector name used by inspect_geometry; identity remains bodyIndex. */
	cadName: string;
	firstPoint: number;
	pointCount: number;
	/** Triangle counts, not flat-index offsets; multiply by three to slice indices. */
	firstTriangle: number;
	triangleCount: number;
	boundsMm?: [number, number, number, number, number, number];
	/** [faceIndex, firstTriangle, triangleCount] per B-rep face, triangles counted within the part: viewer face picking. */
	faceRanges?: Array<[number, number, number]>;
}

export interface SurfacePatch {
	region: string;
	regionKind: "solid" | "fluid";
	patch: string;
	/** boundary: an outer face. interface: shared with `neighbour`. section: the plane of a 2D case. */
	role: "boundary" | "interface" | "section";
	neighbour?: string;
	positionsMm: Float32Array;
	triangles: Uint32Array;
	/** Native polygon edge segments in vtk cell-array layout. */
	faceEdges?: Uint32Array;
	temperatureC: Float32Array;
	/** Original boundary-face or 2D cell temperature in °C, repeated for each of its rendered triangles. */
	faceTemperatureC?: Float32Array;
	/** More point fields to colour by (CalculiX: displacement, von Mises), keyed like SurfaceBundle.fields. */
	fields?: Record<string, Float32Array>;
	/** Displacement per point, mm, for drawing the deformed shape. */
	displacementMm?: Float32Array;
	/** RGB bytes per point, generated locally for CAD preview component identity. */
	previewColors?: Uint8Array;
	/** Geometry previews drawn from a subset of parts: each triangle's index in the bundle's merged surface (identity when absent). */
	triangleIds?: Uint32Array;
}

export interface FieldInfo {
	id: string;
	label: string;
	unit: string;
}

export interface SurfaceBundle {
	time: string;
	twoD: boolean;
	patches: SurfacePatch[];
	rangeC: [number, number];
	/** Fields besides temperature that every patch carries. */
	fields?: FieldInfo[];
	/** Set for a preview: the geometry of a model, or a mesh, with no result field to colour by. */
	preview?: "geometry" | "mesh";
	/** One line under the preview, e.g. "62 bodies, 80 000 triangles". */
	previewNote?: string;
	/** STEP body labels and ranges in the one merged 'model' patch. */
	geometryParts?: GeometryPart[];
	/** Coverage limitations of the display tessellation; simulation validity is separate. */
	previewWarnings?: string[];
}

/**
 * A bundle for the preview of a STEP model or of a mesh: same shape as a result so the viewer
 * draws it unchanged, with a flat colour instead of a field (Viewer checks `preview`).
 */
export function previewBundle(result: PreviewResult, kind: "geometry" | "mesh"): SurfaceBundle {
	if (kind === "geometry") return geometryPreviewBundle(result);
	const patches: SurfacePatch[] = result.patches
		.filter((p) => p.triangles.length > 0)
		.map((p) => ({
			region: p.name,
			regionKind: "solid",
			patch: p.name,
			role: "boundary",
			positionsMm: Float32Array.from(p.positionsMm),
			triangles: Uint32Array.from(p.triangles),
			temperatureC: new Float32Array(p.positionsMm.length / 3),
		}));
	const triangles = patches.reduce((n, p) => n + p.triangles.length / 3, 0);
	const note = `${(result.cells ?? 0).toLocaleString("en")} cells, ${triangles.toLocaleString("en")} boundary ${triangles === 1 ? "triangle" : "triangles"}`;
	return { time: "", twoD: false, patches, rangeC: [0, 1], preview: kind, previewNote: note };
}

export interface LegacyVtk {
	points: Float64Array;
	polygons: number[][];
	cells: number[][];
	cellTypes: number[];
	pointData: Record<string, Float64Array>;
	cellData: Record<string, Float64Array>;
}

/** Parses the subset of legacy ASCII VTK that foamToVTK writes. */
export function parseLegacyVtk(text: string): LegacyVtk {
	const tokens = text.split(/\s+/);
	let i = 0;
	const out: LegacyVtk = { points: new Float64Array(0), polygons: [], cells: [], cellTypes: [], pointData: {}, cellData: {} };
	let section: "point" | "cell" | undefined;
	const readList = (n: number) => {
		const lists: number[][] = [];
		for (let k = 0; k < n; k++) {
			const count = Number(tokens[i++]);
			lists.push(tokens.slice(i, i + count).map(Number));
			i += count;
		}
		return lists;
	};
	while (i < tokens.length) {
		const t = tokens[i++];
		if (t === "POINTS") {
			const n = Number(tokens[i++]);
			i++; // data type
			out.points = Float64Array.from(tokens.slice(i, i + 3 * n), Number);
			i += 3 * n;
		} else if (t === "POLYGONS") {
			const n = Number(tokens[i++]);
			i++; // total size
			out.polygons = readList(n);
		} else if (t === "CELLS") {
			const n = Number(tokens[i++]);
			i++;
			out.cells = readList(n);
		} else if (t === "CELL_TYPES") {
			const n = Number(tokens[i++]);
			out.cellTypes = tokens.slice(i, i + n).map(Number);
			i += n;
		} else if (t === "POINT_DATA") {
			section = "point";
			i++;
		} else if (t === "CELL_DATA") {
			section = "cell";
			i++;
		} else if (t === "FIELD") {
			i++; // name
			const arrays = Number(tokens[i++]);
			for (let a = 0; a < arrays; a++) {
				const name = tokens[i++];
				const comps = Number(tokens[i++]);
				const n = Number(tokens[i++]);
				i++; // data type
				const values = Float64Array.from(tokens.slice(i, i + comps * n), Number);
				i += comps * n;
				if (section === "point") out.pointData[name] = values;
				else if (section === "cell") out.cellData[name] = values;
			}
		}
	}
	return out;
}

interface PatchFaces {
	polygons: number[][];
	/** Present for a 2D volume section, whose VTK scalars are indexed by volume cell. */
	sourceCells?: number[];
}

/** VTK hexahedron faces (point order from the VTK file-format documentation). */
const HEX_FACES = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];

/** Faces of a 2D volume mesh that lie on its front plane: the axis with only two coordinate values. */
function frontFace(vtk: LegacyVtk): PatchFaces | undefined {
	const p = vtk.points;
	for (let axis = 0; axis < 3; axis++) {
		const values = new Set<number>();
		for (let k = axis; k < p.length && values.size <= 2; k += 3) values.add(Number(p[k].toPrecision(9)));
		if (values.size !== 2) continue;
		const front = Math.min(...values);
		const onFront = (idx: number) => Math.abs(p[3 * idx + axis] - front) < 1e-12;
		const polygons: number[][] = [], sourceCells: number[] = [];
		vtk.cells.forEach((cell, c) => {
			if (vtk.cellTypes[c] !== 12) return; // hexahedra; 2D cases are built from blocks
			for (const f of HEX_FACES) {
				const quad = f.map((k) => cell[k]);
				if (quad.every(onFront)) { polygons.push(quad); sourceCells.push(c); }
			}
		});
		return { polygons, sourceCells };
	}
	return undefined;
}

function toPatch(vtk: LegacyVtk, {polygons,sourceCells}: PatchFaces, base: Omit<SurfacePatch, "positionsMm" | "triangles" | "temperatureC">): SurfacePatch {
	const T = vtk.pointData["T"];
	if (!T) throw new Error(`No temperature in the ${base.region}/${base.patch} output.`);
	const cellT = vtk.cellData["T"];
	if (cellT && cellT.length !== (sourceCells ? vtk.cells.length : polygons.length))
		throw new Error(`VTK temperature and cell counts disagree in ${base.region}/${base.patch}.`);
	const triangleCount = polygons.reduce((n,p) => n + Math.max(0,p.length-2),0);
	const triangles = new Uint32Array(triangleCount * 3);
	const faceTemperatureC = cellT ? new Float32Array(triangleCount) : undefined;
	// Closed polylines preserve native face borders without drawing display triangulation diagonals.
	const faceEdges = new Uint32Array(polygons.reduce((n,p) => n + (p.length >= 3 ? p.length + 2 : 0),0));
	let tri = 0, edge = 0;
	for (const [i, face] of polygons.entries()) {
		if (face.length < 3) continue;
		faceEdges[edge++] = face.length + 1;
		faceEdges.set(face,edge); edge += face.length;
		faceEdges[edge++] = face[0];
		const value = cellT?.[sourceCells?.[i] ?? i];
		for (let k = 1; k + 1 < face.length; k++) {
			triangles[tri*3] = face[0]; triangles[tri*3+1] = face[k]; triangles[tri*3+2] = face[k+1];
			if (faceTemperatureC && value !== undefined) faceTemperatureC[tri] = value - 273.15;
			tri++;
		}
	}
	return {
		...base,
		positionsMm: Float32Array.from(vtk.points, (v) => v * 1000),
		triangles, faceEdges, faceTemperatureC,
		temperatureC: Float32Array.from(T, (v) => v - 273.15),
	};
}

/** Runs foamToVTK on the latest time and collects every region's surfaces. */
export async function exportSurfaces(runtime: RuntimeAdapter, caseDir: string, meta: CaseMeta, dir = "VTK-viewer"): Promise<SurfaceBundle> {
	if (dir !== "VTK-viewer" && !/^VTK-report-[A-Za-z0-9]+$/.test(dir)) throw new Error("Invalid VTK output directory");
	const twoD = Object.values(meta.plan.patchTypes).includes("empty");
	const flags = twoD ? "-no-boundary" : "-no-internal";
	const r = await runtime.run(`foamToVTK -allRegions -latestTime -legacy -ascii -fields '(T)' ${flags} -name ${dir}`, {
		cwd: caseDir,
		...(dir === "VTK-viewer" ? { logFile: join(caseDir, "log.foamToVTK") } : {}),
	});
	if (r.code !== 0) throw new Error(`foamToVTK failed:\n${r.output.slice(-1500)}`);

	const kindOf = new Map(meta.plan.regions.map((x) => [x.name, x.kind]));
	const patches: SurfacePatch[] = [];
	let time = "";
	for (const region of meta.plan.regions) {
		const regionDir = join(caseDir, dir, region.name);
		if (!existsSync(regionDir)) continue;
		if (twoD) {
			const file = readdirSync(regionDir).find((f) => f.endsWith(".vtk"));
			if (!file) continue;
			time = file.replace(/^.*_(\d[\d.e+-]*)\.vtk$/, "$1");
			const vtk = parseLegacyVtk(readFileSync(join(regionDir, file), "utf8"));
			const front = frontFace(vtk);
			if (front) patches.push(toPatch(vtk, front, { region: region.name, regionKind: region.kind, patch: "section", role: "section" }));
			continue;
		}
		for (const patch of readdirSync(regionDir)) {
			const patchDir = join(regionDir, patch);
			const file = existsSync(patchDir) ? readdirSync(patchDir).find((f) => f.endsWith(".vtk")) : undefined;
			if (!file) continue;
			time = file.replace(/^.*_(\d[\d.e+-]*)\.vtk$/, "$1");
			const vtk = parseLegacyVtk(readFileSync(join(patchDir, file), "utf8"));
			const m = /^(.+)_to_(.+)$/.exec(patch);
			const neighbour = m && m[1] === region.name && kindOf.has(m[2]) ? m[2] : undefined;
			patches.push(toPatch(vtk, {polygons:vtk.polygons}, { region: region.name, regionKind: region.kind, patch, role: neighbour ? "interface" : "boundary", neighbour }));
		}
	}
	let lo = Infinity;
	let hi = -Infinity;
	for (const p of patches) for (const t of p.temperatureC) (lo = Math.min(lo, t)), (hi = Math.max(hi, t));
	return { time, twoD, patches, rangeC: [lo, hi] };
}
