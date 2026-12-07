import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HistoricalMeshValidationCache, readHistoricalMeshPreview } from "../src/engine/foam/historical-mesh-preview.ts";
import { historicalPatchGeometry, showHistoricalPatch } from "../src/app/renderer/viewer/historicalMeshGeometry.ts";
import type { MeshReport } from "../src/engine/types.ts";

const root = await realpath(await mkdtemp(join(tmpdir(), "historical-mesh-preview-")));
const header = (object: string, kind: string, note = "") =>
	`/* banner */\r\nFoamFile { version 2.0; format ascii; class ${kind}; object ${object}; ${note} }\r\n`;
const list = (object: string, kind: string, rows: string[], note?: string) => `${header(object, kind, note)}${rows.length}\n(\n${rows.join("\n")}\n)\n`;
const patch = (name: string, first: number, count: number, extra = "") => `${name} { type wall; nFaces ${count}; startFace ${first}; ${extra} }`;
const relative = (region: string, object: string) => `constant/${region}/polyMesh/${object}`;
const save = async (region: string, object: string, content: string) => {
	const path = join(root, relative(region, object));
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
};
const report: MeshReport = { cells: 3, regions: [{ name: "wall", kind: "solid", cells: 2 }, { name: "water", kind: "fluid", cells: 1 }],
	checkMeshPassed: true, problems: [] };
const points = ["(0 0 0)", "(1e-3 0 0)", "(.001 +.001 0)", "(0 .001 0)", "(0 0 -1e-3)"];
const wallFaces = list("faces", "faceList", ["3(0 1 4)", "4(0 1 2 3)", "3(1 2 4)"]);

