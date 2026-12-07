import { createHash } from "node:crypto";
import { join } from "node:path";
import type { HistoricalMeshPayload, HistoricalMeshRegion, HistoricalMeshSelection, ViewBounds } from "../../app/shared/model-window.ts";
import type { MeshReport } from "../types.ts";
import { meshCoordinateMm, meshLabel, readHistoricalFoamList, hashHistoricalFoamFile } from "./historical-mesh-ascii.ts";
import { HistoricalMeshBudgetError, historicalMeshBudget, historicalRegionBuilder, historicalInterfacePatches, MAX_BOUNDARY_FACES, pairHistoricalInterfaces, type NativeBoundaryPatch } from "./historical-mesh-topology.ts";
import { meshWindowProblems } from "./mesh-preview.ts";

const MAX_INPUT_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_BOUNDARY_BYTES = 2 * 1024 * 1024;
const MAX_REGIONS = 64;
const MAX_PATCHES = 1024;
// Native connectivity is streamed; its size is independent of the displayed surface.
const MAX_POINTS = 12_000_000;
const MAX_FACES = 48_000_000;
const MAX_CELLS = 16_000_000;
const MAX_WORKING_BYTES = 320 * 1024 * 1024;
const MAX_FACE_VERTICES = 1024;
const regionName = /^[\w-]{1,128}$/;
const patchName = /^[\w.:+-]{1,128}$/;

interface ValidatedInputs {
	key: string;
	files: ReadonlyMap<string, string>;
	bounds: ViewBounds;
}

/** Caller-owned, one-Case cache. Reuse always verifies every original byte and file seal. */
export class HistoricalMeshValidationCache {
	private entry?: ValidatedInputs;
	read(key: string) { return this.entry?.key === key ? this.entry : undefined; }
	remember(key: string, files: Map<string, string>, bounds: ViewBounds) {
		this.entry = { key, files: new Map(files), bounds: [...bounds] };
	}
	invalidate() { this.entry = undefined; }
}

interface BoundaryInventory {
	patches: NativeBoundaryPatch[];
	internalFaces: number;
	totalFaces: number;
}

function boundaryRows(patches: NativeBoundaryPatch[]) {
	const names = new Set<string>();
	let name: string | undefined, opened = false, field: string | undefined, depth = 0, valueCount = 0, value = "";
	const fields = new Map<string, string>();
	return { token(token: string): boolean {
		if (!name) {
			if (!patchName.test(token) || names.has(token)) throw new Error("Invalid or duplicate OpenFOAM patch name.");
			name = token;
			return false;
		}
		if (!opened) {
			if (token !== "{") throw new Error("Expected an OpenFOAM patch dictionary.");
			opened = true;
			return false;
		}
		if (!field) {
			if (token === "}") {
				const type = fields.get("type");
				if (!type || !patchName.test(type)) throw new Error(`Missing or invalid OpenFOAM patch type for ${name}.`);
				const first = meshLabel(fields.get("startFace") ?? ""), count = meshLabel(fields.get("nFaces") ?? "");
				const neighbour = fields.get("sampleRegion")?.replace(/^"(.*)"$/, "$1");
				if (neighbour !== undefined && !regionName.test(neighbour)) throw new Error(`Invalid OpenFOAM sample region for ${name}.`);
				const neighbourPatch = fields.get("samplePatch")?.replace(/^"(.*)"$/, "$1");
				if (neighbourPatch !== undefined && !patchName.test(neighbourPatch)) throw new Error(`Invalid OpenFOAM sample patch for ${name}.`);
				patches.push({ name, first, count, type, neighbour, neighbourPatch });
				names.add(name);
				name = undefined;
				opened = false;
				fields.clear();
				return true;
			}
			if (!/^\w+$/.test(token) || fields.has(token) || fields.size >= 64) throw new Error("Invalid OpenFOAM patch field.");
			field = token;
			valueCount = 0;
			return false;
		}
		if (token === ";") {
			if (depth || !valueCount) throw new Error("Invalid OpenFOAM patch field value.");
			fields.set(field, valueCount === 1 ? value : "");
			field = undefined;
			return false;
		}
		if (token === "{" || token === "}") throw new Error("Unexpected OpenFOAM patch delimiter.");
		if (token === "(") depth++;
		if (token === ")" && --depth < 0) throw new Error("Invalid OpenFOAM patch field delimiter.");
		if (!valueCount++) value = token;
		return false;
	} };
}

