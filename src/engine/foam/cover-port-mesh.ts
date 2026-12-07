import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { EXTERIOR } from "../templates/patches.ts";
import type { LayerResult } from "../cad/worker.ts";
import { areaInDisk, polygonArea, type Point2 } from "./disk-area.ts";
import type { CoverPlate } from "../../spec/schema.ts";
import { readBoundary } from "./mesh-interfaces.ts";

async function* asciiRows(file: string, object: string, signal?: AbortSignal) {
	const stream = createReadStream(file, { signal });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		let header = "", total: number | undefined, count = 0, body = false;
		for await (const raw of lines) {
			signal?.throwIfAborted();
			const line = raw.trim();
			if (!body) {
				if (line === "(") {
					const match = /FoamFile\s*\{([^}]+)\}[\s\S]*\n\s*(\d+)\s*$/.exec(header);
					if (!match || !/\bformat\s+ascii\s*;/.test(match[1]) ||
						!new RegExp(`\\bobject\\s+${object}\\s*;`).test(match[1])) throw new Error(`Invalid ASCII mesh ${object}.`);
					total = Number(match[2]);
					body = true;
				} else {
					header += raw + "\n";
					if (header.length > 8192) throw new Error(`Invalid mesh ${object} header.`);
				}
			} else if (line === ")" || line === ");") {
				if (count !== total) throw new Error(`Incomplete mesh ${object}.`);
				return;
			} else if (line) {
				yield [count++, line] as const;
			}
		}
		throw new Error(`Incomplete mesh ${object}.`);
	} finally { lines.close(); stream.destroy(); }
}

const coordinateTolerance = 1e-7; // ASCII OpenFOAM coordinates, in metres.

export interface CoverPortReference {
	z: number;
	cellSize: number;
	areas: NonNullable<LayerResult["portAreas"]>;
}

function readPortReferences(cover: CoverPlate, reference: CoverPortReference) {
	if (!Number.isFinite(reference.z) || !Number.isFinite(reference.cellSize) || reference.cellSize <= 0)
		throw new Error("Missing cover plane or mesh resolution for port verification.");
	if (!Array.isArray(reference.areas) || reference.areas.length !== cover.ports.length)
		throw new Error("Missing complete CAD net opening evidence for the cover ports.");
	return new Map(cover.ports.map(port => {
		const rows = reference.areas.filter(row => row?.name === port.id);
		const expectedNominal = Math.PI * (port.diameterMm / 2000) ** 2;
		if (rows.length !== 1 || !Number.isFinite(rows[0].openAreaM2) || rows[0].openAreaM2 <= 0 ||
			!Number.isFinite(rows[0].nominalAreaM2) || Math.abs(rows[0].nominalAreaM2 - expectedNominal) > expectedNominal * 1e-9 ||
			rows[0].openAreaM2 > expectedNominal * (1 + 1e-9))
			throw new Error(`Invalid CAD net opening evidence for port ${port.id}.`);
		return [port.id, rows[0]];
	}));
}

async function coverPoints(mesh: string, z: number, signal?: AbortSignal) {
	const points = new Map<number, Point2>();
	for await (const [index, line] of asciiRows(join(mesh, "points"), "points", signal)) {
		const xyz = line.slice(1, -1).trim().split(/\s+/).map(Number);
		if (!line.startsWith("(") || !line.endsWith(")") || xyz.length !== 3 || !xyz.every(Number.isFinite))
			throw new Error("Invalid cover mesh point.");
		if (Math.abs(xyz[2] - z) <= coordinateTolerance) points.set(index, [xyz[0], xyz[1]]);
	}
	return points;
}

function faceVertices(line: string, points: Map<number, Point2>): Point2[] | undefined {
	const row = /^(\d+)\s*\(\s*(\d+(?:\s+\d+)*)\s*\)$/.exec(line);
	const labels = row?.[2].split(/\s+/).map(Number);
	if (!row || !labels || labels.length !== Number(row[1]) || labels.length < 3) throw new Error("Invalid cover mesh face.");
	const vertices = labels.map(label => points.get(label));
	return vertices.every(point => point !== undefined) ? vertices : undefined;
}

function centerInDisk(vertices: Point2[], radius: number): boolean {
	const [x, y] = vertices.reduce(([x, y], [u, v]) => [x + u, y + v], [0, 0]);
	return Math.hypot(x, y) <= vertices.length * (radius + coordinateTolerance);
}

function nearDisk(vertices: Point2[], radius: number): boolean {
	return vertices.some(([x]) => x <= radius) && vertices.some(([x]) => x >= -radius) &&
		vertices.some(([, y]) => y <= radius) && vertices.some(([, y]) => y >= -radius);
}

