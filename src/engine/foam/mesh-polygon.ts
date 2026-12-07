import vtkPolygon from "@kitware/vtk.js/Common/DataModel/Polygon.js";
import type { Vector3 } from "@kitware/vtk.js/types.js";

/** Triangulate only the filled display. Wire edges always come from the original polygon. */
export function appendPolygonTriangles(points: ArrayLike<number>, labels: number[], triangles: number[]) {
	if (labels.length === 3) { triangles.push(...labels); return; }
	const side = (a: number, b: number, c: number) => {
		const ab = [points[3 * b] - points[3 * a], points[3 * b + 1] - points[3 * a + 1], points[3 * b + 2] - points[3 * a + 2]];
		const ac = [points[3 * c] - points[3 * a], points[3 * c + 1] - points[3 * a + 1], points[3 * c + 2] - points[3 * a + 2]];
		return [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
	};
	const normals = labels.map((label, i) => side(label, labels[(i + 1) % labels.length], labels[(i + 2) % labels.length]));
	const normal = normals.reduce((sum, row) => [sum[0] + row[0], sum[1] + row[1], sum[2] + row[2]], [0, 0, 0]);
	if (normals.every(row => row[0] * normal[0] + row[1] * normal[1] + row[2] * normal[2] > 0)) {
		for (let i = 1; i < labels.length - 1; i++) triangles.push(labels[0], labels[i], labels[i + 1]);
		return;
	}
	// vtk's ear clipping avoids fill triangles across the indentation of a concave face.
	const vertices: Vector3[] = labels.map(i => [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]]);
	const polygon = vtkPolygon.newInstance();
	try {
		polygon.setPoints(vertices);
		polygon.triangulate();
		// vtk.js returns a flat coordinate array despite the Vector3[] declaration.
		const result = polygon.getPointArray() as unknown as number[];
		if (result.length !== (labels.length - 2) * 9) return;
		const ids = new Map(vertices.map((point, i) => [point.join(","), labels[i]]));
		const indices: number[] = [];
		for (let i = 0; i < result.length; i += 3) {
			const label = ids.get(result.slice(i, i + 3).join(","));
			if (label === undefined) return;
			indices.push(label);
		}
		triangles.push(...indices);
	} finally { polygon.delete(); }
}
