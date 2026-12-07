/** Visible and selected CAD triangles remain disjoint and conserve the shown surface. */
import assert from "node:assert/strict";
import { previewBundle } from "../src/engine/surfaces.ts";
import { geometryPartView } from "../src/app/renderer/viewer/geometryParts.ts";
import { geometryPartColor, geometryPartColorCss } from "../src/app/shared/geometry-colors.ts";
import type { SurfacePatch } from "../src/engine/surfaces.ts";

const worldTriangles = (patch: SurfacePatch) => Array.from({ length: patch.triangles.length / 3 }, (_, t) => Array.from(patch.triangles.subarray(t * 3, t * 3 + 3), i => Array.from(patch.positionsMm.subarray(i * 3, i * 3 + 3))).flat().join(","));
const checkColors = (patch: SurfacePatch) => {
	assert.ok(patch.previewColors instanceof Uint8Array);
	assert.equal(patch.previewColors.length, patch.positionsMm.length);
	for (let point = 0; point < patch.positionsMm.length / 3; point++) {
		const bodyIndex = Math.floor(patch.positionsMm[point * 3]);
		assert.deepEqual([...patch.previewColors.subarray(point * 3, point * 3 + 3)], geometryPartColor({ id: `body-${bodyIndex}`, bodyIndex }));
	}
};

const bundle = previewBundle({ patches: Array.from({ length: 1200 }, (_, i) => ({ name: `Pin ${i}`, bodyIndex: i, displayName: i % 2 ? "针翅" : "Pin", positionsMm: [i, 0, 0, i + .5, 0, 0, i, 1, 0], triangles: [0, 1, 2] })), bodies: 1200 }, "geometry");
assert.equal(bundle.patches.length, 1);
const source = Array.from(bundle.patches[0].triangles);
let view = geometryPartView(bundle, new Set());
const colored = view.patches[0];
assert.equal(colored.positionsMm, bundle.patches[0].positionsMm);
assert.equal(colored.triangles, bundle.patches[0].triangles); assert.equal(view.visibleParts.length, 1200);
checkColors(colored);
const colors = bundle.geometryParts!.map(part => geometryPartColor(part));
assert.equal(new Set(colors.map(color => color.join(","))).size, 1200);
assert.ok(colors.slice(1).every((color, i) => Math.hypot(...color.map((value, channel) => value - colors[i][channel])) > 100), "adjacent bodies must have visibly separated RGB identities");
assert.equal(geometryPartColorCss(bundle.geometryParts![42]), `rgb(${colors[42].join(", ")})`);
view = geometryPartView(bundle, new Set(), "body-42");
assert.equal(view.patches.length, 1); assert.equal(view.selectedPatch?.triangles.length, 3);
assert.deepEqual(worldTriangles(view.selectedPatch!), ["42,0,0,42.5,0,0,42,1,0"]);
assert.equal(view.patches[0].triangles.length, 1199 * 3);
assert.ok(!worldTriangles(view.patches[0]).includes("42,0,0,42.5,0,0,42,1,0"));
assert.deepEqual([...worldTriangles(view.patches[0]), ...worldTriangles(view.selectedPatch!)].sort(), worldTriangles(bundle.patches[0]).sort());
checkColors(view.patches[0]); checkColors(view.selectedPatch!);
console.log("ok  1200 bodies use one base surface and one disjoint selected surface; independent IDs preserve duplicate labels");

view = geometryPartView(bundle, new Set(["body-42"]), "body-42");
assert.equal(view.selectedPatch, undefined); assert.equal(view.visibleParts.length, 1199);
assert.equal(view.patches[0].triangles.length, 1199 * 3);
checkColors(view.patches[0]);
view = geometryPartView(bundle, new Set(bundle.geometryParts!.filter(p => p.id !== "body-42").map(p => p.id)), "body-42");
assert.equal(view.patches.length, 0); assert.equal(view.visibleParts.length, 1); assert.equal(view.selectedPatch?.triangles.length, 3);
assert.equal(view.selectedPatch?.positionsMm.length, 9, "Isolated bounds must exclude every hidden body so Fit model targets the selection.");
checkColors(view.selectedPatch!);
view = geometryPartView(bundle, new Set(bundle.geometryParts!.map(p => p.id)));
assert.equal(view.patches.length, 0); assert.equal(view.visibleParts.length, 0); assert.equal(view.selectedPatch, undefined);
assert.deepEqual(Array.from(bundle.patches[0].triangles), source);
assert.equal(bundle.patches[0].previewColors, undefined, "Colour derivation must not mutate the source geometry.");
assert.equal(geometryPartView(bundle, new Set()).patches[0], colored, "Whole-model colours should reuse the cached surface.");
console.log("ok  hide/isolate/show-all change only visible triangles and leave the source bundle immutable");
console.log("ok  component RGB identities are unique across 1200 parts and remain stable through selection, filtering and isolation; row swatches share the same RGB function");

const mesh = previewBundle({ patches: [{ name: "wall", positionsMm: [0,0,0,1,0,0,0,1,0], triangles: [0,1,2] }], cells: 1 }, "mesh");
assert.equal(mesh.geometryParts, undefined);
assert.equal(geometryPartView(mesh, new Set(), "body-42").patches, mesh.patches);
assert.equal(mesh.patches[0].previewColors, undefined);
assert.equal(geometryPartView(undefined, new Set()).patches.length, 0);
console.log("ok  mesh/result previews and missing geometry remain on their existing rendering path");
