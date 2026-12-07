import assert from "node:assert/strict";
import { contactFacetQuadrature } from "../src/engine/foam/contact-facet-quadrature.ts";

const close=(a:number,b:number)=>assert(Math.abs(a-b)<1e-12,`${a} != ${b}`);
const integrate=(points:number[][],normal:number[],f:(p:number[])=>number)=>{
	const result=contactFacetQuadrature(points,normal);
	return result.facets.reduce((sum,facet)=>sum+facet.samples.reduce((s,node)=>s+node.weightMm2*f(node.pointMm),0),0);
};
// Degree two is exact on each native fan triangle, including a collinear split edge.
const square=[[0,0,0],[.5,0,0],[1,0,0],[1,1,0],[0,1,0]];
close(integrate(square,[0,0,1],()=>1),1);
close(integrate(square,[0,0,1],p=>p[0]),.5);
close(integrate(square,[0,0,1],p=>p[0]**2),1/3);
close(integrate(square,[0,0,1],p=>p[0]*p[1]),.25);
const triangle=[[0,0,0],[1,0,0],[0,1,0]];
assert.equal(contactFacetQuadrature(triangle,[0,0,.5]).facets.length,1);
close(integrate(triangle,[0,0,.5],p=>p[0]**2),1/12);
// A genuinely warped native quad has four individually planar, oriented facets.
const warped=[[0,0,0],[1,0,0],[1,1,.2],[0,1,0]];
const q=contactFacetQuadrature(warped,[-.1,-.1,1]);
assert(q.warpageMm>.04);assert(q.areaMm2>q.nativeAreaMm2);assert.equal(q.facets.length,4);
const reverse=contactFacetQuadrature(warped.toReversed(),[.1,.1,-1]);
close(reverse.areaMm2,q.areaMm2);
assert(q.facets.some(f=>Math.abs(f.normal[0]-q.facets[0].normal[0])>.01),"Warped fan must not reuse an averaged normal.");
assert.throws(()=>contactFacetQuadrature(square,[0,0,2]),/reproduce/);
assert.throws(()=>contactFacetQuadrature(square,[0,0,-1]),/folded/);
assert.throws(()=>contactFacetQuadrature([[0,0,0],[NaN,0,0],[0,1,0]],[0,0,1]),/Invalid/);
console.log("Native facet quadrature: exact quadratic moments, split edge, warped facets, reversed orientation and fail-closed geometry passed.");
