import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { SimulationSpec } from "../../spec/schema.ts";

type Point = [number, number, number];
interface SetBounds { pointCount: number; boundsMm: { min: Point; max: Point } }
interface BadSet {
	name: string;
	kind: "cell" | "face" | "point";
	count: number;
	file: string;
	geometry?: SetBounds & { file: string };
}

/** Generated fluids have native mesh region identities but no matching STEP body name. */
export function generatedMeshDomain(spec: SimulationSpec, region: string) {
	if (spec.exteriorAir?.material === region) return "exteriorAir" as const;
	const fluid = spec.fluidDomain;
	if (fluid && "material" in fluid && fluid.material === region) return fluid.kind;
}

export interface MeshCheckEvidence {
	logFile: string;
	regions: Array<{ name: string; sourceCadPattern?: string; generatedDomain?: ReturnType<typeof generatedMeshDomain>; sets: BadSet[];
		checks?: { file: string; sha256: string; jsonParsed: boolean } }>;
}

const safeWord = /^[a-zA-Z0-9_-]{1,128}$/;

function readBounded(caseDir: string, relative: string, bytes: number, prefix = false): Buffer | undefined {
	const path = join(caseDir, relative);
	let fd: number | undefined;
	try {
		if (realpathSync(path) !== path) return;
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const st = fstatSync(fd);
		if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || (!prefix && st.size > bytes)) return;
		const buffer = Buffer.alloc(Math.min(st.size, bytes));
		let offset = 0;
		while (offset < buffer.length) {
			const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
			if (!count) return;
			offset += count;
		}
		return buffer;
	} catch { return; }
	finally { if (fd !== undefined) closeSync(fd); }
}

function readSets(caseDir: string, region: string): BadSet[] {
	const sets: BadSet[] = [];
	for (const time of ["constant", "0"]) {
		const folder = `${time}/${region}/polyMesh/sets`;
		const path = join(caseDir, folder);
		let files: string[];
		try {
			if (realpathSync(path) !== path) continue;
			files = readdirSync(path);
		} catch { continue; }
		for (const name of files.filter(file => safeWord.test(file)).sort().slice(0, 32)) {
			const file = `${folder}/${name}`;
			const source = readBounded(caseDir, file, 8192, true);
			const header = source && /\bFoamFile\s*\{([^}]+)\}\s*(?:\/\/[^\n]*\s*)*(\d+)\s*\(/.exec(source.toString());
			if (!header) continue;
			const kind = /\bclass\s+(cell|face|point)Set\s*;/.exec(header[1])?.[1] as BadSet["kind"] | undefined;
			const count = Number(header[2]);
			if (kind && Number.isSafeInteger(count) && count > 0) sets.push({ name, kind, count, file });
		}
	}
	return sets;
}

/** Points exported by OpenFOAM's VTK writer, in metre-scale mesh coordinates. */
function vtkBounds(bytes: Buffer): SetBounds | undefined {
	const xml = bytes.toString("utf8");
	const root = /<VTKFile\b([^>]+)>/.exec(xml)?.[1] ?? "";
	const piece = /<Piece\b[^>]*\bNumberOfPoints=['"](\d+)['"]/.exec(xml);
	const points = /<Points>\s*<DataArray\b([^>]*)>([\s\S]*?)<\/DataArray>\s*<\/Points>/.exec(xml);
	const pointCount = Number(piece?.[1]);
	if (!piece || !points || !/\btype=['"](?:PolyData|UnstructuredGrid)['"]/.test(root) || /\bcompressor=/.test(root) ||
		!Number.isSafeInteger(pointCount) || pointCount < 1 || pointCount > 250_000) return;
	const min: Point = [Infinity, Infinity, Infinity], max: Point = [-Infinity, -Infinity, -Infinity];
	const update = (i: number, coordinate: number) => {
		const axis = i % 3, mm = coordinate * 1000;
		if (!Number.isFinite(mm)) return false;
		min[axis] = Math.min(min[axis], mm);
		max[axis] = Math.max(max[axis], mm);
		return true;
	};
	if (/\bformat=['"]ascii['"]/.test(points[1])) {
		const values = points[2].trim().split(/\s+/);
		if (values.length !== 3 * pointCount || !values.every((value, i) => update(i, Number(value)))) return;
	} else {
		const type = /\btype=['"]Float(32|64)['"]/.exec(points[1])?.[1];
		if (!type || !/\bformat=['"]binary['"]/.test(points[1]) || !/\bbyte_order=['"]LittleEndian['"]/.test(root)) return;
		const width = Number(type) / 8, header = /\bheader_type=['"]UInt64['"]/.test(root) ? 8 : 4;
		// Some VTK writers encode the header and array as separate base64 blocks.
		const chunks = points[2].replace(/\s+/g, "").match(/[^=]+={0,2}/g) ?? [];
		const data = Buffer.concat(chunks.map(value => Buffer.from(value, "base64")));
		if (data.length !== header + width * pointCount * 3 ||
			(header === 8 ? data.readBigUInt64LE() !== BigInt(data.length - header) : data.readUInt32LE() !== data.length - header)) return;
		for (let i = 0; i < pointCount * 3; i++) {
			const offset = header + i * width;
			if (!update(i, width === 4 ? data.readFloatLE(offset) : data.readDoubleLE(offset))) return;
		}
	}
	return { pointCount, boundsMm: { min, max } };
}

export function collectMeshCheckEvidence(caseDir: string, names: string[], spec: SimulationSpec): MeshCheckEvidence {
	const regions = names.filter(name => safeWord.test(name)).map(name => {
		const file = `checkMesh_${name}.json`;
		const bytes = readBounded(caseDir, file, 256 * 1024);
		let jsonParsed = false;
		if (bytes) {
			try { jsonParsed = !!JSON.parse(bytes.toString()); } catch { /* Preserve the original receipt hash. */ }
		}
		const sourceCadPattern = spec.geometry.kind === "cad" ? spec.geometry.bodies.find(body => body.id === name)?.cadName : undefined;
		return { name, sourceCadPattern, ...(!sourceCadPattern && { generatedDomain: generatedMeshDomain(spec, name) }), sets: readSets(caseDir, name),
			...(bytes && { checks: { file, sha256: createHash("sha256").update(bytes).digest("hex"), jsonParsed } }) };
	});
	const multiplicities = new Map<string, number>();
	for (const region of regions) for (const set of region.sets) multiplicities.set(set.name, 1 + (multiplicities.get(set.name) ?? 0));
	// v2512 writes all-region geometry into a shared directory. A repeated set name has no reliable owner there.
	let remaining = 6;
	for (const region of regions) for (const set of region.sets) {
		if (remaining <= 0 || multiplicities.get(set.name) !== 1) continue;
		const time = set.file.split("/", 1)[0];
		for (const file of [`postProcessing/${time}/${set.name}/${set.name}.vtp`, `postProcessing/${time}/${set.name}.vtp`]) {
			const bytes = readBounded(caseDir, file, 8 * 1024 * 1024);
			if (!bytes) continue;
			const geometry = vtkBounds(bytes);
			if (!geometry) continue;
			set.geometry = { file, ...geometry };
			remaining--;
			break;
		}
	}
	return { logFile: "log.checkMesh", regions };
}
