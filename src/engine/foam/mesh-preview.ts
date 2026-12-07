import { createHash } from "node:crypto";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { MeshWindowPayload, MeshWindowProblem, ViewBounds } from "../../app/shared/model-window.ts";
import type { MeshFailureEvidence } from "../mesh-failure.ts";
import type { SurfacePatch } from "../surfaces.ts";
import type { MeshReport } from "../types.ts";
import { appendPolygonTriangles } from "./mesh-polygon.ts";
import { readBoundary } from "./mesh-interfaces.ts";
import { FoamAsciiList, meshPreviewInputBytes, MeshPreviewLimit, readNativeMeshFile } from "./poly-mesh-ascii.ts";

const MAX_POINTS = 800_000;
const MAX_FACES = 1_600_000;
const MAX_BOUNDARY_VERTICES = 1_200_000;
const MAX_SET_LABELS = 10_000;
const MAX_HIGHLIGHT_VERTICES = 16_000;
const MAX_DIAGNOSTICS = 24;
const setId = (region: string, file: string) => JSON.stringify([region, file]);
const word = /^[\w-]{1,128}$/;
type Bounds = { min: number[]; max: number[] };

export function viewBounds(bounds: Bounds): ViewBounds | undefined {
	const { min, max } = bounds;
	if (min.length !== 3 || max.length !== 3 || min.some((value, axis) => !Number.isFinite(value) || !Number.isFinite(max[axis]) || value > max[axis])) return;
	return [min[0], max[0], min[1], max[1], min[2], max[2]];
}

function boundsOf(points: Float32Array): ViewBounds | undefined {
	const bounds: Bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
	for (let i = 0; i < points.length; i++) {
		const axis = i % 3;
		bounds.min[axis] = Math.min(bounds.min[axis], points[i]);
		bounds.max[axis] = Math.max(bounds.max[axis], points[i]);
	}
	return viewBounds(bounds);
}

export function meshWindowProblems(failure?: MeshFailureEvidence, report?: MeshReport): MeshWindowProblem[] {
	const list: MeshWindowProblem[] = [];
	let omitted = 0;
	const add = (message: string, detail: string, region?: string, bounds?: ViewBounds, id = `mesh-problem-${list.length}`) => {
		if (list.length >= MAX_DIAGNOSTICS) { omitted++; return; }
		list.push({ id, message, detail, region, bounds, ...(bounds && { precision: "bounds" }) });
	};
	for (const { name, sets } of (failure?.checks ?? report?.checks)?.regions ?? []) {
		for (const set of sets) add(`${name} / ${set.name} · ${set.count} ${set.kind}(s)`,
			set.geometry ? `Native VTK bounds · ${set.geometry.file}` : `Native set · ${set.file}. No coordinates in the saved summary.`,
			name, set.geometry && viewBounds(set.geometry.boundsMm), setId(name, set.file));
	}
	for (const row of failure?.rectilinearRegions ?? [])
		add(`${row.region} / ${row.cadName}`, "Measured CAD region bounds in mm.", row.region, viewBounds(row.boundsMm));
	for (const row of failure?.gmsh?.surfaces ?? [])
		add(`Gmsh surface ${row.tag}`, "Native Gmsh surface bounds in mm.", row.region, viewBounds({ min: row.boundsMm.slice(0, 3), max: row.boundsMm.slice(3) }));
	for (const row of failure?.gmsh?.entities ?? []) if (!failure?.gmsh?.surfaces?.some(surface => row.dim === 2 && surface.tag === row.tag))
		add(`Gmsh entity ${row.dim}:${row.tag}`, "Native Gmsh entity bounds in mm.", undefined, viewBounds({ min: row.boundsMm.slice(0, 3), max: row.boundsMm.slice(3) }));
	if (!list.length && failure) add(failure.message, `Stage: ${failure.phase}. The saved diagnosis has no verified coordinates.`);
	if (omitted) list.push({ id: "more-mesh-problems", message: `${omitted} additional mesh finding(s)`, detail: "The model window reached its diagnostic display limit." });
	return list;
}

interface SurfaceBuilder {
	add(face: number[]): void;
	finish(): SurfacePatch;
}
export function surfaceBuilder(points: Float32Array, region: MeshReport["regions"][number], patch: string, neighbour?: string): SurfaceBuilder {
	const labels = new Map<number, number>();
	const coordinates: number[] = [], triangles: number[] = [], faceEdges: number[] = [];
	const seenEdges = new Set<number>();
	return {
		add(face) {
			const indices = face.map(label => {
				let index = labels.get(label);
				if (index !== undefined) return index;
				index = labels.size;
				labels.set(label, index);
				coordinates.push(points[3 * label], points[3 * label + 1], points[3 * label + 2]);
				return index;
			});
			for (let i = 0; i < indices.length; i++) {
				const a = indices[i], b = indices[(i + 1) % indices.length];
				const key = Math.min(a, b) * MAX_BOUNDARY_VERTICES + Math.max(a, b);
				if (!seenEdges.has(key)) { seenEdges.add(key); faceEdges.push(2, a, b); }
			}
			appendPolygonTriangles(coordinates, indices, triangles);
		},
		finish() {
			return { region: region.name, regionKind: region.kind, patch, role: neighbour ? "interface" : "boundary", neighbour,
				positionsMm: Float32Array.from(coordinates), triangles: Uint32Array.from(triangles),
				faceEdges: Uint32Array.from(faceEdges), temperatureC: new Float32Array(labels.size) };
		},
	};
}

