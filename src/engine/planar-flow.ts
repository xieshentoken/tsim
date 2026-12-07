/** Deterministic, domain-constrained streamlines on a triangulated velocity section. */
import type { SliceAxis } from "./slices.ts";
import type { FlowSlicePatch, FlowStreamlines } from "./flow-slices.ts";
import { FLOW_SEED_CANDIDATE_LIMIT, flowSeedGrid, flowSamplingSettings, type FlowSamplingOptions } from "./flow-sampling.ts";

type Point = [number, number];
type Sample = { point: Point; velocity: [number, number, number]; speed: number };
type Triangle = {
	ids: [number, number, number];
	points: [Point, Point, Point];
	determinant: number;
};

function weights(triangle: Triangle, point: Point): [number, number, number] {
	const [a, b, c] = triangle.points;
	const v = ((point[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (point[1] - a[1])) / triangle.determinant;
	const w = ((b[0] - a[0]) * (point[1] - a[1]) - (point[0] - a[0]) * (b[1] - a[1])) / triangle.determinant;
	return [1 - v - w, v, w];
}

class PlaneMesh {
	readonly triangles: Triangle[] = [];
	readonly bounds = [Infinity, -Infinity, Infinity, -Infinity];
	readonly axes: [number, number];
	private readonly bins = new Map<string, number[]>();
	private readonly size: number;
	private readonly patch: FlowSlicePatch;
	private work = 0;

	private accountWork(): void {
		if (++this.work > 300_000_000) throw new Error("Streamline generation exceeded the geometry work limit. Increase the seed spacing or use a smaller section.");
	}

	constructor(patch: FlowSlicePatch, axes: [number, number]) {
		this.patch = patch;
		this.axes = axes;
		const points: Point[] = Array.from({ length: patch.positionsMm.length / 3 }, (_, i) => [
			patch.positionsMm[3 * i + axes[0]],
			patch.positionsMm[3 * i + axes[1]],
		]);
		for (const point of points) {
			this.bounds[0] = Math.min(this.bounds[0], point[0]);
			this.bounds[1] = Math.max(this.bounds[1], point[0]);
			this.bounds[2] = Math.min(this.bounds[2], point[1]);
			this.bounds[3] = Math.max(this.bounds[3], point[1]);
		}

		const longest = Math.max(this.bounds[1] - this.bounds[0], this.bounds[3] - this.bounds[2]);
		const binCount = Math.max(1, Math.min(160, Math.ceil(Math.sqrt(patch.triangles.length / 3) / 2)));
		this.size = longest / binCount;
		if (!(this.size > 0)) return;

		for (let i = 0; i < patch.triangles.length; i += 3) {
			const ids: [number, number, number] = [patch.triangles[i], patch.triangles[i + 1], patch.triangles[i + 2]];
			const vertices = ids.map(id => points[id]) as [Point, Point, Point];
			const [a, b, c] = vertices;
			const determinant = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
			if (determinant === 0 || !Number.isFinite(determinant)) continue;

			const index = this.triangles.push({ ids, points: vertices, determinant }) - 1;
			const triangleBounds = [
				Math.min(...vertices.map(point => point[0])),
				Math.max(...vertices.map(point => point[0])),
				Math.min(...vertices.map(point => point[1])),
				Math.max(...vertices.map(point => point[1])),
			];
			for (const key of this.keys(triangleBounds)) {
				const bin = this.bins.get(key);
				if (bin) bin.push(index);
				else this.bins.set(key, [index]);
			}
		}
	}

	private *keys(bounds: number[]): Generator<string> {
		if (!(this.size > 0)) return;
		const xmin = Math.floor((bounds[0] - this.bounds[0]) / this.size);
		const xmax = Math.floor((bounds[1] - this.bounds[0]) / this.size);
		const ymin = Math.floor((bounds[2] - this.bounds[2]) / this.size);
		const ymax = Math.floor((bounds[3] - this.bounds[2]) / this.size);
		for (let x = xmin; x <= xmax; x++) {
			for (let y = ymin; y <= ymax; y++) yield `${x},${y}`;
		}
	}

	private candidates(bounds: number[]): Set<number> {
		const ids = new Set<number>();
		for (const key of this.keys(bounds)) {
			for (const id of this.bins.get(key) ?? []) ids.add(id);
		}
		return ids;
	}

	sample(point: Point): Sample | undefined {
		const x = Math.floor((point[0] - this.bounds[0]) / this.size);
		const y = Math.floor((point[1] - this.bounds[2]) / this.size);
		for (const id of this.bins.get(`${x},${y}`) ?? []) {
			this.accountWork();
			const triangle = this.triangles[id];
			const barycentric = weights(triangle, point);
			if (barycentric.some(weight => weight < -1e-9)) continue;

			const velocity: [number, number, number] = [0, 0, 0];
			for (let vertex = 0; vertex < 3; vertex++) {
				for (let axis = 0; axis < 3; axis++) {
					velocity[axis] += barycentric[vertex] * this.patch.velocityMps[3 * triangle.ids[vertex] + axis];
				}
			}
			// Colour uses the complete interpolated U, including its normal component.
			return { point, velocity, speed: Math.hypot(...velocity) };
		}
		return undefined;
	}

	/** Exact interval coverage prevents jumping through a thin pin or disconnected gap. */
	containsSegment(a: Point, b: Point): boolean {
		const intervals: Point[] = [];
		const segmentBounds = [
			Math.min(a[0], b[0]), Math.max(a[0], b[0]),
			Math.min(a[1], b[1]), Math.max(a[1], b[1]),
		];
		for (const id of this.candidates(segmentBounds)) {
			this.accountWork();
			const startWeights = weights(this.triangles[id], a);
			const endWeights = weights(this.triangles[id], b);
			let lo = 0;
			let hi = 1;
			// Along a straight segment each barycentric coordinate is linear in t.
			// Clipping all three coordinates gives its interval inside this fluid triangle.
			for (let vertex = 0; vertex < 3; vertex++) {
				const slope = endWeights[vertex] - startWeights[vertex];
				if (Math.abs(slope) < 1e-14) {
					if (startWeights[vertex] < -1e-10) {
						lo = 1;
						hi = 0;
						break;
					}
				} else if (slope > 0) {
					lo = Math.max(lo, (-1e-10 - startWeights[vertex]) / slope);
				} else {
					hi = Math.min(hi, (-1e-10 - startWeights[vertex]) / slope);
				}
			}
			if (hi >= lo) intervals.push([lo, hi]);
		}

		// The entire drawn segment must be covered by fluid triangles. Valid endpoints
		// alone would allow a step to cross a solid thinner than the integration step.
		intervals.sort((a, b) => a[0] - b[0]);
		let covered = 0;
		for (const [lo, hi] of intervals) {
			if (lo > covered + 1e-8) return false;
			covered = Math.max(covered, hi);
			if (covered >= 1 - 1e-8) return true;
		}
		return false;
	}
}

export function integratePlanarFlow(patch: FlowSlicePatch, axis: SliceAxis, options: FlowSamplingOptions = {}): FlowStreamlines {
	const settings = flowSamplingSettings(patch, axis, options);
	const axes = ({ x: [1, 2], y: [0, 2], z: [0, 1] } as const)[axis];
	const mesh = new PlaneMesh(patch, [...axes]);
	const [xmin, xmax, ymin, ymax] = mesh.bounds;
	const width = xmax - xmin;
	const height = ymax - ymin;
	const longest = Math.max(width, height);
	const empty = () => ({
		positionsMm: new Float32Array(),
		speedMps: new Float32Array(),
		offsets: new Uint32Array([0]),
	});
	if (!mesh.triangles.length || !settings || !(width > 0 && height > 0)) return empty();

	const spacing = settings.spacingMm;
	// Seed density changes coverage only; preserve the established numerical step.
	const step = Math.min((longest / 48) / 4, Math.min(width, height) / 80);
	let maxSpeed = 0;
	for (const speed of patch.speedMps) maxSpeed = Math.max(maxSpeed, speed);
	const minimumSpeed = Math.max(1e-12, maxSpeed * 1e-8);

	// Accepted lines occupy a neighbourhood in the plane. New seeds and traces
	// stop near those lines so dense mesh regions do not dominate the figure.
	const occupied = new Map<string, Point[]>();
	const occupiedSegments = new Map<string, Array<[Point, Point]>>();
	const radius = spacing * .43;
	// Coarse/default spacing retains the established point occupancy exactly.
	// Fine spacing needs continuous chords, otherwise gaps between numerical
	// vertices invite duplicate traces along the very same streamline.
	const continuousOccupancy = spacing < longest / 96;
	const key = (point: Point, size: number) =>
		`${Math.floor((point[0] - xmin) / size)},${Math.floor((point[1] - ymin) / size)}`;
	const near = (point: Point, distance = radius) => {
		const x = Math.floor((point[0] - xmin) / radius);
		const y = Math.floor((point[1] - ymin) / radius);
		for (let dx = -1; dx <= 1; dx++) {
			for (let dy = -1; dy <= 1; dy++) {
				const cell = `${x + dx},${y + dy}`;
				if (continuousOccupancy) {
					for (const [a, b] of occupiedSegments.get(cell) ?? []) {
						const u = b[0] - a[0], v = b[1] - a[1];
						const fraction = Math.max(0, Math.min(1, ((point[0] - a[0]) * u + (point[1] - a[1]) * v) / (u * u + v * v)));
						if (Math.hypot(point[0] - a[0] - fraction * u, point[1] - a[1] - fraction * v) < distance) return true;
					}
				} else for (const neighbour of occupied.get(cell) ?? []) {
					if (Math.hypot(point[0] - neighbour[0], point[1] - neighbour[1]) < distance) return true;
				}
			}
		}
		return false;
	};

	const direction = (point: Point): Point | undefined => {
		const sample = mesh.sample(point);
		if (!sample) return;
		const u = sample.velocity[axes[0]];
		const v = sample.velocity[axes[1]];
		const magnitude = Math.hypot(u, v);
		return magnitude > minimumSpeed ? [u / magnitude, v / magnitude] : undefined;
	};

	// RK4 follows the normalised in-plane U: h measures distance in mm, not time.
	// Every stage must remain in the sampled fluid, and the final drawn chord must
	// pass the full interval-coverage check before the step is accepted.
	const advance = (point: Point, h: number): Point | undefined => {
		const a = direction(point);
		if (!a) return;
		const b = direction([point[0] + h * a[0] / 2, point[1] + h * a[1] / 2]);
		if (!b) return;
		const c = direction([point[0] + h * b[0] / 2, point[1] + h * b[1] / 2]);
		if (!c) return;
		const d = direction([point[0] + h * c[0], point[1] + h * c[1]]);
		if (!d) return;
		const next: Point = [
			point[0] + h * (a[0] + 2 * b[0] + 2 * c[0] + d[0]) / 6,
			point[1] + h * (a[1] + 2 * b[1] + 2 * c[1] + d[1]) / 6,
		];
		return mesh.containsSegment(point, next) ? next : undefined;
	};

	const trace = (seed: Sample, sign: number): Sample[] => {
		const line: Sample[] = [];
		const visited = new Map<string, number>();
		let current = seed;
		for (let n = 0; n < 2400; n++) {
			let next: Point | undefined;
			// Halving near a boundary lets the line approach the wall without crossing it.
			for (let refine = 0; refine < 5 && !next; refine++) {
				next = advance(current.point, sign * step / (2 ** refine));
			}
			if (!next || Math.hypot(next[0] - current.point[0], next[1] - current.point[1]) < step / 32 || near(next, radius * (settings.continuity === "long" ? .18 : 1))) break;
			const sample = mesh.sample(next);
			if (!sample) break;

			// Returning to an earlier cell terminates a recirculating trajectory.
			const cell = key(next, step * 2);
			const previous = visited.get(cell);
			if (previous !== undefined && n - previous > 8) break;
			if (previous === undefined) visited.set(cell, n);
			line.push(sample);
			current = sample;
		}
		return line;
	};

	const positions: number[] = [];
	const speeds: number[] = [];
	const offsets = [0];
	const { nx, ny, count } = flowSeedGrid(width, height, spacing);
	if (count > FLOW_SEED_CANDIDATE_LIMIT) throw new Error("Streamline seed spacing exceeds the candidate budget. Increase the seed spacing.");
	// Stream candidates instead of allocating a second large array. Mesh centres
	// are visited after the lattice and skipped when an accepted line covers them.
	// Only uncovered centres consume additional candidates, so a refined mesh
	// alone does not invalidate an otherwise affordable spacing.
	function* seeds(): Generator<Point> {
		for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
			yield [xmin + (x + .5) * width / nx, ymin + (y + .5) * height / ny];
		}
		for (const triangle of mesh.triangles) yield [
			triangle.points.reduce((sum, point) => sum + point[0], 0) / 3,
			triangle.points.reduce((sum, point) => sum + point[1], 0) / 3,
		];
	}
	let candidates = 0;

	const normalAxis = { x: 0, y: 1, z: 2 }[axis];
	for (const point of seeds()) {
		if (near(point)) continue;
		if (++candidates > FLOW_SEED_CANDIDATE_LIMIT) throw new Error("Streamline generation exceeded the candidate limit. Increase the seed spacing or use a smaller section.");
		const seed = mesh.sample(point);
		if (!seed || !direction(point)) continue;
		const line = [...trace(seed, -1).reverse(), seed, ...trace(seed, 1)];
		if (line.length < 3) continue;

		for (const sample of line) {
			if (speeds.length >= 1_000_000) throw new Error("Streamline generation exceeded the point limit. Increase the seed spacing or use standard continuity.");
			const xyz = [0, 0, 0];
			xyz[axes[0]] = sample.point[0];
			xyz[axes[1]] = sample.point[1];
			xyz[normalAxis] = patch.positionsMm[normalAxis];
			positions.push(...xyz);
			speeds.push(sample.speed);

			if (!continuousOccupancy) {
				const cell = key(sample.point, radius);
				const bin = occupied.get(cell);
				if (bin) bin.push(sample.point);
				else occupied.set(cell, [sample.point]);
			}
		}
		if (continuousOccupancy) for (let i = 1; i < line.length; i++) {
			const a = line[i - 1].point, b = line[i].point;
			const segment: [Point, Point] = [a, b];
			const divisions = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / radius));
			const cells = new Set<string>();
			for (let n = 0; n <= divisions; n++) cells.add(key([a[0] + (b[0] - a[0]) * n / divisions, a[1] + (b[1] - a[1]) * n / divisions], radius));
			for (const cell of cells) {
				const bin = occupiedSegments.get(cell);
				if (bin) bin.push(segment);
				else occupiedSegments.set(cell, [segment]);
			}
		}
		offsets.push(speeds.length);
	}
	return {
		positionsMm: Float32Array.from(positions),
		speedMps: Float32Array.from(speeds),
		offsets: Uint32Array.from(offsets),
	};
}
