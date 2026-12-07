import type { HistoricalMeshPatch, HistoricalMeshRegion, HistoricalMeshSelection, ViewBounds } from "../../shared/model-window.ts";

type Point = [number, number, number];

// A verified conformal interface is in the interior of the two visible volumes.
// If only one volume is visible, its own interface closes the surface again.
export function showHistoricalPatch(region: string, patch: HistoricalMeshPatch, hidden: ReadonlySet<string>,
	selected?: HistoricalMeshSelection, isolated?: boolean): boolean {
	if (!patch.faces || hidden.has(region)) return false;
	const active = selected?.region === region && selected.patch === patch.name;
	if (isolated) return active;
	return active || !patch.interfaceWith || hidden.has(patch.interfaceWith.region);
}

export function historicalPatchGeometry(region: HistoricalMeshRegion, patch: HistoricalMeshPatch) {
	const { positionsMm, faceOffsets, faceVertices, triangles } = region;
	const first = faceOffsets[patch.startFace];
	const last = faceOffsets[patch.startFace + patch.faces];
	const pointCount = positionsMm.length / 3;
	// Store exact undirected label pairs as sortable integers. The native reader's point cap
	// keeps (pointCount ** 2) well below Number.MAX_SAFE_INTEGER.
	const keys = new Float64Array(last - first);
	const bounds: ViewBounds = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
	for (let row = patch.startFace; row < patch.startFace + patch.faces; row++) {
		const start = faceOffsets[row], end = faceOffsets[row + 1];
		let a = faceVertices[end - 1];
		for (let i = start; i < end; i++) {
			const b = faceVertices[i];
			keys[i - first] = Math.min(a, b) * pointCount + Math.max(a, b);
			a = b;
			for (let axis = 0; axis < 3; axis++) {
				const value = positionsMm[3 * b + axis], lo = axis * 2;
				bounds[lo] = Math.min(bounds[lo], value);
				bounds[lo + 1] = Math.max(bounds[lo + 1], value);
			}
		}
	}
	keys.sort();
	let edgeCount = 1;
	for (let i = 1; i < keys.length; i++) if (keys[i] !== keys[i - 1]) edgeCount++;
	const edges = new Uint32Array(edgeCount * 3);
	for (let i = 0, write = 0; i < keys.length; i++) {
		const key = keys[i];
		if (i && key === keys[i - 1]) continue;
		const a = Math.floor(key / pointCount);
		edges[write++] = 2;
		edges[write++] = a;
		edges[write++] = key - a * pointCount;
	}

	// Use the oriented area sum carried by the original winding. A wrapped patch
	// may have a vanishing sum. In that case use its largest triangle's direction.
	const sum: Point = [0, 0, 0], largest: Point = [0, 0, 0];
	let maxArea = 0;
	for (let i = patch.triangleStart; i < patch.triangleEnd; i += 3) {
		const a = 3 * triangles[i], b = 3 * triangles[i + 1], c = 3 * triangles[i + 2];
		const abX = positionsMm[b] - positionsMm[a], abY = positionsMm[b + 1] - positionsMm[a + 1], abZ = positionsMm[b + 2] - positionsMm[a + 2];
		const acX = positionsMm[c] - positionsMm[a], acY = positionsMm[c + 1] - positionsMm[a + 1], acZ = positionsMm[c + 2] - positionsMm[a + 2];
		const x = abY * acZ - abZ * acY, y = abZ * acX - abX * acZ, z = abX * acY - abY * acX;
		sum[0] += x;
		sum[1] += y;
		sum[2] += z;
		const area = x * x + y * y + z * z;
		if (area > maxArea) {
			maxArea = area;
			largest[0] = x;
			largest[1] = y;
			largest[2] = z;
		}
	}
	const normal = Math.hypot(...sum) > Math.sqrt(maxArea) * 1e-6 ? sum : largest;
	const length = Math.hypot(...normal);
	const outward: Point = length ? [normal[0] / length, normal[1] / length, normal[2] / length] : [1, 0, 0];
	return { bounds, edges, outward };
}
