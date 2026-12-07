import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { MeshPlan } from "../templates/blockmesh.ts";
import type { MeshInterfaceEvidence } from "../types.ts";

interface BoundaryPatch {
	name: string;
	type: string | undefined;
	sampleRegion: string | undefined;
	samplePatch: string | undefined;
	sampleMode: string | undefined;
	first: number;
	count: number;
}

export function readBoundary(text: string): Map<string, BoundaryPatch> {
	const plain = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	const document = /^\s*FoamFile\s*\{([^}]+)\}\s*(\d+)\s*\(([\s\S]*)\)\s*$/.exec(plain);
	if (!document || !/\bclass\s+polyBoundaryMesh\s*;/.test(document[1])) throw new Error("Invalid OpenFOAM boundary file.");
	const patches = new Map<string, BoundaryPatch>();
	for (const [, name, content] of document[3].matchAll(/([^\s{}()]+)\s*\{([^{}]+)\}/g)) {
		const field = (key: string) => new RegExp(`(?:^|\\s)${key}\\s+"?([^;\\s"]+)"?\\s*;`).exec(content)?.[1];
		const first = Number(field("startFace")), count = Number(field("nFaces"));
		if (patches.has(name) || !Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(count) || count < 0)
			throw new Error(`Invalid or duplicate mesh patch ${name}.`);
		patches.set(name, { name, type: field("type"), sampleRegion: field("sampleRegion"), samplePatch: field("samplePatch"), sampleMode: field("sampleMode"), first, count });
	}
	if (patches.size !== Number(document[2])) throw new Error("Incomplete OpenFOAM boundary file.");
	return patches;
}

/** Read just the face ranges belonging to expected interfaces. The label list can exceed the main-process heap. */
async function readInterfaceLabels(path: string, patches: BoundaryPatch[], signal?: AbortSignal): Promise<Map<string, Set<number>>> {
	const result = new Map<string, Set<number>>();
	const ranges = [...patches].sort((a, b) => a.first - b.first);
	for (let i = 1; i < ranges.length; i++) {
		if (ranges[i].first < ranges[i - 1].first + ranges[i - 1].count)
			throw new Error("OpenFOAM interface-patch face ranges overlap.");
	}
	const input = createReadStream(path);
	const lines = createInterface({ input, crlfDelay: Infinity });
	let header = "", seenHeader = false, total: number | undefined, opened = false, closed = false, index = 0, range = 0;
	try {
		for await (const raw of lines) {
			signal?.throwIfAborted();
			let line = raw.replace(/\/\/.*$/, "").trim();
			if (!seenHeader) {
				header += raw + "\n";
				if (header.length > 8192) throw new Error("OpenFOAM addressing header is too long.");
				const parsed = /\bFoamFile\s*\{([^}]+)\}/.exec(header);
				if (!parsed) continue;
				if (!/\bformat\s+ascii\s*;/.test(parsed[1]) || !/\bobject\s+faceRegionAddressing\s*;/.test(parsed[1]))
					throw new Error("Expected ASCII faceRegionAddressing from splitMeshRegions.");
				seenHeader = true;
				line = header.slice(parsed.index + parsed[0].length).trim();
			}
			for (const token of line.match(/[^()\s]+|[()]/g) ?? []) {
				if (closed) throw new Error("Unexpected data after faceRegionAddressing.");
				if (total === undefined) {
					total = Number(token);
					if (!/^\d+$/.test(token) || !Number.isSafeInteger(total)) throw new Error("Invalid faceRegionAddressing size.");
				} else if (!opened) {
					if (token !== "(") throw new Error("Invalid faceRegionAddressing list.");
					opened = true;
				} else if (token === ")") {
					closed = true;
				} else {
					const label = Number(token);
					if (!/^-?\d+$/.test(token) || !Number.isSafeInteger(label) || !label || index >= total)
						throw new Error("Invalid label in faceRegionAddressing.");
					const patch = ranges[range];
					if (patch && index >= patch.first) {
						const labels = result.get(patch.name) ?? new Set<number>();
						if (labels.has(label) || labels.has(-label)) throw new Error(`Duplicate original face on interface patch ${patch.name}.`);
						labels.add(label);
						result.set(patch.name, labels);
						if (labels.size === patch.count) range++;
					}
					index++;
				}
			}
		}
	} finally { lines.close(); input.destroy(); }
	if (!closed || total !== index || range !== ranges.length) throw new Error("Incomplete faceRegionAddressing for one or more interfaces.");
	return result;
}

/** splitMeshRegions stores the signed, one-based parent face label on either side of each interface. */
export async function verifySplitInterfaces(caseDir: string, plan: MeshPlan, signal?: AbortSignal, exactPatches = false): Promise<MeshInterfaceEvidence[]> {
	if (plan.regions.length < 2 && !plan.interfaces.length && !exactPatches) return [];
	const pairs = new Map<string, BoundaryPatch[]>();
	for (const region of plan.regions) {
		signal?.throwIfAborted();
		const meshDir = join(caseDir, "constant", region.name, "polyMesh");
		const boundary = readBoundary(await readFile(join(meshDir, "boundary"), { encoding: "utf8", signal }));
		const neighbours = plan.interfaces.flatMap(([a, b]) => a === region.name ? [b] : b === region.name ? [a] : []);
		const expected = neighbours.map(neighbour => {
			const name = `${region.name}_to_${neighbour}`;
			const patch = boundary.get(name);
			if (!patch || patch.type !== "mappedWall" || patch.sampleRegion !== neighbour ||
				patch.samplePatch !== `${neighbour}_to_${region.name}` || !patch.count)
				throw new Error(`Missing or invalid reciprocal interface patch ${name}.`);
			return patch;
		});
		const extra = [...boundary.values()].find(patch => patch.type === "mappedWall" && !expected.includes(patch));
		if (extra) throw new Error(`Unexpected mapped patch ${region.name}/${extra.name}.`);
		if (exactPatches) {
			const names = new Set([...region.patches, ...expected.map(patch => patch.name)]);
			if (boundary.size !== names.size || [...boundary.keys()].some(name => !names.has(name)) ||
				region.patches.some(name => {
					const patch = boundary.get(name);
					return !patch?.count || patch.type !== plan.patchTypes[name];
				})) throw new Error(`The returned mesh changed the approved patch layout for ${region.name}.`);
		}
		pairs.set(region.name, expected);
	}
	const labels = new Map<string, Set<number>>();
	for (const [region, patches] of pairs) {
		if (!patches.length) continue;
		const path = join(caseDir, "constant", region, "polyMesh", "faceRegionAddressing");
		for (const [patch, members] of await readInterfaceLabels(path, patches, signal))
			labels.set(`${region}/${patch}`, members);
	}
	return plan.interfaces.map(([a, b]) => {
		const left = labels.get(`${a}/${a}_to_${b}`);
		const right = labels.get(`${b}/${b}_to_${a}`);
		const mismatch = () => new Error(`Interface ${a} ↔ ${b} does not pair the same shared faces with opposite orientation.`);
		if (!left || !right || left.size !== right.size) throw mismatch();
		for (const label of left) if (!right.has(-label)) throw mismatch();
		const expected = plan.interfaceFaces?.find(({ regions }) => regions.includes(a) && regions.includes(b));
		if (plan.interfaceFaces && (!expected || left.size !== expected.faces))
			throw new Error(`Interface ${a} ↔ ${b} has ${left.size} shared faces after splitting; Gmsh reported ${expected?.faces ?? 0}.`);
		return { regions: [a, b], faces: left.size };
	});
}