function boundaryInventory(patches: NativeBoundaryPatch[]): BoundaryInventory {
	patches.sort((a, b) => a.first - b.first);
	const internalFaces = patches[0].first;
	const totalFaces = patches.reduce((end, patch) => {
		if (patch.first !== end) throw new Error("OpenFOAM boundary ranges do not cover the exterior faces exactly.");
		return end + patch.count;
	}, internalFaces);
	if (totalFaces > MAX_FACES || internalFaces >= totalFaces) throw new Error("Invalid OpenFOAM boundary face inventory.");
	return { patches, internalFaces, totalFaces };
}

function pointRows(bounds: ViewBounds, points?: Float32Array) {
	let field = 0, offset = 0;
	return { token(token: string): boolean {
		if (field === 0 && token !== "(" || field === 4 && token !== ")") throw new Error("Invalid OpenFOAM point row.");
		if (field > 0 && field < 4) {
			const coordinate = meshCoordinateMm(token);
			const side = 2 * (field - 1);
			bounds[side] = Math.min(bounds[side], coordinate);
			bounds[side + 1] = Math.max(bounds[side + 1], coordinate);
			if (points) points[offset++] = coordinate;
		}
		if (++field < 5) return false;
		field = 0;
		return true;
	} };
}

function labelRows(accept: (label: number, index: number) => void) {
	let index = 0;
	return {
		token(token: string) { accept(meshLabel(token), index++); return true; },
		uniform(token: string, count: number) {
			const label = meshLabel(token);
			for (; index < count; index++) accept(label, index);
		},
	};
}

function checkAddressingNote(note: string | undefined, expected: Record<string, number>) {
	if (note === undefined) return;
	for (const key of Object.keys(expected)) {
		const values = [...note.matchAll(new RegExp(`\\b${key}:\\s*([^\\s"]*)`, "g"))];
		if (values.length && (values.length !== 1 || meshLabel(values[0][1]) !== expected[key]))
			throw new Error(`OpenFOAM ${key} disagrees with the saved mesh inventory.`);
	}
}

function faceRows(pointCount: number, accept: (face: number, labels: Uint32Array, count: number) => void) {
	// Use a per-point face stamp to validate distinct vertices without per-face allocations.
	const vertexStamps = new Uint32Array(pointCount);
	const labels = new Uint32Array(MAX_FACE_VERTICES);
	let face = 0, count = 0, field = 0;
	return { token(token: string): boolean {
		if (field === 0) {
			count = meshLabel(token);
			if (count < 3 || count > MAX_FACE_VERTICES) throw new Error("Invalid number of vertices in an OpenFOAM face.");
		} else if (field === 1) {
			if (token !== "(") throw new Error("Invalid OpenFOAM face opening.");
		} else if (field === count + 2) {
			if (token !== ")") throw new Error("Invalid OpenFOAM face closing.");
			accept(face++, labels, count);
			field = 0;
			return true;
		} else {
			const label = meshLabel(token);
			if (label >= pointCount) throw new Error("An OpenFOAM face references a missing point.");
			if (vertexStamps[label] === face + 1) throw new Error("An OpenFOAM face repeats a point label.");
			vertexStamps[label] = face + 1;
			labels[field - 2] = label;
		}
		field++;
		return false;
	} };
}

type Reader = (path: string, format: Parameters<typeof readHistoricalFoamList>[1], maxBytes?: number) => Promise<void>;
type DisplayRange = { faces: number; patches: NativeBoundaryPatch[] };

