import assert from "node:assert/strict";
import { flowRibbon, type FlowProjection } from "../src/app/renderer/viewer/flowRibbon.ts";
import type { FlowStreamlines } from "../src/app/shared/flow-slices.ts";
const lines:FlowStreamlines={positionsMm:new Float32Array([0,0,0,10,0,0,20,10,0]),speedMps:new Float32Array([1,2,3]),offsets:new Uint32Array([0,3])};
const close=(actual:number,expected:number)=>assert.ok(Math.abs(actual-expected)<1e-4,`${actual} != ${expected}`);
for(const zoom of [.5,1,4])for(const angle of [0,.4,1])for(const size of [[600,400],[1200,800]]) {
 const [width,height]=size,cos=Math.cos(angle),sin=Math.sin(angle);
 const projection:FlowProjection={width,height,project:([x,y,z])=>[.5+(x*cos-y*sin)*zoom/width,.5+(x*sin+y*cos)*zoom/height,z],unproject:([x,y,z])=>{const dx=(x-.5)*width/zoom,dy=(y-.5)*height/zoom;return [dx*cos+dy*sin,-dx*sin+dy*cos,z];}};
 for(const lineWidth of [.1,.25,.5,2,8,12]) {
  const ribbon=flowRibbon(lines,lineWidth,projection);
  assert.equal(ribbon.positions.length,18);assert.equal(ribbon.triangles.length,16);assert.deepEqual([...ribbon.speeds],[1,1,2,2,3,3]);
  const a=projection.project([...ribbon.positions.slice(0,3)] as [number,number,number]),b=projection.project([...ribbon.positions.slice(3,6)] as [number,number,number]);
  close(Math.hypot((a[0]-b[0])*width,(a[1]-b[1])*height),lineWidth);
  for(let point=0;point<3;point++)for(let axis=0;axis<3;axis++)close((ribbon.positions[6*point+axis]+ribbon.positions[6*point+3+axis])/2,lines.positionsMm[3*point+axis]);
 }
}
const repeated={...lines,positionsMm:new Float32Array([0,0,0,0,0,0,10,0,0])};
assert.ok(flowRibbon(repeated,2,{width:100,height:100,project:p=>p,unproject:p=>p}).positions.every(Number.isFinite));
const empty=flowRibbon(lines,2,{width:0,height:0,project:p=>p,unproject:p=>p});assert.equal(empty.positions.length,0);
console.log("ok triangle ribbons preserve source centers, speed colours and CSS pixel width through zoom, rotation and resize; duplicate projected points are safe");

for(const distance of [30,100]) {
 const width=800,height=500;
 const perspective:FlowProjection={width,height,project:([x,y,z])=>[.5+(x+5)/(distance-z),.5+(y-3)/(distance-z),z],unproject:([x,y,z])=>[(x-.5)*(distance-z)-5,(y-.5)*(distance-z)+3,z]};
 const receding={...lines,positionsMm:new Float32Array([0,0,0,10,0,5,20,0,10])};
 const ribbon=flowRibbon(receding,6,perspective);
 for(const index of [0,2]) {
  const a=perspective.project([...ribbon.positions.slice(index*6,index*6+3)] as [number,number,number]),b=perspective.project([...ribbon.positions.slice(index*6+3,index*6+6)] as [number,number,number]);
  close(Math.hypot((a[0]-b[0])*width,(a[1]-b[1])*height),6);
 }
}
console.log("ok perspective depth and camera translation retain the requested pixel width");
const {default:vtkRenderer}=await import("@kitware/vtk.js/Rendering/Core/Renderer.js");
const {flowProjection}=await import("../src/app/renderer/viewer/flowRibbon.ts");
const renderer=vtkRenderer.newInstance(), camera=renderer.getActiveCamera();
camera.setPosition(80,-100,120);camera.setFocalPoint(10,20,5);camera.setViewUp(0,0,1);camera.setClippingRange(.1,1000);
for(const parallel of [false,true]) {
 camera.setParallelProjection(parallel);camera.setParallelScale(80);
 const projection=flowProjection(renderer,800,500);
 for(const point of [[0,0,0],[10,30,5],[-60,10,10]] as [number,number,number][]) {
  const expected=renderer.worldToNormalizedDisplay(...point,1.6),actual=projection.project(point);
  actual.forEach((value,index)=>assert.ok(Math.abs(value-expected[index])<1e-6));
  const restored=projection.unproject(actual as [number,number,number]);
  restored.forEach((value,index)=>assert.ok(Math.abs(value-point[index])<.01,`${value} != ${point[index]}`));
 }
}
renderer.delete();
console.log("ok cached forward and inverse camera matrices match vtk perspective and orthographic projection");

// Exceed common spread-argument limits with one continuous path and many short paths.
for(const pathLength of [2,180_000]) {
 const pointCount=180_000, offsets=new Uint32Array(pointCount/pathLength+1);
 const positionsMm=new Float32Array(pointCount*3),speedMps=new Float32Array(pointCount);
 for(let index=0;index<pointCount;index++){positionsMm[index*3]=index%pathLength;positionsMm[index*3+1]=Math.floor(index/pathLength);speedMps[index]=index/pointCount;}
 for(let path=0;path<offsets.length;path++)offsets[path]=path*pathLength;
 const dense=flowRibbon({positionsMm,speedMps,offsets},.1,{width:1000,height:1000,project:([x,y,z])=>[x/1000,y/1000,z],unproject:([x,y,z])=>[x*1000,y*1000,z]});
 assert.equal(dense.positions.length,pointCount*6);assert.equal(dense.speeds.length,pointCount*2);
 assert.equal(dense.triangles.length,(pointCount-(offsets.length-1))*8);
 assert.equal(dense.positions.byteLength,pointCount*6*Float32Array.BYTES_PER_ELEMENT);
 assert.ok(dense.positions.every(Number.isFinite));
 assert.equal(dense.speeds.at(-1),speedMps.at(-1));
}
console.log("ok 180000-point paths and 90000 short paths build bounded typed ribbons without array expansion");
