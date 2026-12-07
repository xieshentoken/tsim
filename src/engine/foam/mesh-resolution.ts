/** Measured Cartesian spacing only when the saved region is demonstrably a complete axis-aligned grid. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
export interface MeshResolutionEvidence {
	method: "saved-ascii-polymesh-cartesian";
	regions: Array<{ name: string; status: "measured" | "unavailable"; reason?: string;
		minEdgeMm?: number; maxEdgeMm?: number;
		coordinateRoundoffToleranceMm?: number; maxCoordinateResidualMm?: number;
		axes?: Array<{ axis: "x" | "y" | "z"; extentMm: number; layers: number; minSpacingMm: number; maxSpacingMm: number }>;
		files?: Array<{ file: string; sha256: string }> }>;
}
const MAX_BYTES = 32 * 1024 * 1024, MAX_POINTS = 250_000, MAX_FACES = 800_000;
function bytes(file: string) {
	if (realpathSync(file) !== file) throw new Error("Linked mesh files are not measurement evidence.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd); if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_BYTES) throw new Error("Mesh file exceeds the bounded measurement limit.");
		const buffer = Buffer.alloc(stat.size); let offset = 0;
		while (offset < buffer.length) { const count = readSync(fd, buffer, offset, buffer.length - offset, offset); if (!count) throw new Error("Incomplete mesh file."); offset += count; }
		return buffer;
	} finally { closeSync(fd); }
}
function rows(buffer: Buffer, object: string, max: number) {
	const text = buffer.toString("utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	const header = /FoamFile\s*\{([^}]+)\}\s*(\d+)\s*\(([\s\S]*)\)\s*;?\s*$/.exec(text);
	if (!header || !/\bformat\s+ascii\s*;/.test(header[1]) || !new RegExp(`\\bobject\\s+${object}\\s*;`).test(header[1])) throw new Error("Only complete ASCII polyMesh arrays can be measured.");
	const count = Number(header[2]); const result = header[3].trim().split(/\r?\n/).map(row => row.trim()).filter(Boolean);
	if (!Number.isSafeInteger(count) || count < 1 || count > max || result.length !== count) throw new Error("Mesh array count or measurement budget exceeded.");
	return result;
}
export function measureCartesianRegion(pointsBytes: Buffer, facesBytes: Buffer, cells: number) {
	const points = rows(pointsBytes, "points", MAX_POINTS).map(row => {
		const values = /^\(([^()]*)\)$/.exec(row)?.[1].trim().split(/\s+/).map(Number);
		if (!values || values.length !== 3 || values.some(value => !Number.isFinite(value))) throw new Error("Invalid mesh point."); return values;
	});
	// blockMesh's interpolated coordinates can differ by a few ULPs on the same
	// nominal plane. Normalize only at floating-point roundoff scale, never at a
	// geometric/model tolerance. Full grid topology and unique faces are checked below.
	const groups = [0, 1, 2].map(axis => {
		const values = [...new Set(points.map(point => point[axis]))].sort((a, b) => a - b);
		const magnitude = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
		const tolerance = magnitude * Number.EPSILON * 64;
		const clusters: number[][] = [];
		for (const value of values) {
			const cluster = clusters.at(-1);
			if (cluster && value - cluster[0] <= tolerance) cluster.push(value);
			else clusters.push([value]);
		}
		const coordinates = clusters.map(cluster => cluster[0] + (cluster.at(-1)! - cluster[0]) / 2);
		if (coordinates.slice(1).some((value, i) => value - coordinates[i] <= tolerance * 1024))
			throw new Error("Coordinate planes are too close to distinguish from numeric roundoff; local resolution is unmeasured.");
		const mapping = new Map(clusters.flatMap((cluster, index) => cluster.map(value => [value, index] as const)));
		const residual = clusters.reduce((max, cluster, index) => cluster.reduce((current, value) => Math.max(current, Math.abs(value - coordinates[index])), max), 0);
		return { coordinates, mapping, tolerance, residual };
	});
	const axes = groups.map(group => group.coordinates);
	if (axes.some(axis => axis.length < 2) || axes.reduce((product, axis) => product * axis.length, 1) !== points.length ||
		axes.reduce((product, axis) => product * (axis.length - 1), 1) !== cells) throw new Error("Region is not a complete Cartesian grid; local thin-layer resolution is unmeasured.");
	const maps = groups.map(group => group.mapping);
	const indices = points.map(point => point.map((value, axis) => maps[axis].get(value)!));
	if (new Set(indices.map(point => point.join(","))).size !== points.length) throw new Error("Repeated Cartesian points are not accepted.");
	const seenFaces = new Set<string>();
	for (const row of rows(facesBytes, "faces", MAX_FACES)) {
		const match = /^4\s*\(\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\)$/.exec(row);
		if (!match) throw new Error("Region has non-quadrilateral faces; Cartesian resolution is unverified.");
		const labels = match.slice(1).map(Number); if (new Set(labels).size !== 4 || labels.some(label => !indices[label])) throw new Error("Invalid mesh face labels.");
		const faceKey = [...labels].sort((a, b) => a - b).join(",");
		if (seenFaces.has(faceKey)) throw new Error("Repeated Cartesian faces are not accepted."); seenFaces.add(faceKey);
		const vertices = labels.map(label => indices[label]);
		const spans = [0, 1, 2].map(axis => Math.max(...vertices.map(point => point[axis])) - Math.min(...vertices.map(point => point[axis])));
		if (spans.filter(span => span === 0).length !== 1 || spans.filter(span => span === 1).length !== 2) throw new Error("Faces do not follow adjacent Cartesian planes; local resolution is unmeasured.");
		for (let i = 0; i < 4; i++) if (vertices[i].reduce((sum, value, axis) => sum + Math.abs(value - vertices[(i + 1) % 4][axis]), 0) !== 1) throw new Error("Mesh face edges are not axis aligned.");
	}
	const [nx, ny, nz] = axes.map(axis => axis.length - 1);
	if (seenFaces.size !== (nx + 1) * ny * nz + nx * (ny + 1) * nz + nx * ny * (nz + 1)) throw new Error("Incomplete Cartesian face inventory.");
	const measured = axes.map((coordinates, index) => {
		const spacings = coordinates.slice(1).map((value, i) => (value - coordinates[i]) * 1000);
		return { axis: (["x", "y", "z"] as const)[index], extentMm: (coordinates.at(-1)! - coordinates[0]) * 1000,
			layers: coordinates.length - 1, minSpacingMm: spacings.reduce((min, value) => Math.min(min, value), Infinity), maxSpacingMm: spacings.reduce((max, value) => Math.max(max, value), 0) };
	});
	return { axes: measured, coordinateRoundoffToleranceMm: Math.max(...groups.map(group => group.tolerance)) * 1000,
		maxCoordinateResidualMm: Math.max(...groups.map(group => group.residual)) * 1000, minEdgeMm: Math.min(...measured.map(axis => axis.minSpacingMm)), maxEdgeMm: Math.max(...measured.map(axis => axis.maxSpacingMm)) };
}
export function collectMeshResolution(caseDir: string, regions: Array<{ name: string; cells: number }>): MeshResolutionEvidence {
	return { method: "saved-ascii-polymesh-cartesian", regions: regions.slice(0, 32).map(region => {
		try {
			if (!/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(region.name)) throw new Error("Invalid region name.");
			const files = ["points", "faces"].map(name => `constant/${region.name}/polyMesh/${name}`);
			const data = files.map(file => bytes(join(caseDir, file)));
			return { name: region.name, status: "measured", ...measureCartesianRegion(data[0], data[1], region.cells),
				files: files.map((file, i) => ({ file, sha256: createHash("sha256").update(data[i]).digest("hex") })) };
		} catch (error) { return { name: region.name, status: "unavailable", reason: error instanceof Error ? error.message : String(error) }; }
	}) };
}
