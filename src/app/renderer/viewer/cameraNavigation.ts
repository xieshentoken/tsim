import type { vtkCamera } from "@kitware/vtk.js/Rendering/Core/Camera.js";
import type { vtkInteractorStyleTrackballCamera } from "@kitware/vtk.js/Interaction/Style/InteractorStyleTrackballCamera.js";
import type { vtkRenderWindowInteractor } from "@kitware/vtk.js/Rendering/Core/RenderWindowInteractor.js";
import { EVENT_ABORT } from "@kitware/vtk.js/macros.js";

/** Reuse vtk's pan gesture so primary-button drags retain its camera and touch handling. */
export function bindPanNavigation(interactor:vtkRenderWindowInteractor, enabled:()=>boolean):()=>void {
	const subscription=interactor.onLeftButtonPress(data=>{
		if (!enabled()) return;
		const style=interactor.getInteractorStyle() as vtkInteractorStyleTrackballCamera;
		style.handleLeftButtonPress({...data,shiftKey:true,controlKey:false,altKey:false});
		return EVENT_ABORT;
	},1);
	return ()=>subscription.unsubscribe();
}

/** Keep the size at the focal plane when switching projection; retain orbit and pan. */
export function setCameraProjection(camera: vtkCamera, parallel: boolean): void {
	if (camera.getParallelProjection() === parallel) return;
	const tangent = Math.tan(camera.getViewAngle() * Math.PI / 360);
	if (parallel) camera.setParallelScale(camera.getDistance() * tangent);
	else {
		const focal = camera.getFocalPoint(), position = camera.getPosition();
		const ratio = camera.getParallelScale() / tangent / camera.getDistance();
		camera.setPosition(...position.map((v,i)=>focal[i]+(v-focal[i])*ratio) as [number,number,number]);
	}
	camera.setParallelProjection(parallel);
}

export function zoomCamera(camera: vtkCamera, factor: number): void {
	if (!Number.isFinite(factor) || factor <= 0) return;
	if (camera.getParallelProjection()) camera.zoom(factor);
	else camera.dolly(factor);
}
