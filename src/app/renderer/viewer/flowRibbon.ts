import { mat4 } from "gl-matrix";
import type { vtkRenderer } from "@kitware/vtk.js/Rendering/Core/Renderer.js";
import type { FlowStreamlines } from "../../shared/flow-slices.ts";

type Point = [number, number, number];
export interface FlowProjection {
	project: (point: Point) => number[];
	unproject: (point: Point) => number[];
	width: number;
	height: number;
}

/** Cache the camera matrices once per redraw; vtk's per-point convenience calls
 * otherwise repeat matrix inversions for every ribbon vertex. */
export function flowProjection(renderer: vtkRenderer, width: number, height: number): FlowProjection {
	const aspect = width / Math.max(height, 1);
	// Number arrays keep double precision when inverting the camera matrix.
	const matrix = Array<number>(16).fill(0) as mat4;
	const inverse = Array<number>(16).fill(0) as mat4;
	mat4.transpose(matrix, renderer.getActiveCamera().getCompositeProjectionMatrix(aspect, -1, 1));
	if (!mat4.invert(inverse, matrix)) {
		return {
			width, height,
			project: point => renderer.worldToNormalizedDisplay(...point, aspect),
			unproject: point => renderer.normalizedDisplayToWorld(...point, aspect),
		};
	}
	const transform = (point: Point, transformMatrix: mat4): Point => {
		const [x, y, z] = point;
		const m = transformMatrix;
		const w = m[3] * x + m[7] * y + m[11] * z + m[15] || 1;
		return [
			(m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
			(m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
			(m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
		];
	};
	return {
		width, height,
		project: point => renderer.projectionToNormalizedDisplay(...transform(point, matrix)),
		unproject: point => transform(renderer.normalizedDisplayToProjection(...point) as Point, inverse),
	};
}

/** Build triangles in screen space, then restore their original depth. This bypasses
 * WebGL's implementation-dependent native line-width limit and keeps CSS pixel
 * thickness through camera motion, resize, and scaled scene capture. */
export function flowRibbon(lines: FlowStreamlines, widthPx: number, view: FlowProjection) {
	if (!(view.width > 0 && view.height > 0)) {
		return { positions: new Float32Array(), speeds: new Float32Array(), triangles: new Uint32Array() };
	}
	let capacity = 0, segments = 0, longest = 0;
	for (let path = 0; path < lines.offsets.length - 1; path++) {
		const length = lines.offsets[path + 1] - lines.offsets[path];
		if (length < 2) continue;
		capacity += length;segments += length - 1;longest = Math.max(longest, length);
	}
	// Bound allocations by the source vertex count. Large fine-spacing samples must
	// not build boxed JS arrays and then duplicate them during typed-array conversion.
	const positions = new Float32Array(capacity * 6);
	const speeds = new Float32Array(capacity * 2);
	const triangles = new Uint32Array(segments * 8);
	const projected = new Float64Array(longest * 3);
	const sourceIndices = new Uint32Array(longest);
	const normals = new Float64Array(Math.max(0, longest - 1) * 2);
	let vertexCount = 0, triangleSize = 0;
	for (let path = 0; path < lines.offsets.length - 1; path++) {
		const start = lines.offsets[path], end = lines.offsets[path + 1];
		if (end - start < 2) continue;
		let count = 0;
		for (let index = start; index < end; index++) {
			const point = view.project([
				lines.positionsMm[3 * index], lines.positionsMm[3 * index + 1], lines.positionsMm[3 * index + 2],
			]);
			if (!point.every(Number.isFinite)) continue;
			const last = (count - 1) * 3;
			if (count && Math.hypot((point[0] - projected[last]) * view.width, (point[1] - projected[last + 1]) * view.height) < 1e-5) continue;
			projected.set(point, count * 3);sourceIndices[count] = index;count++;
		}
		if (count < 2) continue;
		const base = vertexCount;
		for (let index = 0; index < count - 1; index++) {
			const dx = (projected[(index + 1) * 3] - projected[index * 3]) * view.width;
			const dy = (projected[(index + 1) * 3 + 1] - projected[index * 3 + 1]) * view.height;
			const length = Math.hypot(dx, dy);
			normals[index * 2] = -dy / length;normals[index * 2 + 1] = dx / length;
		}
		for (let index = 0; index < count; index++) {
			const before = Math.max(index - 1, 0) * 2;
			const after = Math.min(index, count - 2) * 2;
			let nx = normals[before] + normals[after], ny = normals[before + 1] + normals[after + 1];
			let length = Math.hypot(nx, ny);
			if (length < 1e-6) {
				nx = normals[after];ny = normals[after + 1];length = 1;
			}
			nx /= length;ny /= length;
			// Limit the miter at sharp bends to twice the nominal half-width.
			const half = widthPx / 2 / Math.max(.5, Math.abs(nx * normals[after] + ny * normals[after + 1]));
			const point = index * 3, source = sourceIndices[index];
			for (let side = 0; side < 2; side++) {
				const sign = side === 0 ? -1 : 1;
				const world = view.unproject([
					projected[point] + sign * nx * half / view.width,
					projected[point + 1] + sign * ny * half / view.height,
					projected[point + 2],
				]);
				positions.set(world, vertexCount * 3);speeds[vertexCount] = lines.speedMps[source];vertexCount++;
			}
			if (index > 0) {
				const vertex = base + 2 * index;
				triangles.set([3, vertex - 2, vertex - 1, vertex, 3, vertex - 1, vertex + 1, vertex], triangleSize);triangleSize += 8;
			}
		}
	}
	return {
		positions: positions.subarray(0, vertexCount * 3),
		speeds: speeds.subarray(0, vertexCount),
		triangles: triangles.subarray(0, triangleSize),
	};
}
