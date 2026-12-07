import assert from "node:assert/strict";
import { measuredContactPolygon, contactCellCentre } from "../src/engine/foam/contact-polyhedron.ts";

// Right triangular prism. Its true centroid is off the bounding-box midpoint.
const points = [[0,0,0],[3,0,0],[0,6,0],[0,0,2],[3,0,2],[0,6,2],[1.5,0,2]];
const faces = [[2,1,0],[3,6,4,5],[0,1,4,6,3],[1,2,5,4],[2,0,3,5]];
const shell = faces.map(face => ({points:face.map(i=>points[i]),owner:true}));
const near = (actual: number[] | null, expected: number[]) => {
	assert(actual);
	for (let i=0; i<3; i++) assert(Math.abs(actual[i]-expected[i]) < 1e-12);
};
near(contactCellCentre(shell), [1,2,1]);
const adjacent = shell.map((face,i)=>i===1?{points:face.points.toReversed(),owner:false}:face);
near(contactCellCentre(adjacent), [1,2,1]);
assert.equal(contactCellCentre(shell.slice(1)),null);
const cap=measuredContactPolygon(shell[1].points);
near(cap.centreMm,[1,2,2]);assert.equal(cap.axis,2);assert.equal(cap.direction,1);assert.equal(cap.areaMm2,9);
const sloped = measuredContactPolygon(shell[3].points);
assert.equal(sloped.axis,null);assert(sloped.areaMm2>0);
near(sloped.normal, [2/Math.sqrt(5),1/Math.sqrt(5),0]);
console.log("Native contact moments passed for a non-box cell, a split axial face, reversed addressing and an incomplete shell.");