/** Measure actual patches and compare CAD net area using only the measured circular rim discrepancy as allowance. */
export async function verifyCoverPortMesh(caseDir: string, cover: CoverPlate, reference: CoverPortReference, signal?: AbortSignal, patchNames?: Readonly<Record<string, string>>) {
	const geometry = readPortReferences(cover, reference);
	const mesh = join(caseDir, "constant", cover.material, "polyMesh");
	const boundary = readBoundary(await readFile(join(mesh, "boundary"), { encoding: "utf8", signal }));
	const usedPatches = new Set<string>();
	const ports = cover.ports.map(port => {
		const patchName = patchNames ? patchNames[port.id] : port.id;
		if (!patchName || usedPatches.has(patchName)) throw new Error(`Missing or ambiguous mesh patch binding for port ${port.id}.`);
		usedPatches.add(patchName);
		const patch = boundary.get(patchName);
		if (!patch?.count || patch.type !== "patch") throw new Error(`Missing open port ${cover.material}/${patchName}.`);
		const radius = port.diameterMm / 2000;
		if (reference.cellSize >= radius) throw new Error(`Mesh resolution cannot distinguish the opening of port ${port.id}.`);
		return { patch, portId: port.id, radius, cx: port.xMm / 1000, cy: port.yMm / 1000, count: 0,
			areaM2: 0, rimOutsideM2: 0, rimUnassignedM2: 0 };
	});
	const exterior = boundary.get(EXTERIOR);
	const ranges = [...ports.map(port => ({ patch: port.patch, port })),
		...(exterior?.count ? [{ patch: exterior, port: undefined }] : [])].sort((a, b) => a.patch.first - b.patch.first);
	if (!ranges.length) return [];
	for (let i = 1; i < ranges.length; i++) {
		const previous = ranges[i - 1].patch;
		if (ranges[i].patch.first < previous.first + previous.count) throw new Error("Port and exterior face ranges overlap.");
	}
	const points = await coverPoints(mesh, reference.z, signal);
	let next = 0;
	for await (const [index, line] of asciiRows(join(mesh, "faces"), "faces", signal)) {
		const { patch, port } = ranges[next];
		if (index < patch.first) continue;
		const face = faceVertices(line, points);
		if (port) {
			const vertices = face?.map(([x, y]): Point2 => [x - port.cx, y - port.cy]);
			const outerRadius = port.radius + reference.cellSize + coordinateTolerance;
			if (!vertices || vertices.some(([x, y]) => Math.hypot(x, y) > outerRadius) || !centerInDisk(vertices, port.radius))
				throw new Error(`Port ${patch.name} includes a face outside its confirmed cover opening.`);
			const area = polygonArea(vertices);
			port.count++;
			port.areaM2 += area;
			port.rimOutsideM2 += Math.max(0, area - areaInDisk(vertices, port.radius));
		} else if (face) {
			for (const opening of ports) {
				const vertices = face.map(([x, y]): Point2 => [x - opening.cx, y - opening.cy]);
				if (!nearDisk(vertices, opening.radius) || centerInDisk(vertices, opening.radius)) continue;
				// Only the part of an exterior face within one local cell of the circular rim contributes.
				const nearRim = areaInDisk(vertices, opening.radius) - areaInDisk(vertices, opening.radius - reference.cellSize);
				opening.rimUnassignedM2 += Math.max(0, nearRim);
			}
		}
		if (index + 1 === patch.first + patch.count && ++next === ranges.length) break;
	}
	if (next !== ranges.length) throw new Error("Incomplete OpenFOAM faces at the cover openings.");
	return ports.map(({ patch, portId, count, areaM2, rimOutsideM2, rimUnassignedM2 }) => {
		if (count !== patch.count || !(areaM2 > 0)) throw new Error(`Invalid net mesh opening for port ${patch.name}.`);
		const { openAreaM2, nominalAreaM2 } = geometry.get(portId)!;
		const differenceM2 = areaM2 - openAreaM2;
		const toleranceM2 = rimOutsideM2 + rimUnassignedM2 + nominalAreaM2 * 1e-10; // Floating-point area residue.
		return { region: cover.material, patch: patch.name, areaM2, comparison: {
			nominalAreaM2, openAreaM2, differenceM2, rimOutsideM2, rimUnassignedM2, toleranceM2,
			passed: toleranceM2 < openAreaM2 && Math.abs(differenceM2) <= toleranceM2,
		} };
	});
}
