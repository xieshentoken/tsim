import { candidatePolygonRows as polygonRows, candidatePointRows as pointRows } from "./candidate-boundary-rows.ts";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { SurfaceBundle, SurfacePatch } from "../surfaces.ts";
import { appendPolygonTriangles } from "./mesh-polygon.ts";
import { readNativeMeshFile } from "./poly-mesh-ascii.ts";
import { readBoundary } from "./mesh-interfaces.ts";
import { readHistoricalFoamList } from "./historical-mesh-ascii.ts";

export interface CandidateSurfaceSelection { region: string; patch: string; }
export interface CandidateSurfacePreview {
	identity: string;
	bundle: SurfaceBundle;
	sampledFaces: number;
	totalFaces: number;
	selection?: CandidateSurfaceSelection;
}
const MAX_SAMPLED_FACES = 60_000;
const MAX_INPUT_BYTES = 4 * 1024 * 1024 * 1024;
const palette = [[91,151,192], [219,154,77], [112,173,134], [172,128,190], [203,117,116], [148,168,191]];

/** Bounded native-polygon sampling, deliberately independent of acceptance evidence. */
export async function sampleCandidateMesh(caseDir: string, regions: Array<{ name: string; kind: "solid" | "fluid" }>, selection?: CandidateSurfaceSelection, signal?: AbortSignal): Promise<Omit<CandidateSurfacePreview, "identity">> {
	const selected = selection ? regions.filter(region => region.name === selection.region) : regions.filter(region => region.kind === "solid");
	if (!selected.length) throw new Error("No candidate material surface is available.");
	const inventory = [];
	for (const region of selected) {
		const bytes = await readNativeMeshFile(join(caseDir, "constant", region.name, "polyMesh", "boundary"), 2 * 1024 * 1024, signal);
		const patches = [...readBoundary(bytes.toString("utf8")).values()]
			.filter(patch => patch.count > 0 && (!selection || patch.name === selection.patch))
			.sort((a, b) => a.first - b.first);
		if (!patches.length) throw new Error(`Candidate patch is absent in ${region.name}.`);
		inventory.push({ region, patches });
	}
	const totalFaces = inventory.reduce((sum, row) => sum + row.patches.reduce((sum, patch) => sum + patch.count, 0), 0);
	const patchCount = inventory.reduce((sum, row) => sum + row.patches.length, 0);
	if (patchCount >= MAX_SAMPLED_FACES) throw new Error("The candidate patch inventory exceeds the sampling budget.");
	const stride = Math.max(1, Math.ceil(totalFaces / (MAX_SAMPLED_FACES - patchCount)));
	const signatures = new Map<string, string>();
	for (const { region } of inventory) for (const file of ["boundary", "faces", "points"]) {
		const path = join(caseDir, "constant", region.name, "polyMesh", file);
		signatures.set(path, await signature(path));
	}
	let sampledFaces = 0;
	const surfaces: SurfacePatch[] = [];
	for (const [index, { region, patches }] of inventory.entries()) {
		const folder = join(caseDir, "constant", region.name, "polyMesh");
		const faces: Array<{ labels: number[]; patch: string }> = [];
		const needed = new Map<number, number[]>();
		let patchIndex = 0;
		await readHistoricalFoamList(join(folder, "faces"), {
			object: "faces", className: /^faceList$/, maxCount: 100_000_000,
			start: () => polygonRows((face, labels, count) => {
				while (patchIndex < patches.length && face >= patches[patchIndex].first + patches[patchIndex].count) patchIndex++;
				const patch = patches[patchIndex];
				if (!patch || face < patch.first || (face - patch.first) % stride !== 0) return;
				if (++sampledFaces > MAX_SAMPLED_FACES) throw new Error("Candidate surface exceeds the sampling budget.");
				const sampled = labels.slice(0, count);
				faces.push({ labels: sampled, patch: patch.name });
				for (const label of sampled) needed.set(label, []);
			}),
		}, MAX_INPUT_BYTES, signal);
		await readHistoricalFoamList(join(folder, "points"), {
			object: "points", className: /^(?:vectorField|pointField)$/, maxCount: 100_000_000,
			start: () => pointRows((point, xyz) => { if (needed.has(point)) needed.set(point, [...xyz]); }),
		}, MAX_INPUT_BYTES, signal);
		for (const patch of patches) {
			const positions: number[] = [], triangles: number[] = [], edges: number[] = [];
			for (const face of faces.filter(face => face.patch === patch.name)) {
				const base = positions.length / 3;
				for (const label of face.labels) {
					const xyz = needed.get(label);
					if (!xyz || xyz.length !== 3) throw new Error("Candidate polygon references a missing point.");
					positions.push(...xyz);
				}
				appendPolygonTriangles(positions, Array.from({ length: face.labels.length }, (_, i) => base + i), triangles);
				for (let i = 0; i < face.labels.length; i++) edges.push(2, base + i, base + (i + 1) % face.labels.length);
			}
			const colors = new Uint8Array(positions.length);
			for (let i = 0; i < colors.length; i += 3) colors.set(palette[index % palette.length], i);
			surfaces.push({ region: region.name, regionKind: region.kind, patch: patch.name, role: "boundary",
				positionsMm: Float32Array.from(positions), triangles: Uint32Array.from(triangles), faceEdges: Uint32Array.from(edges),
				temperatureC: new Float32Array(positions.length / 3), previewColors: colors });
		}
	}
	for (const [path, before] of signatures) if (await signature(path) !== before) throw new Error("The candidate changed while sampling its boundary display.");
	return { sampledFaces, totalFaces, selection, bundle: { time: "", twoD: false, patches: surfaces, rangeC: [0,1], preview: "geometry",
		previewNote: `Approximate candidate mesh display · ${sampledFaces.toLocaleString()} of ${totalFaces.toLocaleString()} native boundary polygons`,
		previewWarnings: ["Bounded sampling of actual candidate polygons. Gaps in this display are sampling omissions. This display does not establish CAD, contact or thermal acceptance."] } };
}

async function signature(file: string) {
	const stat = await lstat(file, { bigint: true });
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
