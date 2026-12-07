/** Native face vertex-mean fan, matching OpenFOAM face::areaNormal/centre.
 * The samples integrate linear/quadratic functions on each planar facet. CAD
 * interval discontinuities need refinement; these samples never certify a face.
 */
type Point = number[];
const sub=(a:Point,b:Point)=>a.map((v,i)=>v-b[i]);
const cross=(a:Point,b:Point)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a:Point,b:Point)=>a.reduce((s,v,i)=>s+v*b[i],0);
const mean=(points:Point[])=>[0,1,2].map(i=>points.reduce((s,p)=>s+p[i],0)/points.length);

export function contactFacetQuadrature(points:Point[], nativeAreaVectorMm2:Point) {
	if(points.length<3||points.length>256||[...points,nativeAreaVectorMm2].some(p=>p.length!==3||p.some(v=>!Number.isFinite(v))))throw new Error("Invalid bounded native face geometry.");
	const reference=mean(points), nativeArea=Math.hypot(...nativeAreaVectorMm2);
	if(!(nativeArea>0))throw new Error("A native face has no oriented area.");
	const triangles=points.length===3?[points]:points.map((p,i)=>[p,points[(i+1)%points.length],reference]);
	const areaSum=[0,0,0], facets=[];
	let areaMm2=0;
	for(const [index,vertices] of triangles.entries()){
		const vector=cross(sub(vertices[1],vertices[0]),sub(vertices[2],vertices[0])).map(v=>v/2);
		const area=Math.hypot(...vector);
		if(area===0)continue; // Exact collinear hanging-edge triangle has zero measure.
		for(let i=0;i<3;i++)areaSum[i]+=vector[i];
		if(dot(vector,nativeAreaVectorMm2)<=0)throw new Error("A folded native face fan has no unambiguous outward facet orientation.");
		areaMm2+=area;
		facets.push({index,areaMm2:area,normal:vector.map(v=>v/area),vertices,
			centreMm:mean(vertices),samples:[0,1,2].map(major=>({
				pointMm:[0,1,2].map(d=>vertices.reduce((s,p,i)=>s+p[d]*(i===major?2/3:1/6),0)),weightMm2:area/3,
			}))});
	}
	if(Math.hypot(...sub(areaSum,nativeAreaVectorMm2))>nativeArea*1e-9)throw new Error("Facet areas do not reproduce the actual native face vector.");
	return {method:"native-vertex-mean-fan-degree-two" as const,areaMm2,nativeAreaMm2:nativeArea,
		warpageMm:Math.max(...points.map(p=>Math.abs(dot(sub(p,reference),nativeAreaVectorMm2)/nativeArea))),facets};
}
