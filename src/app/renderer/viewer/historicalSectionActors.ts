import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor.js";
import vtkCellArray from "@kitware/vtk.js/Common/Core/CellArray.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import type { HistoricalSectionRegion, MeshPointMm, SectionAxis } from "../../shared/historical-section.ts";
import type { ViewBounds } from "../../shared/model-window.ts";
import { lineActor } from "./modelWindowActors.ts";
import { axisIndex } from "./useHistoricalSection.ts";

type Own = <T extends { delete(): void }>(resource: T) => T;
export type SectionActor = ReturnType<typeof vtkActor.newInstance>;

export function sliceBounds(bounds: ViewBounds, axis: SectionAxis, coordinate: number): ViewBounds {
	const index = axisIndex(axis) * 2;
	const result: ViewBounds = [...bounds];
	result[index] = result[index + 1] = coordinate;
	return result;
}

function fillActor(own: Own, points: Float32Array, triangles: Uint32Array) {
	const poly = own(vtkPolyData.newInstance());
	poly.getPoints().setData(points, 3);
	const cells = own(vtkCellArray.newInstance());
	const indices = new Uint32Array(triangles.length / 3 * 4);
	for (let i = 0, at = 0; i < triangles.length; i += 3) {
		indices[at++] = 3;
		indices[at++] = triangles[i];
		indices[at++] = triangles[i + 1];
		indices[at++] = triangles[i + 2];
	}
	cells.setData(indices);
	poly.setPolys(cells);
	const mapper = own(vtkMapper.newInstance({ scalarVisibility: false }));
	mapper.setInputData(poly);
	const actor = own(vtkActor.newInstance());
	actor.setMapper(mapper);
	actor.getProperty().setLighting(false);
	return actor;
}

export function sectionRegionActors(own: Own, region: HistoricalSectionRegion) {
	return {
		region,
		fill: fillActor(own, region.positionsMm, region.triangles),
		wire: lineActor(own, region.positionsMm, region.lines, [0, 0, 0]),
	};
}

// Each cut has its own point numbering. Match true boundary sides in world coordinates.
function boundarySides(region: HistoricalSectionRegion) {
	const { positionsMm, polygonOffsets, polygonIndices } = region;
	const size = positionsMm.length / 3;
	const once = new Set<number>();
	const shared = new Set<number>();
	for (let face = 1; face < polygonOffsets.length; face++) {
		const start = polygonOffsets[face - 1];
		const end = polygonOffsets[face];
		for (let j = start; j < end; j++) {
			const a = polygonIndices[j];
			const b = polygonIndices[j + 1 === end ? start : j + 1];
			if (a === b) continue;
			const key = Math.min(a, b) * size + Math.max(a, b);
			if (shared.has(key)) continue;
			if (once.delete(key)) shared.add(key);
			else once.add(key);
		}
	}
	const sides = new Map<string, [number, number]>();
	for (const key of once) {
		const a = Math.floor(key / size);
		const b = key % size;
		const first = positionsMm.subarray(a * 3, a * 3 + 3).join(",");
		const last = positionsMm.subarray(b * 3, b * 3 + 3).join(",");
		sides.set(first < last ? `${first};${last}` : `${last};${first}`, [a, b]);
	}
	return sides;
}

export function sectionInterfaceActors(own: Own, regions: HistoricalSectionRegion[]) {
	if (!regions.some(region => region.kind === "fluid") || !regions.some(region => region.kind === "solid")) return [];
	const sides = regions.map(boundarySides);
	return regions.flatMap((region, i) => regions.slice(i + 1).flatMap((other, j) => {
		if (region.kind === other.kind) return [];
		const edges: number[] = [];
		for (const [key, [a, b]] of sides[i]) if (sides[i + j + 1].has(key)) edges.push(2, a, b);
		if (!edges.length) return [];
		const actor = lineActor(own, region.positionsMm, new Uint32Array(edges), [0, 0, 0], 2);
		actor.getMapper()?.setRelativeCoincidentTopologyLineOffsetParameters(-2, -5);
		return [{ actor, regions: [region.region, other.region] }];
	}));
}

export function movingPlaneActors(own: Own, bounds: ViewBounds, axis: SectionAxis, coordinate: number) {
	const i = axisIndex(axis);
	const u = (i + 1) % 3;
	const v = (i + 2) % 3;
	const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].flatMap(([a, b]) => {
		const point: MeshPointMm = [0, 0, 0];
		point[i] = coordinate;
		point[u] = bounds[2 * u + a];
		point[v] = bounds[2 * v + b];
		return point;
	});
	const points = new Float32Array(corners);
	const fill = fillActor(own, points, new Uint32Array([0, 1, 2, 0, 2, 3]));
	fill.setPickable(false);
	fill.getProperty().setColor(0.24, 0.59, 0.82);
	fill.getProperty().setOpacity(0.15);
	const frame = lineActor(own, points, new Uint32Array([5, 0, 1, 2, 3, 0]), [0.19, 0.55, 0.82], 2);
	return [fill, frame];
}
