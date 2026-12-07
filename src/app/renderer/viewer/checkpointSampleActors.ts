import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import vtkCellArray from "@kitware/vtk.js/Common/Core/CellArray.js";
import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray.js";
import type vtkColorTransferFunction from "@kitware/vtk.js/Rendering/Core/ColorTransferFunction.js";
import type { SurfacePatch } from "../../../engine/surfaces.ts";

type Own = <T extends { delete(): void }>(object: T) => T;
export const CHECKPOINT_POINT_SIZE_CSS = 2.5;

/** Keep exact sampled native positions and temperatures; create only independent vertex cells. */
export function checkpointSampleVertices(patch: SurfacePatch): Uint32Array {
	const used = new Uint8Array(patch.temperatureC.length);
	let count = 0;
	for (const index of patch.triangles) {
		if (used[index] || !Number.isFinite(patch.temperatureC[index]) ||
			![0, 1, 2].every(axis => Number.isFinite(patch.positionsMm[index * 3 + axis]))) continue;
		used[index] = 1;
		count++;
	}
	const vertices = new Uint32Array(count * 2);
	let at = 0;
	for (let index = 0; index < used.length; index++) if (used[index]) { vertices[at++] = 1; vertices[at++] = index; }
	return vertices;
}

export function checkpointSampleActor(own: Own, patch: SurfacePatch,
	lookup: ReturnType<typeof vtkColorTransferFunction.newInstance>, range: [number, number], pixelRatio = 1, opacity = 1) {
	const vertices = checkpointSampleVertices(patch);
	if (!vertices.length) return;
	const poly = own(vtkPolyData.newInstance());
	poly.getPoints().setData(patch.positionsMm, 3);
	const cells = own(vtkCellArray.newInstance()); cells.setData(vertices); poly.setVerts(cells);
	poly.getPointData().setScalars(own(vtkDataArray.newInstance({ name: "T", values: patch.temperatureC, numberOfComponents: 1 })));
	const mapper = own(vtkMapper.newInstance({ interpolateScalarsBeforeMapping: false }));
	mapper.setInputData(poly); mapper.setLookupTable(lookup); mapper.setScalarRange(...range);
	mapper.setScalarModeToUsePointData(); mapper.setScalarVisibility(true);
	const actor = own(vtkActor.newInstance()); actor.setMapper(mapper);
	actor.setPickable(false); actor.setUseBounds(false);
	actor.getProperty().setPointSize(CHECKPOINT_POINT_SIZE_CSS * pixelRatio);
	actor.getProperty().setAmbient(1); actor.getProperty().setDiffuse(0); actor.getProperty().setSpecular(0);
	actor.getProperty().setOpacity(opacity);
	return { actor, count: vertices.length / 2 };
}
