import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import vtkCellArray from "@kitware/vtk.js/Common/Core/CellArray.js";
import type { ViewBounds } from "../../shared/model-window.ts";

type Own = <T extends { delete(): void }>(object: T) => T;
type Color = [number, number, number];

export const focusColor: Color = [1, 0.47, 0.07];

export function lineActor(own: Own, points: Float32Array, lines: Uint32Array, color: Color, width = 1) {
	const poly = own(vtkPolyData.newInstance());
	poly.getPoints().setData(points, 3);
	const cells = own(vtkCellArray.newInstance());
	cells.setData(lines);
	poly.setLines(cells);
	const mapper = own(vtkMapper.newInstance({ scalarVisibility: false }));
	mapper.setInputData(poly);
	mapper.setResolveCoincidentTopologyToPolygonOffset();
	mapper.setRelativeCoincidentTopologyLineOffsetParameters(-1, -2);
	const actor = own(vtkActor.newInstance());
	actor.setMapper(mapper);
	actor.setPickable(false);
	actor.getProperty().setColor(...color);
	actor.getProperty().setAmbient(1);
	actor.getProperty().setDiffuse(0);
	actor.getProperty().setLineWidth(width);
	return actor;
}

/** Expand a flat/point witness by a display-only padding, leaving its measured bounds unchanged. */
export function focusCameraBounds(bounds: ViewBounds, full: number[]): ViewBounds {
	const size = Math.max(full[1] - full[0], full[3] - full[2], full[5] - full[4], 1e-3);
	const span = Math.max(bounds[1] - bounds[0], bounds[3] - bounds[2], bounds[5] - bounds[4], size * 0.018);
	const out: ViewBounds = [...bounds];
	for (let axis = 0; axis < 6; axis += 2) {
		const margin = Math.max(span * 0.15, (span * 0.18 - (bounds[axis + 1] - bounds[axis])) / 2);
		out[axis] -= margin;
		out[axis + 1] += margin;
	}
	return out;
}

export function boundsActor(own: Own, b: ViewBounds) {
	const points = new Float32Array([
		b[0], b[2], b[4], b[1], b[2], b[4], b[1], b[3], b[4], b[0], b[3], b[4],
		b[0], b[2], b[5], b[1], b[2], b[5], b[1], b[3], b[5], b[0], b[3], b[5],
	]);
	return lineActor(own, points, new Uint32Array([
		2, 0, 1, 2, 1, 2, 2, 2, 3, 2, 3, 0, 2, 4, 5, 2, 5, 6, 2, 6, 7, 2, 7, 4, 2, 0, 4, 2, 1, 5, 2, 2, 6, 2, 3, 7,
	]), focusColor, 3);
}

/** Native face normal; only the arrow length is a visual scale. */
export function normalActor(own: Own, origin: number[], direction: number[], length: number) {
	const norm = Math.hypot(...direction);
	const n = direction.map(value => value / norm);
	const seed = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
	const side = [n[1] * seed[2] - n[2] * seed[1], n[2] * seed[0] - n[0] * seed[2], n[0] * seed[1] - n[1] * seed[0]];
	const tip = origin.map((value, axis) => value + n[axis] * length);
	const points = Float32Array.from([...origin, ...tip, ...tip.map((value, axis) => value - n[axis] * length * .25 + side[axis] * length * .13), ...tip.map((value, axis) => value - n[axis] * length * .25 - side[axis] * length * .13)]);
	return lineActor(own, points, Uint32Array.from([2, 0, 1, 2, 1, 2, 2, 1, 3]), [0.08, 0.4, 0.85], 4);
}
