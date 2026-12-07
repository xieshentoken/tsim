/** Areas and volume moments in mm. A convex, planar face fan can include
 * collinear hanging-edge points from octree refinement. */
type Point = number[];
const axes = [0, 1, 2] as const;
const subtract = (a: Point, b: Point) => axes.map(i => a[i] - b[i]);
const cross = (a: Point, b: Point) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const dot = (a: Point, b: Point) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const mean = (points: Point[]) => axes.map(i => points.reduce((sum, point) => sum + point[i], 0) / points.length);

function faceGeometry(points: Point[]) {
	const origin = mean(points);
	const ring = points.map(point => subtract(point, origin));
	const facets = ring.map((point, i) => cross(point, ring[(i + 1) % ring.length]));
	const areaVector = axes.map(d => facets.reduce((sum, v) => sum + v[d], 0) / 2);
	const area = Math.hypot(...areaVector);
	if (!(area > 0)) return;
	const unit = areaVector.map(value => value / area);
	const extent = Math.max(...ring.map(p => Math.hypot(...p)));
	const planar = ring.every(p => Math.abs(dot(unit, p)) <= 1e-9 * extent);
	const weights = facets.map(v => dot(v, unit) / (2 * area));
	const supported = planar && weights.every(w => w >= -1e-10);
	const centre = axes.map(d => origin[d] + weights.reduce((sum, w, i) => sum + w * (ring[i][d] + ring[(i + 1) % ring.length][d]) / 3, 0));
	return { centre, area, areaVector, supported };
}

export function measuredContactPolygon(points: Point[]) {
	const low = axes.map(d => Math.min(...points.map(point => point[d])));
	const high = axes.map(d => Math.max(...points.map(point => point[d])));
	const geometry = faceGeometry(points);
	const axis = geometry?.supported ? axes.find(d => high[d] === low[d] && geometry.areaVector[d] !== 0) : undefined;
	return {
		centreMm: geometry?.centre ?? mean(points), boundsMm: [...low, ...high],
		areaMm2: geometry?.area ?? 0, axis: axis ?? null,
		direction: axis !== undefined ? Math.sign(geometry!.areaVector[axis]) : null,
		normal: geometry?.supported ? geometry.areaVector.map(v => v / geometry.area) : null,
	};
}

/** Signed pyramids formed by the oriented native faces. Fail closed for
 * nonplanar faces, nonclosed cells or a reference point outside the cell. */
export function contactCellCentre(faces: Array<{ points: Point[]; owner: boolean }>): number[] | null {
	if (faces.length < 4) return null;
	const reference = mean(faces.flatMap(face => face.points));
	const closure = [0, 0, 0], moment = [0, 0, 0];
	let area = 0, volume3 = 0;
	for (const face of faces) {
		const geometry = faceGeometry(face.points);
		if (!geometry?.supported) return null;
		const normal = geometry.areaVector.map(value => face.owner ? value : -value);
		const offset = subtract(geometry.centre, reference);
		const weight = dot(normal, offset);
		if (!(weight > 0)) return null;
		for (const d of axes) {
			closure[d] += normal[d];
			moment[d] += weight * offset[d];
		}
		volume3 += weight;
		area += geometry.area;
	}
	if (!(volume3 > 0) || Math.hypot(...closure) > area * 1e-9) return null;
	return axes.map(d => reference[d] + 0.75 * moment[d] / volume3);
}