try {
	const boundary = list("boundary", "polyBoundaryMesh", [patch("empty", 1, 0), patch("inlet", 1, 1, "inGroups 1(wall);"),
		patch("interface", 2, 1, 'sampleRegion "water";')]);
	await save("wall", "boundary", boundary);
	await save("wall", "points", list("points", "pointField", points));
	await save("wall", "faces", wallFaces);
	await save("wall", "owner", list("owner", "labelList", ["0", "0", "1"], 'note "nPoints:5 nCells:2 nFaces:3 nInternalFaces:1";'));
	const neighbours = list("neighbour", "labelList", ["1"]);
	await save("wall", "neighbour", neighbours);
	await save("water", "boundary", list("boundary", "polyBoundaryMesh", [patch("outlet", 0, 1)]));
	await save("water", "points", list("points", "vectorField", points));
	await save("water", "faces", list("faces", "faceList", ["3(2 3 4)"]));
	await save("water", "owner", `${header("owner", "labelList")}1{0}; // owner list is uniform`);
	await save("water", "neighbour", list("neighbour", "labelList", []));
	const hashes = new Map<string, string>();
	const full = await readHistoricalMeshPreview(root, report, undefined, hashes);
	assert.equal(full.unavailable, undefined);
	assert.equal(full.cells, 3);
	assert.deepEqual(full.regions?.map(({ coverage }) => coverage), [{ faces: 2, displayedFaces: 2 }, { faces: 1, displayedFaces: 1 }]);
	assert.equal(full.regions?.[0].patches[0].displayedFaces, 0);
	const [solid, fluid] = full.topology!;
	assert.deepEqual([solid.region, fluid.region], ["wall", "water"]);
	assert.deepEqual(solid.patches.map(({ name, startFace, faces, triangleStart, triangleEnd }) =>
		[name, startFace, faces, triangleStart, triangleEnd]), [["empty", 0, 0, 0, 0], ["inlet", 0, 1, 0, 6], ["interface", 1, 1, 6, 9]]);
	assert.deepEqual(solid.positionsMm, Float32Array.of(0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, -1));
	assert.deepEqual(solid.faceOffsets, Uint32Array.of(0, 4, 7));
	assert.deepEqual(solid.faceVertices, Uint32Array.of(0, 1, 2, 3, 1, 2, 4));
	const inlet = historicalPatchGeometry(solid, solid.patches[1]);
	assert.deepEqual(inlet.edges, Uint32Array.of(2, 0, 1, 2, 0, 3, 2, 1, 2, 2, 2, 3));
	assert.deepEqual(inlet.bounds, [0, 1, 0, 1, 0, 0]);
	assert.deepEqual(inlet.outward, [0, 0, 1]);
	assert.deepEqual(solid.triangles.subarray(0, 6), Uint32Array.of(0, 1, 2, 0, 2, 3));
	assert.equal(solid.patches[2].interfaceWith, undefined, "Unverified interface metadata must not remove visible native surfaces.");
	assert.equal(hashes.size, 10);
	for (const [file, digest] of hashes) assert.equal(digest, createHash("sha256").update(await readFile(join(root, file))).digest("hex"));

	const validationCache = new HistoricalMeshValidationCache();
	const cachedInitial = await readHistoricalMeshPreview(root, report, undefined, undefined, undefined, { validationCache });
	assert.equal(cachedInitial.unavailable, undefined);
	const cachedFiles = new Map<string, string>();
	const cachedRegion = await readHistoricalMeshPreview(root, report, undefined, cachedFiles, { region: "wall" }, { validationCache });
	assert.equal(cachedRegion.unavailable, undefined);
	assert.deepEqual(cachedFiles, hashes, "Cached native validation still seals every original byte.");
	assert.deepEqual(cachedRegion.bounds, full.bounds, "Unselected regions retain bounds from their exact validated bytes.");
	const originalWaterFaces = await readFile(join(root, relative("water", "faces")), "utf8");
	await save("water", "faces", list("faces", "faceList", ["3(2 3 99)"]));
	const changedFiles = new Map<string, string>();
	const changedCachedRegion = await readHistoricalMeshPreview(root, report, undefined, changedFiles, { region: "wall" }, { validationCache });
	assert.match(changedCachedRegion.unavailable ?? "", /changed since its native mesh validation/);
	assert.equal(changedFiles.size, 0, "Changed undisplayed inputs cannot produce a new file seal.");
	const invalidatedRegion = await readHistoricalMeshPreview(root, report, undefined, undefined, { region: "wall" }, { validationCache });
	assert.match(invalidatedRegion.unavailable ?? "", /references a missing point/, "A failed cache revalidation returns to full native parsing.");
	await save("water", "faces", originalWaterFaces);
	assert.equal((await readHistoricalMeshPreview(root, report, undefined, undefined, { region: "wall" }, { validationCache })).unavailable, undefined);
	const cancelledCache = new AbortController();
	const cachedRequest = readHistoricalMeshPreview(root, report, cancelledCache.signal, undefined, { region: "wall" }, { validationCache });
	cancelledCache.abort(new Error("cached request cancelled"));
	await assert.rejects(cachedRequest, /cached request cancelled/);

	const fallbackHashes = new Map<string, string>();
	const overview = await readHistoricalMeshPreview(root, report, undefined, fallbackHashes, undefined, { maxTriangles: 2 });
	assert.match(overview.unavailable ?? "", /surface.*budget/i);
	assert.equal(overview.topology, undefined);
	assert.deepEqual(overview.regions?.map(region => region.coverage?.displayedFaces), [0, 0]);
	assert.deepEqual(fallbackHashes, hashes, "An over-limit overview still verifies all native inputs.");
	const selection = { region: "wall", patch: "inlet" };
	const patchHashes = new Map<string, string>();
	const isolated = await readHistoricalMeshPreview(root, report, undefined, patchHashes, selection, { maxTriangles: 2 });
	assert.equal(isolated.unavailable, undefined);
	assert.deepEqual(isolated.selection, selection);
	assert.deepEqual(isolated.topology?.map(region => region.region), ["wall"]);
	const isolatedWall = isolated.topology![0];
	assert.deepEqual(isolatedWall.patches.map(({ name, startFace, faces }) => [name, startFace, faces]), [["inlet", 0, 1]]);
	assert.deepEqual(historicalPatchGeometry(isolatedWall, isolatedWall.patches[0]).edges, inlet.edges);
	assert.deepEqual(patchHashes, hashes, "A requested patch still verifies files in every region.");
	const overflowPatch = await readHistoricalMeshPreview(root, report, undefined, new Map(), selection, { maxTriangles: 1 });
	assert.match(overflowPatch.unavailable ?? "", /patch.*budget/i);
	assert.equal(overflowPatch.topology, undefined);
	assert.deepEqual(overflowPatch.regions?.map(region => region.coverage?.displayedFaces), [0, 0]);

	const rejects = async (object: string, content: string, message: RegExp, region = "wall") => {
		const file = join(root, relative(region, object));
		const old = await readFile(file, "utf8");
		await save(region, object, content);
		const files = new Map<string, string>();
		const result = await readHistoricalMeshPreview(root, report, undefined, files);
		assert.match(result.unavailable ?? "", message);
		assert.equal(result.topology, undefined);
		assert.equal(files.size, 0);
		await save(region, object, old);
	};
	await rejects("faces", wallFaces.replace("3(0 1 4)", "3(0 1 99)"), /references a missing point/);
	await rejects("faces", wallFaces.replace("3(0 1 4)", "3(0 1 1)"), /repeats a point label/);
	await rejects("faces", wallFaces.replace("3(0 1 4)", "3(0 1 4 2)"), /face closing/);
	await rejects("faces", `${wallFaces}unexpected`, /Unexpected data after OpenFOAM list/);
	await rejects("faces", `${wallFaces}/* never closed`, /Unclosed OpenFOAM comment/);
	await rejects("points", list("points", "vectorField", ["(0 1e60 0)"]), /Invalid OpenFOAM coordinate/);
	await rejects("points", list("points", "vectorField", points).replace("format ascii", "format binary"), /uncompressed ASCII/);
	await rejects("points", `${header("points", "vectorField")}12000001(`, /points array exceeds/);
	await rejects("boundary", list("boundary", "polyBoundaryMesh", [patch("wall", 48_000_000, 1)]), /Invalid OpenFOAM boundary face inventory/);
	await rejects("boundary", boundary.replace("startFace 2;", "startFace 1;"), /boundary ranges/);
	await rejects("boundary", boundary.replace("type wall;", "type wall; type patch;"), /Invalid OpenFOAM patch field/);
	await rejects("neighbour", neighbours.replace("\n1\n)", "\n0\n)"), /same owner and neighbour/);
	await rejects("neighbour", list("neighbour", "labelList", []), /neighbour count/);
	await rejects("owner", list("owner", "labelList", ["0", "0", "2"]), /Invalid OpenFOAM cell addressing/);
	await rejects("owner", list("owner", "labelList", ["0", "0", "1"], 'note "nPoints:99 nCells:2";'), /nPoints disagrees/);
	const linked = join(root, relative("water", "faces"));
	await rm(linked);
	await symlink(join(root, relative("wall", "faces")), linked);
	assert.match((await readHistoricalMeshPreview(root, report)).unavailable ?? "", /Linked OpenFOAM files/);
	await rm(linked);
	await save("water", "faces", list("faces", "faceList", ["3(2 3 4)"]));

	// Force block-comment and lexeme boundaries across the reader's 512 KiB chunks.
	const chunk = 512 * 1024;
	const faceHeader = header("faces", "faceList");
	const prefix = `${faceHeader}1(/*${" ".repeat(chunk - faceHeader.length - 5)}*/`;
	assert.equal(prefix.length, chunk + 1);
	const toSplitLabel = " ".repeat(chunk - prefix.length % chunk - 3);
	await save("water", "faces", `${prefix}${toSplitLabel}3(0002 3 4))`);
	assert.ok((await readHistoricalMeshPreview(root, report)).topology);
	const controller = new AbortController();
	const cancelled = readHistoricalMeshPreview(root, report, controller.signal);
	controller.abort(new Error("fixture cancelled"));
	await assert.rejects(cancelled, /fixture cancelled/);

	const count = 70_003;
	const twoPatches = [patch("large", 0, count), patch("small", count, 1)];
	await save("wall", "boundary", list("boundary", "polyBoundaryMesh", twoPatches));
	await save("wall", "neighbour", list("neighbour", "labelList", []));
	await save("wall", "owner", `${header("owner", "labelList")}${count + 1}{0}`);
	const morePoints = Array.from({ length: count }, (_, i) => `(${i + 1} 0 0)`);
	await save("wall", "points", list("points", "vectorField", ["(0 1 0)", "(0 0 1)", ...morePoints]));
	const faces = Array.from({ length: count }, (_, i) => `3(0 1 ${i + 2})`);
	await save("wall", "faces", list("faces", "faceList", [...faces, "3(0 1 2)"]));
	const larger = { ...report, cells: 2, regions: [{ ...report.regions[0], cells: 1 }, report.regions[1]] };
	const large = await readHistoricalMeshPreview(root, larger);
	assert.equal(large.unavailable, undefined);
	assert.deepEqual(large.regions?.map(({ coverage }) => coverage), [{ faces: count + 1, displayedFaces: count + 1 }, { faces: 1, displayedFaces: 1 }]);
	assert.deepEqual(large.regions?.[0].patches.map(({ displayedFaces }) => displayedFaces), [count, 1]);
	const big = large.topology![0];
	const patchGeometry = historicalPatchGeometry(big, big.patches[0]);
	assert.equal(big.faceOffsets.length, count + 2);
	assert.equal(big.patches[0].triangleEnd, 3 * count);
	assert.equal(patchGeometry.edges.length, (2 * count + 1) * 3, "The complete large patch has every unique native edge.");
	for (let i = 0; i < count; i++) {
		const point = big.faceVertices[big.faceOffsets[i] + 2];
		assert.equal(big.positionsMm[3 * point], (i + 1) * 1000);
	}

	await save("wall", "boundary", list("boundary", "polyBoundaryMesh", [
		patch("wall_to_water", 0, count, "sampleRegion water; samplePatch water_to_wall;").replace("type wall;", "type mappedWall;"),
		patch("small", count, 1),
	]));
	await save("water", "boundary", list("boundary", "polyBoundaryMesh", [
		patch("water_to_wall", 0, 1, "sampleRegion wall; samplePatch wall_to_water;").replace("type wall;", "type mappedWall;"),
	]));
	const mismatch = await readHistoricalMeshPreview(root, { ...larger, conformalInterfaces: [{ regions: ["wall", "water"], faces: count }] });
	assert.match(mismatch.unavailable ?? "", /disagrees with the saved conformal face evidence/);
	await save("wall", "boundary", list("boundary", "polyBoundaryMesh", [
		patch("large", 0, count),
		patch("wall_to_water", count, 1, "sampleRegion water; samplePatch water_to_wall;").replace("type wall;", "type mappedWall;"),
	]));
	const coupled = await readHistoricalMeshPreview(root, { ...larger, conformalInterfaces: [{ regions: ["wall", "water"], faces: 1 }] });
	assert.equal(coupled.unavailable, undefined);
	assert.deepEqual(coupled.topology?.map(region => region.region), ["wall"]);
	assert.deepEqual(coupled.topology?.[0].patches.map(patch => patch.name), ["large"]);
	assert.deepEqual(coupled.regions?.map(region => region.coverage), [
		{ faces: count + 1, displayedFaces: count }, { faces: 1, displayedFaces: 0 },
	]);
	const regionSelection = { region: "wall" };
	const regionView = await readHistoricalMeshPreview(root, { ...larger, conformalInterfaces: [{ regions: ["wall", "water"], faces: 1 }] }, undefined, undefined, regionSelection);
	assert.equal(regionView.unavailable, undefined);
	assert.deepEqual(regionView.selection, regionSelection);
	assert.deepEqual(regionView.topology?.map(region => region.region), ["wall"]);
	assert.deepEqual(regionView.topology![0].patches.map(patch => patch.name), ["large", "wall_to_water"]);
	assert.equal(showHistoricalPatch("wall", regionView.topology![0].patches[1], new Set(), regionSelection), true);
	await save("wall", "boundary", list("boundary", "polyBoundaryMesh", [
		patch("before", 0, count - 1),
		patch("wall_to_water", count - 1, 1, "sampleRegion water; samplePatch water_to_wall;").replace("type wall;", "type mappedWall;"),
		patch("after", count, 1),
	]));
	const disjoint = await readHistoricalMeshPreview(root, larger);
	assert.equal(disjoint.unavailable, undefined);
	assert.deepEqual(disjoint.topology![0].patches.map(patch => [patch.name, patch.startFace, patch.faces]), [["before", 0, count - 1], ["after", count - 1, 1]]);
	assert.equal(disjoint.topology![0].faceOffsets.length, count + 1, "Disjoint native ranges use contiguous display polygons without fabricated faces.");
	const legacyMapped = await readHistoricalMeshPreview(root, larger);
	assert.deepEqual(legacyMapped.regions?.map(region => region.coverage?.displayedFaces), [count, 0], "Reciprocal native mapped patches identify internal interfaces in older accepted Cases.");
	const interfaceView = await readHistoricalMeshPreview(root, larger, undefined, undefined, { region: "water", patch: "water_to_wall" });
	assert.equal(interfaceView.topology![0].patches[0].faces, 1, "Native mapped interfaces remain available on demand.");
	assert.match((await readHistoricalMeshPreview(root, larger, undefined, undefined, { region: "absent" })).unavailable ?? "", /region is absent/);
	assert.match((await readHistoricalMeshPreview(root, larger, undefined, undefined, { region: "wall", patch: "absent" })).unavailable ?? "", /patch is absent/);
	assert.match((await readHistoricalMeshPreview(root, larger, undefined, undefined, { region: "../wall" })).unavailable ?? "", /Invalid historical mesh selection/);
	assert.match((await readHistoricalMeshPreview(root, larger, undefined, undefined, regionSelection, { maxTriangles: 1 })).unavailable ?? "", /region.*budget/i);

	console.log("Historical native mesh preview validates complete indexed surfaces and original polygon edges, including large and conformal patches.");
} finally {
	await rm(root, { recursive: true, force: true });
}
