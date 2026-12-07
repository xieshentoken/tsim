import type { SurfacePatch } from "../../../engine/surfaces.ts";
import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray.js";
import type vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import type vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";

type SurfaceScalars = { association: "cell" | "point"; values: Float32Array };

export function thermalSurfaceScalars(patch: SurfacePatch, meshTemperatures: boolean) {
	return meshTemperatures && patch.faceTemperatureC?.length === patch.triangles.length / 3
		? { association: "cell" as const, values: patch.faceTemperatureC }
		: { association: "point" as const, values: patch.temperatureC };
}

export function bindSurfaceScalars(poly: ReturnType<typeof vtkPolyData.newInstance>, mapper: ReturnType<typeof vtkMapper.newInstance>,
	own: <T extends { delete(): void }>(object: T) => T, field: string, data: SurfaceScalars): void {
	const scalars = own(vtkDataArray.newInstance({ name: field, values: data.values, numberOfComponents: 1 }));
	if (data.association === "cell") {
		poly.getCellData().setScalars(scalars); mapper.setScalarModeToUseCellData(); mapper.setInterpolateScalarsBeforeMapping(false);
	} else {
		poly.getPointData().setScalars(scalars); mapper.setScalarModeToUsePointData(); mapper.setInterpolateScalarsBeforeMapping(true);
	}
}
