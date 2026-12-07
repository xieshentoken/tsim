import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { collectMeshResolution, measureCartesianRegion } from "../src/engine/foam/mesh-resolution.ts";
const foam = (name: string, rows: string[]) => Buffer.from(`FoamFile { format ascii; object ${name}; }\n${rows.length}\n(\n${rows.join("\n")}\n)\n`);
// Two complete Cartesian cells across a 2 mm layer, with 1 mm edge spacing.
const points = [[0,0,0],[0.001,0,0],[0.001,0.001,0],[0,0.001,0],[0,0,0.001],[0.001,0,0.001],[0.001,0.001,0.001],[0,0.001,0.001],[0,0,0.002],[0.001,0,0.002],[0.001,0.001,0.002],[0,0.001,0.002]];
const faces = [[0,3,2,1],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7],[4,5,6,7],[4,5,9,8],[5,6,10,9],[6,7,11,10],[7,4,8,11],[8,9,10,11]];
const pointBytes = foam("points", points.map(point => `(${point.join(" ")})`));
const faceBytes = foam("faces", faces.map(face => `4(${face.join(" ")})`));
const result = measureCartesianRegion(pointBytes, faceBytes, 2);
assert.equal(result.minEdgeMm, 1); assert.equal(result.maxEdgeMm, 1);
assert.deepEqual(result.axes.map(axis => [axis.axis, axis.extentMm, axis.layers]), [["x",1,1],["y",1,1],["z",2,2]]);
assert.throws(() => measureCartesianRegion(pointBytes, faceBytes, 3), /complete Cartesian/);
assert.throws(() => measureCartesianRegion(foam("points", points.map((point, i) => `(${point.map((value, axis) => value + (i === 0 && axis === 0 ? 0.0001 : 0)).join(" ")})`)), faceBytes, 2), /complete Cartesian/);
assert.throws(() => measureCartesianRegion(pointBytes, foam("faces", ["3(0 1 2)"]), 2), /quadrilateral/);
assert.throws(() => measureCartesianRegion(Buffer.from(pointBytes.toString().replace("ascii", "binary")), faceBytes, 2), /ASCII/);
assert.throws(() => measureCartesianRegion(pointBytes, foam("faces", ["4(0 2 3 1)"]), 2), /axis aligned/);
assert.throws(() => measureCartesianRegion(pointBytes, foam("faces", ["4(0 3 2 1)"]), 2), /Incomplete Cartesian face/);
// Faithful v2512 ASCII syntax with banner comments, exponent numbers and the
// roundoff variants seen in the genuine split-region polyMesh output.
const nativeFoam = (name: string, rows: string[]) => Buffer.from(`/* native v2512 ASCII */
FoamFile
{
 version 2.0;
 format ascii;
 class ${name === "points" ? "vectorField" : "faceList"};
 location "constant/part1/polyMesh";
 object ${name};
}
// * * *
${rows.length}
(
${rows.join("\n")}
)
// ************************************************************************* //
`);
const nativePoints = nativeFoam("points", points.map((point, i) => `(${point.map((value, axis) =>
	value === 0.001 && i % 3 === axis ? "1.0000000000000002e-3" : value === 0.002 && i % 2 ? "1.9999999999999996e-3" : value.toExponential(16)).join(" ")})`));
const native = measureCartesianRegion(nativePoints, nativeFoam("faces", faces.map(face => `4(${face.join(" ")})`)), 2);
assert.deepEqual(native.axes.map(axis => axis.layers), [1,1,2]);
assert.ok(Math.abs(native.minEdgeMm - 1) < 1e-12);
assert.ok(native.maxCoordinateResidualMm <= native.coordinateRoundoffToleranceMm);
// Meaningful geometric distortion still cannot be rounded into a valid grid.
assert.throws(() => measureCartesianRegion(Buffer.from(nativePoints.toString().replace("1.0000000000000002e-3", "1.0000000001e-3")), faceBytes, 2), /complete Cartesian/);
const caseFlag = process.argv.indexOf("--case");
if (caseFlag >= 0) {
	const casePath = process.argv[caseFlag + 1]; assert.ok(casePath, "--case needs a saved Case directory");
	const caseDir = resolve(casePath);
	const saved = JSON.parse(readFileSync(join(caseDir, ".thermal/mesh.json"), "utf8"));
	const evidence = collectMeshResolution(caseDir, saved.regions);
	assert.equal(evidence.regions.length, 2);
	for (const region of evidence.regions) {
		assert.equal(region.status, "measured", region.reason ?? region.name);
		assert.deepEqual(region.axes!.map(axis => axis.layers), [20,20,4]);
		assert.ok(Math.abs(region.axes![2].extentMm - 2) < 1e-12);
		assert.ok(Math.abs(region.minEdgeMm! - .5) < 1e-12);
		assert.ok(Math.abs(region.maxEdgeMm! - .5) < 1e-12);
	}
	console.log("PASS actual saved v2512 polyMesh:", JSON.stringify(evidence));
}
console.log("PASS measured Cartesian spacing and 2 mm/2-layer resolution, rejects malformed/unstructured evidence");
