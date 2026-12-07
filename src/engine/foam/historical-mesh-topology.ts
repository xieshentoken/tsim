import type { HistoricalMeshPatch, HistoricalMeshRegion } from "../../app/shared/model-window.ts";
import type { MeshReport } from "../types.ts";
import { appendPolygonTriangles } from "./mesh-polygon.ts";

export interface NativeBoundaryPatch {
	name: string;
	first: number;
	count: number;
	type: string;
	neighbour?: string;
	neighbourPatch?: string;
}

const MAX_TOPOLOGY_WORDS = 64 * 1024 * 1024 / 4;
// The surface mapper expands triangles for flat lighting. Bound that cost independently of IPC.
const MAX_FILL_TRIANGLES = 2_500_000;
export const MAX_BOUNDARY_FACES = 2_000_000;

export class HistoricalMeshBudgetError extends Error {}

export function historicalMeshBudget(maxTriangles = MAX_FILL_TRIANGLES) {
	const triangleLimit = maxTriangles >= 0 ? Math.min(maxTriangles, MAX_FILL_TRIANGLES) : MAX_FILL_TRIANGLES;
	let words = 0, triangles = 0;
	return (size: number, newTriangles = 0) => {
		words += size;
		triangles += newTriangles;
		if (words > MAX_TOPOLOGY_WORDS || triangles > triangleLimit)
			throw new HistoricalMeshBudgetError();
	};
}

class IndexBuffer {
	private values = new Uint32Array(0);
	length = 0;
	append(source: ArrayLike<number>, count: number) {
		const end = this.length + count;
		if (end > this.values.length) {
			const next = new Uint32Array(Math.max(1024, end, Math.ceil(this.values.length * 1.5)));
			next.set(this.values);
			this.values = next;
		}
		for (let index = 0; index < count; index++) this.values[this.length + index] = source[index];
		this.length = end;
	}
	finish() { return this.values.slice(0, this.length); }
}

export function historicalRegionBuilder(region: MeshReport["regions"][number], points: Float32Array,
	boundary: NativeBoundaryPatch[], faceCount: number, useWords: ReturnType<typeof historicalMeshBudget>) {
	useWords(faceCount + 1);
	const faceOffsets = new Uint32Array(faceCount + 1);
	const faceVertices = new IndexBuffer();
	const triangles = new IndexBuffer();
	const compactLabels = new Uint32Array(points.length / 3);
	let compactCount = 0;
	let nextFace = 0;
	const patches: HistoricalMeshPatch[] = boundary.map(patch => {
		const startFace = nextFace;
		nextFace += patch.count;
		return { name: patch.name, startFace, faces: patch.count, triangleStart: 0, triangleEnd: 0 };
	});
	const polygon: number[] = [], fill: number[] = [];
	let patchIndex = 0;
	function pointIndex(nativeLabel: number) {
		let index = compactLabels[nativeLabel];
		if (!index) {
			useWords(3);
			index = ++compactCount;
			compactLabels[nativeLabel] = index;
		}
		return index - 1;
	}
	function nextPatch() {
		patches[patchIndex].triangleEnd = triangles.length;
		if (++patchIndex < patches.length) patches[patchIndex].triangleStart = triangles.length;
	}
	return {
		add(nativeFace: number, labels: Uint32Array, vertices: number) {
			while (patchIndex < boundary.length && nativeFace >= boundary[patchIndex].first + boundary[patchIndex].count) nextPatch();
			if (patchIndex >= boundary.length || nativeFace < boundary[patchIndex].first) return;
			const row = patches[patchIndex].startFace + nativeFace - boundary[patchIndex].first;
			const triangleCount = vertices - 2;
			useWords(vertices + 3 * triangleCount, triangleCount);
			if (vertices === 3) {
				fill[0] = pointIndex(labels[0]);
				fill[1] = pointIndex(labels[1]);
				fill[2] = pointIndex(labels[2]);
				faceVertices.append(fill, 3);
				triangles.append(fill, 3);
			} else {
				polygon.length = vertices;
				fill.length = 0;
				for (let index = 0; index < vertices; index++) polygon[index] = labels[index];
				appendPolygonTriangles(points, polygon, fill);
				if (fill.length !== 3 * triangleCount)
					throw new Error(`OpenFOAM boundary face ${nativeFace} in ${region.name} cannot be displayed as a continuous surface.`);
				for (let index = 0; index < vertices; index++) polygon[index] = pointIndex(polygon[index]);
				for (let index = 0; index < fill.length; index++) fill[index] = pointIndex(fill[index]);
				faceVertices.append(polygon, vertices);
				triangles.append(fill, fill.length);
			}
			faceOffsets[row + 1] = faceVertices.length;
		},
		finish(): HistoricalMeshRegion {
			while (patchIndex < patches.length) nextPatch();
			const positionsMm = new Float32Array(3 * compactCount);
			for (let index = 0; index < compactLabels.length; index++) {
				const compact = compactLabels[index];
				if (!compact) continue;
				const source = 3 * index;
				const target = 3 * (compact - 1);
				positionsMm[target] = points[source];
				positionsMm[target + 1] = points[source + 1];
				positionsMm[target + 2] = points[source + 2];
			}
			return { region: region.name, regionKind: region.kind, positionsMm, faceOffsets, faceVertices: faceVertices.finish(),
				triangles: triangles.finish(), patches };
		},
	};
}

/** The sealed acceptance receipt ties both native patch names to the same signed parent faces. */
export function historicalInterfacePatches(boundaries: Map<string, { patches: NativeBoundaryPatch[] }>,
	evidence: MeshReport["conformalInterfaces"]) {
	const pairs: Array<{ a: string; b: string; first: NativeBoundaryPatch; second: NativeBoundaryPatch }> = [];
	for (const { regions: [a, b], faces } of evidence ?? []) {
		const first = boundaries.get(a)?.patches.find(patch => patch.name === `${a}_to_${b}`);
		const second = boundaries.get(b)?.patches.find(patch => patch.name === `${b}_to_${a}`);
		if (a === b || !first || !second || faces <= 0 || first.count !== faces || second.count !== faces ||
			first.type !== "mappedWall" || second.type !== "mappedWall" || first.neighbour !== b || second.neighbour !== a ||
			first.neighbourPatch !== second.name || second.neighbourPatch !== first.name)
			throw new Error(`The native interface ${a} ↔ ${b} disagrees with the saved conformal face evidence.`);
		pairs.push({ a, b, first, second });
	}
	return pairs;
}

export function pairHistoricalInterfaces(topology: HistoricalMeshRegion[], boundaries: Map<string, { patches: NativeBoundaryPatch[] }>,
	evidence: MeshReport["conformalInterfaces"]) {
	const regions = new Map(topology.map(region => [region.region, region]));
	for (const { a, b, first, second } of historicalInterfacePatches(boundaries, evidence)) {
		const firstDisplay = regions.get(a)?.patches.find(patch => patch.name === first.name);
		const secondDisplay = regions.get(b)?.patches.find(patch => patch.name === second.name);
		if (firstDisplay && secondDisplay) {
			firstDisplay.interfaceWith = { region: b, patch: second.name };
			secondDisplay.interfaceWith = { region: a, patch: first.name };
		}
	}
}
