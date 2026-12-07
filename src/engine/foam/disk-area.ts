export type Point2 = readonly [number, number];
const dot = ([x, y]: Point2, [u, v]: Point2) => x * u + y * v;
const cross = ([x, y]: Point2, [u, v]: Point2) => x * v - y * u;

export function polygonArea(vertices: Point2[]): number {
	return Math.abs(vertices.reduce((sum, point, i) => sum + cross(point, vertices[(i + 1) % vertices.length]), 0)) / 2;
}

/** Exact planar polygon–disk intersection. Inside edge segments contribute triangles, outside segments sectors. */
export function areaInDisk(vertices: Point2[], radius: number): number {
	const squaredRadius = radius * radius;
	let area = 0;
	for (let i = 0; i < vertices.length; i++) {
		const a = vertices[i], b = vertices[(i + 1) % vertices.length];
		const dx = b[0] - a[0], dy = b[1] - a[1];
		const lengthSquared = dx * dx + dy * dy;
		if (lengthSquared === 0) continue;
		const along = a[0] * dx + a[1] * dy;
		const discriminant = along * along - lengthSquared * (dot(a, a) - squaredRadius);
		const cuts = [0];
		if (discriminant > 0) {
			const root = Math.sqrt(discriminant);
			for (const t of [(-along - root) / lengthSquared, (-along + root) / lengthSquared])
				if (t > 0 && t < 1) cuts.push(t);
		}
		cuts.push(1);
		const pointAt = (t: number): Point2 => [a[0] + t * dx, a[1] + t * dy];
		for (let j = 1; j < cuts.length; j++) {
			const p = pointAt(cuts[j - 1]), q = pointAt(cuts[j]);
			const middle = pointAt((cuts[j - 1] + cuts[j]) / 2);
			const oriented = cross(p, q);
			area += dot(middle, middle) <= squaredRadius
				? oriented : squaredRadius * Math.atan2(oriented, dot(p, q));
		}
	}
	return Math.abs(area) / 2;
}
