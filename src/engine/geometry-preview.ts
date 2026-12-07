/** A STEP preview keeps body identity while sharing one renderable surface. */
import type { GeometryPart, SurfaceBundle, SurfacePatch } from "./surfaces.ts";
import type { PreviewResult } from "./cad/worker.ts";

export function geometryPreviewBundle(result: PreviewResult): SurfaceBundle {
	let pointCount = 0, indexCount = 0;
	for (const patch of result.patches) {
		if (patch.positionsMm.length % 3 || patch.triangles.length % 3) throw new Error("Malformed preview geometry arrays.");
		pointCount += patch.positionsMm.length / 3;
		indexCount += patch.triangles.length;
	}
	if (pointCount > 0xffffffff) throw new Error("Preview exceeds supported point index range.");
	const positionsMm = new Float32Array(pointCount * 3);
	const triangles = new Uint32Array(indexCount);
	const geometryParts: GeometryPart[] = [];
	const ids = new Set<string>();
	let pointOffset = 0, indexOffset = 0;
	for (const [index, patch] of result.patches.entries()) {
		const bodyIndex = patch.bodyIndex ?? index;
		if (!Number.isInteger(bodyIndex) || bodyIndex < 0) throw new Error("Preview body index must be a non-negative integer.");
		const id = `body-${bodyIndex}`;
		if (ids.has(id)) throw new Error("Preview contains duplicate body indices.");
		ids.add(id);
		const count = patch.positionsMm.length / 3;
		const bounds: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
		for (let i = 0; i < patch.positionsMm.length; i++) {
			const value = patch.positionsMm[i];
			if (!Number.isFinite(value)) throw new Error("Preview contains a non-finite coordinate.");
			positionsMm[pointOffset * 3 + i] = value;
			const axis = i % 3;
			bounds[axis] = Math.min(bounds[axis], value);
			bounds[axis + 3] = Math.max(bounds[axis + 3], value);
		}
		for (let i = 0; i < patch.triangles.length; i++) {
			const vertex = patch.triangles[i];
			if (!Number.isInteger(vertex) || vertex < 0 || vertex >= count) throw new Error("Preview triangle references a missing point.");
			triangles[indexOffset + i] = vertex + pointOffset;
		}
		geometryParts.push({
			id, bodyIndex, name: patch.displayName?.trim() || patch.name.trim() || `Body ${bodyIndex + 1}`,
			cadName: patch.name || `body${bodyIndex + 1}`,
			firstPoint: pointOffset, pointCount: count, firstTriangle: indexOffset / 3, triangleCount: patch.triangles.length / 3,
			...(count ? { boundsMm: bounds } : {}),
			...(patch.faceRanges?.length ? { faceRanges: patch.faceRanges.map(([f, first, n]) => [f, first, n] as [number, number, number]) } : {}),
		});
		pointOffset += count;
		indexOffset += patch.triangles.length;
	}
	const surface: SurfacePatch = { region: "model", regionKind: "solid", patch: "model", role: "boundary", positionsMm, triangles, temperatureC: new Float32Array(pointCount) };
	const bodies = result.bodies ?? geometryParts.length;
	return { time: "", twoD: false, patches: indexCount ? [surface] : [], rangeC: [0, 1], preview: "geometry", geometryParts,
		previewWarnings: [...(result.previewWarnings ?? [])],
		previewNote: `${result.previewDetail === "coarse" ? "Display-only coarse CAD · " : ""}${bodies} ${bodies === 1 ? "body" : "bodies"}, ${(indexCount / 3).toLocaleString("en")} surface ${indexCount === 3 ? "triangle" : "triangles"}` };
}
