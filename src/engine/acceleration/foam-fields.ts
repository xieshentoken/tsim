/** Strict ASCII cell-field exchange. Boundary definitions are owned by the target Case. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { FoamAsciiList, readNativeMeshFile } from "../foam/poly-mesh-ascii.ts";
import { FIELD_DIMENSIONS, validateField, type CellField, type FieldName, type RegionGeometry } from "./contracts.ts";

export const MAX_NATIVE_BYTES = 256 * 1024 * 1024;
export const plainFoam = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, x => x.replace(/[^\n]/g, " "));
export async function nativeText(path: string, signal?: AbortSignal): Promise<string> { return (await readNativeMeshFile(path, MAX_NATIVE_BYTES, signal)).toString("utf8"); }
const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function fieldSpan(text: string): { plain: string; start: number; end: number; definition: string } {
	const plain = plainFoam(text);
	if (!/\bFoamFile\s*\{[^}]*\bformat\s+ascii\s*;/s.test(plain)) throw new Error("Acceleration requires uncompressed ASCII OpenFOAM fields.");
	const matches = [...plain.matchAll(/\binternalField\s+/g)];
	if (matches.length !== 1) throw new Error("Expected exactly one internalField.");
	const start = matches[0].index!, valueStart = start + matches[0][0].length;
	const end = plain.indexOf(";", valueStart);
	if (end < 0) throw new Error("Incomplete internalField.");
	return { plain, start, end: end + 1, definition: plain.slice(valueStart, end).trim() };
}

export function parseCellField(text: string, name: FieldName, cells: number): CellField {
	const { plain, definition } = fieldSpan(text);
	const header = /\bFoamFile\s*\{([^}]+)\}/.exec(plain)?.[1] ?? "";
	if (new RegExp(`\\bobject\\s+"?${name}"?\\s*;`).test(header) === false || !new RegExp(`\\bclass\\s+vol${name === "U" ? "Vector" : "Scalar"}Field\\s*;`).test(header)) throw new Error(`Unexpected field header for ${name}.`);
	const dimensions = /\bdimensions\s+(\[[^\]]+\])\s*;/.exec(plain)?.[1];
	if (!dimensions) throw new Error(`Missing dimensions of ${name}.`);
	const components = name === "U" ? 3 : 1;
	let values: number[];
	const uniform = /^uniform\s+(.+)$/s.exec(definition);
	if (uniform) {
		const value = uniform[1].replace(/[()]/g, " ").trim().split(/\s+/);
		if (value.length !== components || value.some(x => !number.test(x))) throw new Error(`Invalid uniform ${name}.`);
		values = Array.from({ length: cells * components }, (_, i) => Number(value[i % components]));
	} else {
		const list = /^nonuniform\s+List<(scalar|vector)>\s+(\d+)\s*\(([\s\S]*)\)$/.exec(definition);
		if (!list || list[1] !== (components === 3 ? "vector" : "scalar") || Number(list[2]) !== cells) throw new Error(`Invalid nonuniform ${name} cell count/type.`);
		const tokens = list[3].replace(/[()]/g, " ").trim().split(/\s+/);
		if (tokens.length !== cells * components || tokens.some(x => !number.test(x))) throw new Error(`Incomplete nonuniform ${name}.`);
		values = tokens.map(Number);
	}
	const field: CellField = { components, dimensions: dimensions.replace(/\s+/g, " "), values };
	validateField(name, field, cells);
	return field;
}

export function replaceInternalField(text: string, name: FieldName, field: CellField, cells: number): string {
	validateField(name, field, cells);
	const span = fieldSpan(text);
	const original = parseCellField(text, name, cells);
	if (original.dimensions !== field.dimensions) throw new Error(`Target ${name} dimensions differ.`);
	// Templates use $internalField as the initial *patch* value. A cell-sized list cannot be
	// substituted on a differently sized patch: retain the original uniform patch initial value.
	const uniform = /^uniform\s+(.+)$/s.exec(span.definition);
	let suffix = text.slice(span.end);
	if (/\$internalField\b/.test(plainFoam(suffix))) {
		if (!uniform) throw new Error("Target boundary values reference a nonuniform internalField; explicit target patch values are required.");
		suffix = suffix.replace(/\$internalField\b/g, `uniform ${uniform[1]}`);
	}
	const rows: string[] = [];
	for (let i = 0; i < cells; i++) rows.push(field.components === 1 ? String(field.values[i]) : `(${field.values.slice(3 * i, 3 * i + 3).join(" ")})`);
	return text.slice(0, span.start) + `internalField nonuniform List<${field.components === 1 ? "scalar" : "vector"}>\n${cells}\n(\n${rows.join("\n")}\n);` + suffix;
}

function labels(text: string, name: string, limit: number): number[] {
	const list = new FoamAsciiList(text, name, /^label(List|IOList)$/, limit, true);
	const out = Array.from({ length: list.count }, () => list.label()); list.finish(); return out;
}

/** Centroids and volumes from the oriented closed polyhedra, triangulating each face about its centre. */
export async function readRegionGeometry(caseDir: string, region: { name: string; kind: "solid" | "fluid"; cells: number }, maxCells: number, signal?: AbortSignal): Promise<RegionGeometry> {
	if (region.cells > maxCells || region.cells < 1) throw new Error("Cell count exceeds the acceleration budget.");
	const root = join(caseDir, "constant", region.name, "polyMesh");
	const [pointsText, ownerText, neighbourText, facesText] = await Promise.all(["points", "owner", "neighbour", "faces"].map(n => nativeText(join(root, n), signal)));
	const pointList = new FoamAsciiList(pointsText, "points", /^(vectorField|pointField)$/, maxCells * 16);
	const points = new Float64Array(pointList.count * 3);
	for (let i = 0; i < pointList.count; i++) { pointList.require("("); for (let a = 0; a < 3; a++) points[3 * i + a] = pointList.scalar(); pointList.require(")"); } pointList.finish();
	const owner = labels(ownerText, "owner", maxCells * 24), neighbour = labels(neighbourText, "neighbour", maxCells * 24);
	if (!owner.length || neighbour.length > owner.length || owner.some(x => x >= region.cells) || neighbour.some(x => x >= region.cells)) throw new Error("Invalid mesh cell addressing.");
	const list = new FoamAsciiList(facesText, "faces", /^face(List|IOList)$/, maxCells * 24);
	if (list.count !== owner.length) throw new Error("Face and owner counts differ.");
	const volume = new Float64Array(region.cells), moments = new Float64Array(3 * region.cells);
	const origin = [points[0], points[1], points[2]];
	for (let fi = 0; fi < list.count; fi++) {
		if (fi % 10000 === 0) signal?.throwIfAborted();
		const n = list.label(); if (n < 3 || n > 4096) throw new Error("Invalid mesh face."); list.require("(");
		const face = Array.from({ length: n }, () => list.label()); list.require(")");
		if (face.some(i => i >= pointList.count)) throw new Error("Face references a missing point.");
		const c = [0, 0, 0]; for (const i of face) for (let d = 0; d < 3; d++) c[d] += (points[3 * i + d] - origin[d]) / n;
		for (let k = 0; k < n; k++) {
			const a = face[k], b = face[(k + 1) % n];
			const x = [points[3 * a] - origin[0], points[3 * a + 1] - origin[1], points[3 * a + 2] - origin[2]];
			const y = [points[3 * b] - origin[0], points[3 * b + 1] - origin[1], points[3 * b + 2] - origin[2]];
			const v = (c[0] * (x[1] * y[2] - x[2] * y[1]) + c[1] * (x[2] * y[0] - x[0] * y[2]) + c[2] * (x[0] * y[1] - x[1] * y[0])) / 6;
			const add = (cell: number, sign: number) => { volume[cell] += sign * v; for (let d = 0; d < 3; d++) moments[3 * cell + d] += sign * v * (c[d] + x[d] + y[d]) / 4; };
			add(owner[fi], 1); if (fi < neighbour.length) add(neighbour[fi], -1);
		}
	}
	list.finish();
	if ([...volume].some(x => !Number.isFinite(x) || x <= 0)) throw new Error("Nonpositive acceleration cell volume: use a valid oriented mesh.");
	return { name: region.name, kind: region.kind, cellCount: region.cells, centersM: Array.from(moments, (v, i) => origin[i % 3] + v / volume[Math.floor(i / 3)]), volumesM3: [...volume] };
}

export async function meshFiles(caseDir: string, names: string[]): Promise<string[]> {
	const paths: string[] = [];
	for (const name of ["", ...names]) {
		const rel = name ? `constant/${name}/polyMesh` : "constant/polyMesh";
		try { for (const entry of await readdir(join(caseDir, rel), { withFileTypes: true })) if (entry.isFile()) paths.push(`${rel}/${entry.name}`); }
		catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT" || name) throw e; }
	}
	return paths.sort();
}
export async function meshFingerprint(caseDir: string, names: string[], signal?: AbortSignal): Promise<string> {
	const h = createHash("sha256");
	for (const path of await meshFiles(caseDir, names)) { const data = await readNativeMeshFile(join(caseDir, path), MAX_NATIVE_BYTES, signal); h.update(path); h.update(data); }
	return h.digest("hex");
}
export function fieldWithValues(name: FieldName, values: number[]): CellField { return { components: name === "U" ? 3 : 1, dimensions: FIELD_DIMENSIONS[name], values }; }
