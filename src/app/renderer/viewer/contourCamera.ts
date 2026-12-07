import type { vtkCamera } from "@kitware/vtk.js/Rendering/Core/Camera.js";
import type { vtkRenderer } from "@kitware/vtk.js/Rendering/Core/Renderer.js";
import type { ContourCamera } from "../../shared/contours.ts";

export function readContourCamera(camera: vtkCamera): ContourCamera {
	return {position:[...camera.getPosition()],focalPoint:[...camera.getFocalPoint()],viewUp:[...camera.getViewUp()],
		parallelProjection:camera.getParallelProjection(),parallelScale:camera.getParallelScale(),viewAngle:camera.getViewAngle()};
}

export function applyContourCamera(renderer: vtkRenderer, value?: ContourCamera) {
	if (!value) { standardContourCamera(renderer,"iso"); return; }
	const camera = renderer.getActiveCamera();
	camera.setPosition(...value.position); camera.setFocalPoint(...value.focalPoint); camera.setViewUp(...value.viewUp);
	camera.setParallelProjection(value.parallelProjection); camera.setParallelScale(value.parallelScale); camera.setViewAngle(value.viewAngle);
	renderer.resetCameraClippingRange();
}

type CameraBounds = [number,number,number,number,number,number];
export function standardContourCamera(renderer: vtkRenderer, direction: "iso"|"x"|"y"|"z", bounds?: CameraBounds) {
	const camera = renderer.getActiveCamera();
	const position: [number,number,number] = {iso:[1,-1.4,.9],x:[1,0,0],y:[0,-1,0],z:[0,0,1]}[direction] as [number,number,number];
	camera.setFocalPoint(0,0,0); camera.setPosition(...position); camera.setViewUp(...(direction === "z" ? [0,1,0] : [0,0,1]) as [number,number,number]);
	camera.setParallelProjection(direction !== "iso"); renderer.resetCamera(bounds); renderer.resetCameraClippingRange(bounds);
}

/** A fresh fit of the current data, independent of saved contour settings. */
export function restoreDefaultCamera(renderer:vtkRenderer, options:{twoD?:boolean;flowAxis?:"x"|"y"|"z";bounds?:CameraBounds}) {
	if (options.flowAxis) { standardContourCamera(renderer,options.flowAxis,options.bounds); return; }
	const camera = renderer.getActiveCamera();
	camera.setFocalPoint(0,0,0);
	camera.setPosition(...(options.twoD ? [0,-1,0] : [1,-1.4,.9]) as [number,number,number]);
	camera.setViewUp(0,0,1);
	camera.setParallelProjection(false);
	renderer.resetCamera(options.bounds); renderer.resetCameraClippingRange(options.bounds);
}
