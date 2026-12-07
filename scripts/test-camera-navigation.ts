import assert from "node:assert/strict";
import vtkCamera from "@kitware/vtk.js/Rendering/Core/Camera.js";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer.js";
import { setCameraProjection, zoomCamera } from "../src/app/renderer/viewer/cameraNavigation.ts";
import { readContourCamera, restoreDefaultCamera } from "../src/app/renderer/viewer/contourCamera.ts";
import { drawFlow, includeFlowBounds } from "../src/app/renderer/viewer/flowScene.ts";
import { DEFAULT_FLOW_SCALE } from "../src/app/shared/contours.ts";
import type { FlowSliceResult } from "../src/app/shared/flow-slices.ts";

const camera = vtkCamera.newInstance();
camera.setFocalPoint(2,3,4);camera.setPosition(12,-17,34);camera.setViewUp(0,0,1);
const initial = [...camera.getPosition()], focal = [...camera.getFocalPoint()], up = [...camera.getViewUp()];
const close = (a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-9,`${a} != ${b}`);
const extent = ()=>camera.getDistance()*Math.tan(camera.getViewAngle()*Math.PI/360);
const size = extent();
setCameraProjection(camera,true);close(camera.getParallelScale(),size);
assert.deepEqual(camera.getPosition(),initial);assert.deepEqual(camera.getFocalPoint(),focal);assert.deepEqual(camera.getViewUp(),up);
setCameraProjection(camera,false);camera.getPosition().forEach((v,i)=>close(v,initial[i]));
console.log('ok projection round trip preserves focal-plane scale, orbit and pan');

const distance=camera.getDistance();zoomCamera(camera,1.2);close(camera.getDistance(),distance/1.2);
zoomCamera(camera,1/1.2);close(camera.getDistance(),distance);
setCameraProjection(camera,true);zoomCamera(camera,1.2);close(camera.getParallelScale(),size/1.2);
setCameraProjection(camera,false);close(extent(),size/1.2);
assert.deepEqual(camera.getFocalPoint(),focal);assert.deepEqual(camera.getViewUp(),up);
console.log('ok zoom works in both projections and survives switching after orthographic zoom');
const position=[...camera.getPosition()];for(const factor of [NaN,Infinity,0,-1])zoomCamera(camera,factor);
assert.deepEqual(camera.getPosition(),position);camera.delete();
console.log('ok invalid zoom factors leave the camera unchanged');

const renderer=vtkRenderer.newInstance();
const current=renderer.getActiveCamera();
const bounds:[number,number,number,number,number,number]=[10,110,-30,10,7,7];
for (const axis of ["x","y","z"] as const) {
	restoreDefaultCamera(renderer,{flowAxis:axis,bounds});
	const baseline=readContourCamera(current);
	assert.equal(baseline.parallelProjection,true);
	assert.deepEqual(baseline.focalPoint,[60,-10,7]);
	const direction=current.getDirectionOfProjection();
	assert.ok(Math.abs(direction[{x:0,y:1,z:2}[axis]]) > .999);
	assert.ok(baseline.parallelScale >= 50,"orthographic fit includes the visible data bounds");
	current.setPosition(1000,1000,1000);current.setFocalPoint(100,200,300);current.setViewUp(1,0,0);current.zoom(3);
	restoreDefaultCamera(renderer,{flowAxis:axis,bounds});
	assert.deepEqual(readContourCamera(current),baseline);
}
console.log('ok Restore view removes flow pan/zoom/rotation and fits the current plane orthographically');
restoreDefaultCamera(renderer,{bounds});
assert.equal(current.getParallelProjection(),false);
const iso=readContourCamera(current);
current.setFocalPoint(900,900,900);current.dolly(2);
restoreDefaultCamera(renderer,{bounds});
assert.deepEqual(readContourCamera(current),iso);
restoreDefaultCamera(renderer,{twoD:true,bounds});
assert.equal(current.getParallelProjection(),false);
assert.deepEqual(current.getDirectionOfProjection(),[0,1,0]);
renderer.delete();
console.log('ok Restore view retains the ordinary isometric and 2D face-on camera defaults');

// Use real vtk ribbon actors: their world geometry expands with camera zoom and stroke width.
const originalResizeObserver=globalThis.ResizeObserver;
globalThis.ResizeObserver=class {observe(){} unobserve(){} disconnect(){}};
try {
	const scene=vtkRenderer.newInstance(), view=scene.getActiveCamera();
	const results:FlowSliceResult[]=[{request:{runId:"fixture",region:"fluid",time:"1",axis:"z",positionMm:0},patch:null,rangeMps:[1,2],sampling:null,
		streamlines:{positionsMm:new Float32Array([0,0,0,20,0,0,20,10,0]),speedMps:new Float32Array([1,1.5,2]),offsets:new Uint32Array([0,3])}}];
	const empty=[Infinity,-Infinity,Infinity,-Infinity,Infinity,-Infinity];
	const physical=includeFlowBounds(results,empty);
	assert.deepEqual(physical,[0,20,0,10,0,0]);
	restoreDefaultCamera(scene,{flowAxis:"z",bounds:physical});
	const home=readContourCamera(view);
	for (const lineWidth of [.5,4,12]) {
		const owned:Array<{delete():void}>=[];
		drawFlow(scene,object=>{owned.push(object);return object;},results,DEFAULT_FLOW_SCALE,[1,2],lineWidth,{clientWidth:800,clientHeight:500} as HTMLElement);
		for (const zoom of [.25,1.2,4]) {
			view.zoom(zoom);view.setFocalPoint(100,-200,30);view.setPosition(100,-200,130);
			const measured=includeFlowBounds(results,scene.computeVisiblePropBounds());
			assert.deepEqual(measured,physical,"fit bounds use physical data, independent of screen-width ribbons");
			restoreDefaultCamera(scene,{flowAxis:"z",bounds:measured});
			assert.deepEqual(readContourCamera(view),home,"Restore view is independent of previous pan, zoom and stroke width");
		}
		scene.removeAllActors();for (const resource of owned.reverse())resource.delete();
	}
	scene.delete();
} finally {globalThis.ResizeObserver=originalResizeObserver;}
console.log('ok real screen-width ribbon actors cannot change Restore view bounds after pan, zoom or line-width changes');
