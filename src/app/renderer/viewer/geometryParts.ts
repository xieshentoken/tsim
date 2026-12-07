/** Select merged STEP triangles without allocating one VTK actor per CAD body. */
import type { GeometryPart, SurfaceBundle, SurfacePatch } from "../../../engine/surfaces.ts";
import { geometryPartColor } from "../../shared/geometry-colors.ts";

const coloredSurfaces = new WeakMap<SurfaceBundle, SurfacePatch>();

function coloredSurface(bundle: SurfaceBundle, patch: SurfacePatch, parts: GeometryPart[]): SurfacePatch {
	const cached = coloredSurfaces.get(bundle);
	if (cached) return cached;
	const previewColors = new Uint8Array(patch.positionsMm.length);
	for (const part of parts) {
		const color = geometryPartColor(part);
		for (let point = part.firstPoint; point < part.firstPoint + part.pointCount; point++) previewColors.set(color, point * 3);
	}
	const surface = { ...patch, previewColors };
	coloredSurfaces.set(bundle, surface);
	return surface;
}

function surfaceFor(patch: SurfacePatch, parts: GeometryPart[]): SurfacePatch {
	const positionsMm = new Float32Array(parts.reduce((n, p) => n + p.pointCount * 3, 0));
	const triangles = new Uint32Array(parts.reduce((n, p) => n + p.triangleCount * 3, 0));
	const previewColors = new Uint8Array(positionsMm.length);
	const triangleIds = new Uint32Array(triangles.length / 3);
	let at = 0, pointOffset = 0, tri = 0;
	for (const part of parts) {
		const indices = patch.triangles.subarray(part.firstTriangle * 3, (part.firstTriangle + part.triangleCount) * 3);
		positionsMm.set(patch.positionsMm.subarray(part.firstPoint * 3, (part.firstPoint + part.pointCount) * 3), pointOffset * 3);
		previewColors.set(patch.previewColors!.subarray(part.firstPoint * 3, (part.firstPoint + part.pointCount) * 3), pointOffset * 3);
		for (const index of indices) triangles[at++] = index - part.firstPoint + pointOffset;
		for (let k = 0; k < part.triangleCount; k++) triangleIds[tri++] = part.firstTriangle + k;
		pointOffset += part.pointCount;
	}
	return { ...patch, positionsMm, triangles, previewColors, triangleIds, temperatureC: new Float32Array(pointOffset) };
}

/** The B-rep face of a triangle of the merged preview surface: [bodyIndex, faceIndex]. */
export function faceOfTriangle(parts: GeometryPart[], triangle: number): { part: GeometryPart; faceIndex: number } | undefined {
	const part = parts.find((p) => triangle >= p.firstTriangle && triangle < p.firstTriangle + p.triangleCount);
	if (!part?.faceRanges) return undefined;
	const local = triangle - part.firstTriangle;
	const face = part.faceRanges.find(([, first, n]) => local >= first && local < first + n);
	return face ? { part, faceIndex: face[0] } : undefined;
}

/** A highlight surface of the given faces (keys "bodyIndex:faceIndex"), drawn over the model. */
export function facesSurface(bundle: SurfaceBundle | undefined, keys: ReadonlySet<string>): SurfacePatch | undefined {
	const patch = bundle?.patches[0];
	const parts = bundle?.geometryParts ?? [];
	if (!patch || !keys.size) return undefined;
	const tris: number[] = [];
	for (const part of parts) {
		for (const [face, first, n] of part.faceRanges ?? []) {
			if (!keys.has(`${part.bodyIndex}:${face}`)) continue;
			for (let k = 0; k < n; k++) tris.push(part.firstTriangle + first + k);
		}
	}
	if (!tris.length) return undefined;
	const triangles = new Uint32Array(tris.length * 3);
	tris.forEach((t, i) => triangles.set(patch.triangles.subarray(3 * t, 3 * t + 3), 3 * i));
	return { ...patch, region: "picked-faces", patch: "picked-faces", triangles, triangleIds: Uint32Array.from(tris), previewColors: undefined };
}

export function geometryPartView(bundle: SurfaceBundle | undefined, hidden: ReadonlySet<string>, selected?: string) {
	const parts = bundle?.preview === "geometry" ? bundle.geometryParts ?? [] : [];
	const patch = bundle?.patches[0];
	if (!patch || !parts.length) return { patches: bundle?.patches ?? [], selectedPatch: undefined, visibleParts: [] as GeometryPart[] };
	const colored = coloredSurface(bundle!, patch, parts);
	const visibleParts = parts.filter(p => p.triangleCount > 0 && !hidden.has(p.id));
	const selectedPart = visibleParts.find(p => p.id === selected);
	const base = visibleParts.filter(p => p !== selectedPart);
	const patches = !hidden.size && !selectedPart ? [colored] : base.length ? [surfaceFor(colored, base)] : [];
	const selectedPatch = selectedPart ? { ...surfaceFor(colored, [selectedPart]), region: "model-selection", patch: selectedPart.id } : undefined;
	return { patches, selectedPatch, visibleParts };
}

/** Geometry findings carry source-native occurrence indices, including both sides of a pair. */
export function geometryBodiesSurface(bundle: SurfaceBundle, bodyIndices: number[]): SurfacePatch | undefined {
	const patch = bundle.patches[0];
	const parts = bundle.geometryParts;
	if (!patch || !parts || !bodyIndices.length) return;
	const selected = parts.filter(part => part.triangleCount > 0 && bodyIndices.includes(part.bodyIndex));
	if (selected.length !== bodyIndices.length) return;
	return { ...surfaceFor(coloredSurface(bundle, patch, parts), selected), region: "cad-finding", patch: "cad-bodies" };
}