export async function readPolyMeshPreview(caseDir: string, report: MeshReport, failure: MeshFailureEvidence | undefined, signal?: AbortSignal, displayedFiles?: Map<string, string>): Promise<Omit<MeshWindowPayload, "identity">> {
	const problems = meshWindowProblems(failure, report);
	let bytesLeft = meshPreviewInputBytes;
	const read = async (path: string, limit = bytesLeft) => {
		const bytes = await readNativeMeshFile(join(caseDir, path), Math.min(limit, bytesLeft), signal);
		bytesLeft -= bytes.length;
		displayedFiles?.set(path, createHash("sha256").update(bytes).digest("hex"));
		return bytes.toString("utf8");
	};
	const patches: SurfacePatch[] = [], regions: NonNullable<MeshWindowPayload["regions"]> = [];
	let cells = 0, boundaryVertices = 0;
	const evidence = failure?.checks ?? report.checks;
	if (!report.regions.length || report.regions.length > 64) return { problems, unavailable: "There is no complete, bounded native mesh region inventory." };
	try {
		for (const region of report.regions) {
			if (!word.test(region.name) || regions.some(row => row.name === region.name)) throw new Error("The native region inventory is invalid.");
			const folder = `constant/${region.name}/polyMesh`;
			const boundary = [...readBoundary(await read(`${folder}/boundary`, 2 * 1024 * 1024)).values()].sort((a, b) => a.first - b.first);
			if (boundary.length > 1_024) throw new MeshPreviewLimit("The native patch inventory exceeds the preview limit.");
			const pointRows = new FoamAsciiList(await read(`${folder}/points`), "points", /^(?:vectorField|pointField)$/, MAX_POINTS);
			const points = new Float32Array(3 * pointRows.count);
			for (let point = 0; point < pointRows.count; point++) {
				pointRows.require("(");
				for (let axis = 0; axis < 3; axis++) {
					const mm = Math.fround(pointRows.scalar() * 1000);
					if (!Number.isFinite(mm)) throw new Error("A mesh point exceeds the model window's coordinate range.");
					points[point * 3 + axis] = mm;
				}
				pointRows.require(")");
			}
			pointRows.finish();
			const owner = new FoamAsciiList(await read(`${folder}/owner`), "owner", /^labelList$/, MAX_FACES, true);
			const neighbour = new FoamAsciiList(await read(`${folder}/neighbour`), "neighbour", /^labelList$/, MAX_FACES, true);
			const faces = new FoamAsciiList(await read(`${folder}/faces`), "faces", /^faceList$/, MAX_FACES);
			let nextFace = neighbour.count;
			if (!points.length || !faces.count || owner.count !== faces.count || nextFace > faces.count) throw new Error("The native polyMesh arrays disagree.");
			for (const patch of boundary) {
				if (patch.first !== nextFace) throw new Error("OpenFOAM boundary ranges do not cover the exterior faces exactly.");
				nextFace += patch.count;
			}
			if (nextFace !== faces.count) throw new Error("OpenFOAM boundary face count does not match its face list.");
			const sets = [];
			for (const set of evidence?.regions.find(row => row.name === region.name)?.sets ?? []) {
				const target = problems.find(row => row.id === setId(region.name, set.file));
				if (!target || set.count > MAX_SET_LABELS || !word.test(set.name) ||
					![`constant/${region.name}/polyMesh/sets/${set.name}`, `0/${region.name}/polyMesh/sets/${set.name}`].includes(set.file)) continue;
				try {
					const rows = new FoamAsciiList(await read(set.file, 256 * 1024), set.name, new RegExp(`^${set.kind}Set$`), MAX_SET_LABELS);
					const labels = new Set<number>();
					for (let i = 0; i < rows.count; i++) labels.add(rows.label());
					rows.finish();
					if (labels.size !== set.count || rows.count !== set.count ||
						[...labels].some(label => label >= (set.kind === "point" ? pointRows.count : set.kind === "face" ? faces.count : MAX_FACES))) continue;
					sets.push({ target, labels, kind: set.kind, file: set.file, vertices: new Set<number>(),
						surface: set.kind === "face" ? surfaceBuilder(points, region, set.name) : undefined, vertexCount: 0 });
				} catch (error) {
					signal?.throwIfAborted();
					target.detail += ` ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			const renderable = boundary.filter(patch => patch.count > 0);
			const builders = renderable.map(patch => surfaceBuilder(points, region, patch.name, patch.sampleRegion));
			let patchIndex = 0, cellCount = 0;
			const usedCells = new Uint8Array(faces.count);
			for (let i = 0; i < faces.count; i++) {
				if (i && i % 32768 === 0) { await setImmediate(); signal?.throwIfAborted(); }
				const first = owner.label(), second = i < neighbour.count ? neighbour.label() : undefined;
				if (first >= usedCells.length || second !== undefined && (second >= usedCells.length || second === first)) throw new Error("Invalid OpenFOAM cell addressing.");
				cellCount += 1 - usedCells[first]; usedCells[first] = 1;
				if (second !== undefined) { cellCount += 1 - usedCells[second]; usedCells[second] = 1; }
				const count = faces.label();
				if (count > 1024) throw new MeshPreviewLimit("An OpenFOAM face exceeds the preview vertex limit.");
				if (count < 3) throw new Error("An OpenFOAM face has fewer than three vertices.");
				faces.require("(");
				const vertices = Array.from({ length: count }, () => faces.label());
				faces.require(")");
				if (vertices.some(label => label >= pointRows.count)) throw new Error("An OpenFOAM face references a missing point.");
				if (i >= neighbour.count) {
					boundaryVertices += count;
					if (boundaryVertices > MAX_BOUNDARY_VERTICES) throw new MeshPreviewLimit("The actual boundary faces exceed the mesh display budget.");
					const patch = renderable[patchIndex];
					if (!patch) throw new Error("Missing OpenFOAM boundary patch.");
					builders[patchIndex].add(vertices);
					if (i + 1 === patch.first + patch.count) patchIndex++;
				}
				for (const set of sets) {
					if (set.kind === "point" || !(set.kind === "face" ? set.labels.has(i) : set.labels.has(first) || second !== undefined && set.labels.has(second))) continue;
					set.vertexCount += count;
					if (set.vertices.size <= MAX_SET_LABELS) for (const label of vertices) set.vertices.add(label);
					if (set.vertexCount <= MAX_HIGHLIGHT_VERTICES) set.surface?.add(vertices);
				}
			}
			owner.finish(); neighbour.finish(); faces.finish();
			const declared = /\bnCells:\s*(\d+)/.exec(owner.header)?.[1];
			const quality = report.quality?.regions.find(row => row.name === region.name);
			if (!cellCount || cellCount !== usedCells.lastIndexOf(1) + 1 || declared !== undefined && Number(declared) !== cellCount ||
				quality?.cells !== undefined && quality.cells !== cellCount) throw new Error("Native cell count disagrees with the saved check.");
			for (const set of sets) {
				if (set.kind === "cell" && [...set.labels].some(label => !usedCells[label])) continue;
				const used = set.kind === "point" ? set.labels : set.vertices;
				if (!used.size || used.size > MAX_SET_LABELS) continue;
				const selected = new Float32Array(used.size * 3);
				let offset = 0;
				for (const label of used) { selected.set(points.subarray(label * 3, label * 3 + 3), offset); offset += 3; }
				const exactFaces = set.kind === "face" && set.vertexCount <= MAX_HIGHLIGHT_VERTICES;
				set.target.bounds = boundsOf(selected);
				set.target.precision = exactFaces ? "faces" : set.kind === "cell" ? "cell-bounds" : set.kind === "point" ? "point-bounds" : "bounds";
				if (exactFaces) set.target.surface = set.surface?.finish();
				set.target.detail = `Native ${set.kind} labels mapped to this region's polyMesh · ${set.file}`;
			}
			patches.push(...builders.map(builder => builder.finish()));
			regions.push({ name: region.name, cells: cellCount, check: quality?.status, patches: boundary.map(patch => ({ name: patch.name, faces: patch.count })) });
			cells += cellCount;
		}
		if (!patches.length) throw new Error("The native mesh has no displayable boundary faces.");
		return { cells, regions, problems, bundle: { time: "", twoD: false, patches, rangeC: [0, 1], preview: "mesh",
			previewNote: `${cells.toLocaleString("en")} cells · ${regions.length} regions · OpenFOAM boundary faces` } };
	} catch (error) {
		signal?.throwIfAborted();
		const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "The final uncompressed region polyMesh files are unavailable." : error instanceof Error ? error.message : String(error);
		// Keep the saved summaries if loading fails. A partially read replacement never becomes the current mesh.
		return { problems: meshWindowProblems(failure, report), unavailable: reason };
	}
}
