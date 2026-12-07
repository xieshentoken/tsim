import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportSurfaces } from "../src/engine/surfaces.ts";
import type { RuntimeAdapter } from "../src/engine/runtime.ts";
import type { CaseMeta } from "../src/engine/analysis.ts";

const temp = await mkdtemp(join(tmpdir(),"thermal-polygon-field-"));
const region = join(temp,"VTK-viewer","solid");
const runtime: RuntimeAdapter = {description:"Existing VTK fixture",
	run: async () => ({code:0,output:""}), start:() => { throw new Error("Unexpected solver start"); }};
const meta = (twoD:boolean) => ({plan:{regions:[{name:"solid",kind:"solid"}],patchTypes:twoD ? {front:"empty"} : {wall:"wall"}}} as unknown as CaseMeta);
const fields = (count:number) => `POINT_DATA ${count}\nFIELD attributes 1\nT 1 ${count} float\n${Array(count).fill("300").join(" ")}\n`;
try {
	await mkdir(join(region,"wall"),{recursive:true});
	const file = join(region,"wall","wall_1.vtk");
	const polygon = "POINTS 5 float\n0 0 0 1 0 0 1 1 0 0 1 0 2 1 0\nPOLYGONS 2 9\n4 0 1 2 3\n3 1 4 2\n";
	await writeFile(file,polygon + fields(5) + "CELL_DATA 2\nFIELD attributes 1\nT 1 2 float\n305 315\n");
	const get = async (twoD = false) => (await exportSurfaces(runtime,temp,meta(twoD))).patches[0];
	let patch = await get();
	assert.deepEqual([...patch.faceEdges!],[5,0,1,2,3,0,4,1,4,2,1]);
	assert.deepEqual([...patch.faceTemperatureC!].map(Math.round),[32,32,42]);
	assert.equal(Math.round(patch.temperatureC[0]),27);
	await writeFile(file,polygon + fields(5));
	patch = await get();
	assert.equal(patch.faceTemperatureC,undefined);
	assert.equal(patch.triangles.length,9);
	// A non-hexahedral cell preceding the front hex must not shift its temperature index.
	const vol = "POINTS 9 float\n0 0 0 1 0 0 1 1 0 0 1 0 0 0 1 1 0 1 1 1 1 0 1 1 2 2 0\n" +
		"CELLS 2 14\n4 0 1 2 8\n8 0 1 2 3 4 5 6 7\nCELL_TYPES 2\n10 12\n";
	await writeFile(join(region,"solid_1.vtk"),vol + fields(9) + "CELL_DATA 2\nFIELD attributes 1\nT 1 2 float\n280 345\n");
	patch = await get(true);
	assert.deepEqual([...patch.faceTemperatureC!].map(Math.round),[72,72]);
	assert.equal(patch.faceEdges!.length,6);
	console.log("PASS native 3D face and 2D cell temperatures, polygon borders, and point-only legacy output.");
} finally { await rm(temp,{recursive:true,force:true}); }