async function readRegion(region: MeshReport["regions"][number], boundary: BoundaryInventory, read: Reader,
	useWords: ReturnType<typeof historicalMeshBudget>, bounds: ViewBounds, display?: DisplayRange) {
	const folder = `constant/${region.name}/polyMesh`;
	const { internalFaces, totalFaces } = boundary;
	let points = new Float32Array(0);
	let pointCount = 0;
	await read(`${folder}/points`, { object: "points", className: /^(?:vectorField|pointField)$/, maxCount: MAX_POINTS,
		start(count) {
			if (!count) throw new Error("The OpenFOAM point array is empty.");
			pointCount = count;
			// Bound connectivity validation and rendering workspaces separately from IPC topology.
			const workingBytes = Math.max((display ? 12 : 0) * count + 4 * internalFaces + region.cells, (display ? 20 : 4) * count);
			if (workingBytes > MAX_WORKING_BYTES) throw new Error("The native mesh validation workspace exceeds the historical preview limit.");
			if (!display) return pointRows(bounds);
			points = new Float32Array(3 * count);
			return pointRows(bounds, points);
		} });
	const expected = { nPoints: pointCount, nCells: region.cells, nFaces: totalFaces, nInternalFaces: internalFaces };
	let internalOwners = new Uint32Array(internalFaces);
	let usedCells = new Uint8Array(region.cells);
	let cellCount = 0;
	const markCell = (label: number) => {
		if (label >= usedCells.length) throw new Error("Invalid OpenFOAM cell addressing.");
		cellCount += 1 - usedCells[label];
		usedCells[label] = 1;
	};
	await read(`${folder}/owner`, { object: "owner", className: /^labelList$/, maxCount: MAX_FACES,
		start(count, note) {
			if (count !== totalFaces) throw new Error("OpenFOAM owner count disagrees with the boundary ranges.");
			checkAddressingNote(note, expected);
			return labelRows((label, index) => {
				markCell(label);
				if (index < internalFaces) internalOwners[index] = label;
			});
		} });
	await read(`${folder}/neighbour`, { object: "neighbour", className: /^labelList$/, maxCount: MAX_FACES,
		start(count, note) {
			if (count !== internalFaces) throw new Error("OpenFOAM neighbour count disagrees with the boundary ranges.");
			checkAddressingNote(note, expected);
			return labelRows((label, index) => {
				if (internalOwners[index] === label) throw new Error("An OpenFOAM internal face has the same owner and neighbour.");
				markCell(label);
			});
		} });
	if (cellCount !== region.cells) throw new Error("OpenFOAM cell addressing disagrees with the saved cell count.");
	internalOwners = new Uint32Array(0);
	usedCells = new Uint8Array(0);

	let topology: ReturnType<typeof historicalRegionBuilder> | undefined;
	if (display) {
		try {
			topology = historicalRegionBuilder(region, points, display.patches, display.faces, useWords);
		} catch (error) {
			if (!(error instanceof HistoricalMeshBudgetError)) throw error;
		}
	}
	await read(`${folder}/faces`, { object: "faces", className: /^faceList$/, maxCount: MAX_FACES,
		start(count) {
			if (count !== totalFaces) throw new Error("OpenFOAM face count disagrees with the boundary ranges.");
			return faceRows(pointCount, (face, labels, vertices) => {
				if (!topology) return;
				try {
					topology.add(face, labels, vertices);
				} catch (error) {
					if (!(error instanceof HistoricalMeshBudgetError)) throw error;
					topology = undefined;
				}
			});
		} });
	return topology?.finish();
}

