import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { MeshPlan, StructuredBoundaryTile, Vec } from "../templates/blockmesh.ts";
import { readBoundary } from "./mesh-interfaces.ts";

/** Read OpenFOAM's ASCII point/face lists without retaining their source text. */
async function* meshRows(path: string, signal: AbortSignal): AsyncGenerator<string> {
	const stream = createReadStream(path, { signal }), lines = createInterface({ input: stream, crlfDelay: Infinity });
	let list = false, header = 0, count: number | undefined, open = false, closed = false, items = 0;
	try {
		for await (const raw of lines) {
			signal.throwIfAborted();
			const line = raw.trim();
			if (!list) {
				header += raw.length + 1;
				if (header > 8192) throw new Error("The OpenFOAM mesh list header is incomplete.");
				if (line === "}") list = true;
				continue;
			}
			if (!line || line.startsWith("//")) continue;
			if (count === undefined) {
				count = Number(line);
				if (!/^\d+$/.test(line) || !Number.isSafeInteger(count) || count < 1) throw new Error("The OpenFOAM mesh list count is invalid.");
				yield line;
			} else if (!open) {
				if (line !== "(") throw new Error("The OpenFOAM mesh list did not open.");
				open = true;
			} else if (closed || line === ")") {
				if (closed || items !== count) throw new Error("The OpenFOAM mesh list has unexpected rows.");
				closed = true;
			} else {
				if (++items > count || line.length > 256) throw new Error("The OpenFOAM mesh list exceeds its recorded dimensions.");
				yield line;
			}
		}
	} finally { lines.close(); stream.destroy(); }
	if (!closed) throw new Error("The OpenFOAM mesh list is incomplete.");
}

const axes = [0, 1, 2] as const;
const tuple = (fn: (axis: typeof axes[number]) => number) => axes.map(fn) as Vec;

async function readPoints(mesh: string, maxPoints: number, expected: { min: Vec; max: Vec }, signal: AbortSignal) {
	let points: Float64Array | undefined, offset = 0;
	const min: Vec = [Infinity, Infinity, Infinity], max: Vec = [-Infinity, -Infinity, -Infinity];
	for await (const row of meshRows(join(mesh, "points"), signal)) {
		if (!points) {
			const count = Number(row);
			if (count > maxPoints) throw new Error("The returned point count exceeds the structured mesh recipe.");
			points = new Float64Array(count * 3);
			continue;
		}
		const coords = /^\(([^()]*)\)$/.exec(row)?.[1].trim().split(/\s+/).map(Number);
		if (!coords || coords.length !== 3 || coords.some(coordinate => !Number.isFinite(coordinate))) throw new Error("The returned mesh contains an invalid point.");
		for (const axis of axes) {
			min[axis] = Math.min(min[axis], coords[axis]);
			max[axis] = Math.max(max[axis], coords[axis]);
			points[offset++] = coords[axis];
		}
	}
	const tolerance = 256 * Number.EPSILON * Math.max(...expected.min.map(Math.abs), ...expected.max.map(Math.abs), 1e-6);
	const equal = (a: number, b: number) => Math.abs(a - b) <= tolerance;
	if (!points || axes.some(axis => !equal(min[axis], expected.min[axis]) || !equal(max[axis], expected.max[axis])))
		throw new Error("The returned region extents differ from the native blockMesh geometry.");
	return { points, equal };
}

function matchingTile(tile: StructuredBoundaryTile, vertices: Vec[], min: Vec, max: Vec, equal: (a: number, b: number) => boolean): boolean {
	return axes.every(axis => {
		if (axis === tile.axis) return equal(tile.min[axis], min[axis]) && equal(tile.max[axis], max[axis]);
		const step = (tile.max[axis] - tile.min[axis]) / tile.divisions[axis];
		const index = Math.round((min[axis] - tile.min[axis]) / step);
		if (index < 0 || index >= tile.divisions[axis]) return false;
		const begin = tile.min[axis] + index * step, end = tile.min[axis] + (index + 1) * step;
		return equal(min[axis], begin) && equal(max[axis], end) && vertices.every(point => equal(point[axis], begin) || equal(point[axis], end));
	});
}

/** Prove every regional boundary face lies at its native recipe's exact structured location. */
export async function verifyStructuredMeshGeometry(caseDir: string, plan: MeshPlan, signal: AbortSignal): Promise<void> {
	for (const region of plan.regions) {
		const expected = plan.structuredGeometry?.[region.name];
		if (!expected) throw new Error("The locally approved region lacks exact structured geometry evidence.");
		const mesh = join(caseDir, "constant", region.name, "polyMesh");
		const boundary = readBoundary(await readFile(join(mesh, "boundary"), { encoding: "utf8", signal }));
		const patches = [...boundary.values()].filter(patch => patch.count > 0).sort((a, b) => a.first - b.first);
		const groups = patches.map(patch => {
			const tiles = expected.patches[patch.name];
			if (!tiles?.length) throw new Error(`The returned mesh moved faces to an unexpected boundary '${patch.name}'.`);
			const left = tiles.map(tile => axes.filter(axis => axis !== tile.axis).reduce<number>((count, axis) => count * tile.divisions[axis], 1));
			if (left.reduce((total, count) => total + count, 0) !== patch.count) throw new Error(`The returned boundary '${patch.name}' has a different face count.`);
			return { patch, tiles, left };
		});
		if (groups.length !== Object.keys(expected.patches).length) throw new Error("The returned mesh is missing one or more expected boundary patches.");
		const { points, equal } = await readPoints(mesh, 8 * region.cells, expected, signal);
		let index = -1, groupIndex = 0;
		for await (const row of meshRows(join(mesh, "faces"), signal)) {
			const face = index++;
			if (face < 0) continue; // Mesh list count.
			const group = groups[groupIndex];
			if (!group || face < group.patch.first) continue;
			const labels = /^4\s*\(\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\)$/.exec(row)?.slice(1).map(Number);
			if (!labels || new Set(labels).size !== 4 || labels.some(index => index >= points.length / 3))
				throw new Error("The returned box-grid boundary contains an invalid face.");
			const vertices = labels.map(label => tuple(axis => points[label * 3 + axis]));
			const min = tuple(axis => Math.min(...vertices.map(point => point[axis]))), max = tuple(axis => Math.max(...vertices.map(point => point[axis])));
			const tile = group.tiles.findIndex((tile, index) => group.left[index] > 0 && matchingTile(tile, vertices, min, max, equal));
			if (tile < 0) throw new Error(`The returned boundary '${group.patch.name}' differs from the approved box-grid geometry.`);
			group.left[tile]--;
			if (face + 1 === group.patch.first + group.patch.count) groupIndex++;
		}
		if (groupIndex !== groups.length || groups.some(group => group.left.some(count => count !== 0)))
			throw new Error("The returned mesh has incomplete boundary geometry.");
	}
}
