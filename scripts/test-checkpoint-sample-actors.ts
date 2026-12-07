import assert from "node:assert/strict";
import vtkColorTransferFunction from "@kitware/vtk.js/Rendering/Core/ColorTransferFunction.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import { CHECKPOINT_POINT_SIZE_CSS, checkpointSampleActor, checkpointSampleVertices } from "../src/app/renderer/viewer/checkpointSampleActors.ts";
import type { SurfacePatch } from "../src/engine/surfaces.ts";
const patch: SurfacePatch = { region: "solid", regionKind: "solid", patch: "boundary", role: "boundary",
	positionsMm: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 9, 9, 9),
	temperatureC: Float32Array.of(39.5, 40, 40.5, 500), triangles: Uint32Array.of(0, 1, 2, 0, 2, 1) };
const originalPositions = patch.positionsMm.slice();
const originalTemperatures = patch.temperatureC.slice();
assert.deepEqual(checkpointSampleVertices(patch), Uint32Array.of(1, 0, 1, 1, 1, 2), "Only exact visible referenced native vertices become independent points.");
assert.equal(checkpointSampleVertices({ ...patch, temperatureC: Float32Array.of(39.5, NaN, 40.5, 500) }).length, 4);
const resources: Array<{delete(): void; isDeleted?(): boolean}> = [];
const own = <T extends {delete(): void}>(value: T): T => { resources.push(value); return value; };
try {
	const lut = own(vtkColorTransferFunction.newInstance());
	const previousOffsets = vtkMapper.getResolveCoincidentTopology();
	lut.addRGBPoint(39.5, 0.26, 0, 0.34); lut.addRGBPoint(40.5, 0.99, 0.91, 0.15);
	const sample = checkpointSampleActor(own, patch, lut, [39.5, 40.5], 2, 0.8)!;
	const mapper = sample.actor.getMapper()!;
	const poly = mapper.getInputData();
	assert.equal(sample.count, 3);
	assert.equal(poly.getPoints().getData(), patch.positionsMm, "Point coordinates are the existing native array, with no generated connecting geometry.");
	assert.equal(poly.getPointData().getScalars().getData(), patch.temperatureC, "Temperatures retain exact source values and are not interpolated.");
	assert.equal(poly.getPolys().getNumberOfCells(), 0);
	assert.equal(poly.getLines().getNumberOfCells(), 0);
	assert.equal(poly.getVerts().getNumberOfCells(), 3);
	assert.equal(mapper.getLookupTable(), lut, "The surface and point overlay share one scalar lookup table.");
	assert.deepEqual(mapper.getScalarRange(), [39.5, 40.5]);
	assert.equal(mapper.getInterpolateScalarsBeforeMapping(), false);
	assert.equal(sample.actor.getProperty().getPointSize(), CHECKPOINT_POINT_SIZE_CSS * 2, "Point size is fixed in CSS pixels, including Retina.");
	assert.equal(sample.actor.getProperty().getOpacity(), 0.8);
	assert.equal(sample.actor.getUseBounds(), false);
	assert.equal(sample.actor.getPickable(), false);
	assert.equal(vtkMapper.getResolveCoincidentTopology(), previousOffsets, "Checkpoint overlays must not change global vtk rendering settings for ordinary results.");
	assert.deepEqual(patch.positionsMm, originalPositions);
	assert.deepEqual(patch.temperatureC, originalTemperatures);
} finally { for (const resource of resources.reverse()) if (!resource.isDeleted?.()) resource.delete(); }
console.log("PASS exact native sampled points, shared surface lookup/range, fixed pixel size, no connected interpolation or data mutation");