/** Verify every native list, even when display is limited to one patch or exceeds the display budget. */
export async function readHistoricalMeshPreview(caseDir: string, report: MeshReport, signal?: AbortSignal,
	displayedFiles?: Map<string, string>, selection?: HistoricalMeshSelection, limits?: { maxTriangles?: number; validationCache?: HistoricalMeshValidationCache }): Promise<Omit<HistoricalMeshPayload, "identity">> {
	const problems = meshWindowProblems(undefined, report);
	const hashes = new Map<string, string>();
	const cacheKey = createHash("sha256").update(caseDir).update("\0").update(JSON.stringify(report)).digest("hex");
	const validated = limits?.validationCache?.read(cacheKey);
	let bytesLeft = MAX_INPUT_BYTES;
	const readFile = async (path: string, format?: Parameters<typeof readHistoricalFoamList>[1], maxBytes = bytesLeft) => {
		try {
			const inputLimit = Math.min(maxBytes, bytesLeft);
			const result = await (format ? readHistoricalFoamList(join(caseDir, path), format, inputLimit, signal)
				: hashHistoricalFoamFile(join(caseDir, path), inputLimit, signal));
			if (validated && validated.files.get(path) !== result.sha256) throw new Error("The OpenFOAM file changed since its native mesh validation.");
			bytesLeft -= result.bytes;
			hashes.set(path, result.sha256);
		} catch (error) {
			signal?.throwIfAborted();
			const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "The uncompressed file is unavailable." : error instanceof Error ? error.message : String(error);
			throw new Error(`${path} — ${reason}`);
		}
	};
	const read: Reader = readFile;
	try {
		if (selection !== undefined) {
			if (!selection || typeof selection !== "object" || typeof selection.region !== "string" || !regionName.test(selection.region) ||
				(selection.patch !== undefined && (typeof selection.patch !== "string" || !patchName.test(selection.patch)))) throw new Error("Invalid historical mesh selection.");
			selection = { region: selection.region, ...(selection.patch !== undefined && { patch: selection.patch }) };
		}
		if (!report.regions.length || report.regions.length > MAX_REGIONS) throw new Error("There is no complete, bounded native mesh region inventory.");
		const inventory = new Map<string, BoundaryInventory>();
		let totalCells = 0, allPatches = 0;
		for (const region of report.regions) {
			if (!regionName.test(region.name) || inventory.has(region.name) || !Number.isSafeInteger(region.cells) || region.cells <= 0 || region.cells > MAX_CELLS ||
				(region.kind !== "fluid" && region.kind !== "solid")) throw new Error("The saved native mesh region inventory is invalid.");
			const checkedCells = report.quality?.regions.find(row => row.name === region.name)?.cells;
			if (checkedCells !== undefined && checkedCells !== region.cells) throw new Error("The native mesh cell count disagrees with the saved check.");
			const patches: NativeBoundaryPatch[] = [];
			await read(`constant/${region.name}/polyMesh/boundary`, { object: "boundary", className: /^polyBoundaryMesh$/, maxCount: MAX_PATCHES,
				start(count) {
					allPatches += count;
					if (!count || allPatches > MAX_PATCHES) throw new Error("The native patch inventory exceeds the historical preview limit.");
					return boundaryRows(patches);
				} }, MAX_BOUNDARY_BYTES);
			const boundary = boundaryInventory(patches);
			inventory.set(region.name, boundary);
			totalCells += region.cells;
		}
		if (report.cells !== totalCells) throw new Error("The native region cell counts disagree with the saved total.");
		if (selection && !inventory.has(selection.region)) throw new Error("The requested historical mesh region is absent in the saved Case.");
		const selectedPatch = selection?.patch !== undefined ? inventory.get(selection.region)!.patches.find(patch => patch.name === selection?.patch) : undefined;
		if (selection?.patch !== undefined && !selectedPatch?.count) throw new Error("The requested historical mesh patch is absent or empty in the saved Case.");
		const interfaces = new Set<NativeBoundaryPatch>();
		// Native reciprocal mapped boundaries identify interior region interfaces even
		// for older accepted Cases without signed-parent conformal face metadata.
		// Incomplete or inconsistent mappings remain visible rather than being guessed.
		for (const [name, boundary] of inventory) for (const patch of boundary.patches) {
			if (patch.type !== "mappedWall" || !patch.neighbour || patch.neighbour === name || !patch.neighbourPatch) continue;
			const other = inventory.get(patch.neighbour)?.patches.find(row => row.name === patch.neighbourPatch);
			if (other?.type === "mappedWall" && other.neighbour === name && other.neighbourPatch === patch.name && other.count === patch.count) {
				interfaces.add(patch);
				interfaces.add(other);
			}
		}
		for (const { first, second } of historicalInterfacePatches(inventory, report.conformalInterfaces)) {
			interfaces.add(first);
			interfaces.add(second);
		}
		const displayedPatches = new Map(report.regions.map(region => [region.name,
			selection ? region.name === selection.region ? selectedPatch ? [selectedPatch] : inventory.get(region.name)!.patches : []
				: inventory.get(region.name)!.patches.filter(patch => !interfaces.has(patch))]));
		const displayFaces = [...displayedPatches.values()].flat().reduce((sum, patch) => sum + patch.count, 0);
		const budgetMessage = selection?.patch !== undefined
			? `The native patch ${selection.region}/${selection.patch} exceeds the historical mesh display budget.`
			: selection ? `The native region ${selection.region} exceeds the historical mesh display budget. Select a boundary patch to preview it separately.`
				: "The native exterior surface exceeds the historical mesh display budget. Select a region or boundary patch to preview it separately.";
		let unavailable = displayFaces > MAX_BOUNDARY_FACES ? budgetMessage : displayFaces === 0
			? "No native exterior faces are available in this scope. Select a region or boundary patch to inspect its interfaces." : undefined;
		const useWords = historicalMeshBudget(limits?.maxTriangles);
		const topology: HistoricalMeshRegion[] = [];
		const bounds: ViewBounds = validated ? [...validated.bounds] : [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
		for (const region of report.regions) {
			const boundary = inventory.get(region.name)!;
			const patches = displayedPatches.get(region.name)!;
			const faces = patches.reduce((sum, patch) => sum + patch.count, 0);
			const display: DisplayRange | undefined = !unavailable && faces ? { faces, patches } : undefined;
			if (validated && !display) {
				for (const object of ["points", "owner", "neighbour", "faces"]) await readFile(`constant/${region.name}/polyMesh/${object}`);
				continue;
			}
			const displayed = await readRegion(region, boundary, read, useWords, bounds, display);
			if (displayed) topology.push(displayed);
			else if (display) {
				unavailable = budgetMessage;
				topology.length = 0;
			}
		}
		pairHistoricalInterfaces(topology, inventory, report.conformalInterfaces);
		const regions = report.regions.map(region => {
			const boundary = inventory.get(region.name)!;
			const faces = boundary.totalFaces - boundary.internalFaces;
			const patches = boundary.patches.map(patch => ({ name: patch.name, faces: patch.count,
				displayedFaces: !unavailable && displayedPatches.get(region.name)!.includes(patch) ? patch.count : 0 }));
			const displayedFaces = patches.reduce((sum, patch) => sum + patch.displayedFaces, 0);
			return { name: region.name, cells: region.cells, coverage: { faces, displayedFaces }, patches,
				check: report.quality?.regions.find(row => row.name === region.name)?.status,
			};
		});
		signal?.throwIfAborted();
		limits?.validationCache?.remember(cacheKey, hashes, bounds);
		for (const [file, sha256] of hashes) displayedFiles?.set(file, sha256);
		const sectionRegionKinds = Object.fromEntries(report.regions.map(region => [region.name, region.kind]));
		return { cells: totalCells, regions, problems, bounds, sectionRegionKinds, ...(selection && { selection }),
			...(unavailable ? { unavailable } : { topology }) };
	} catch (error) {
		signal?.throwIfAborted();
		limits?.validationCache?.invalidate();
		return { problems, unavailable: error instanceof Error ? error.message : String(error) };
	}
}
