/** Names → real STEP surface ranges; no model API, volume mesh or solver. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { previewBundle } from "../src/engine/surfaces.ts";

const root = resolve(import.meta.dirname, "..");
const env = process.env.THERMAL_GMSH_ENV ?? join(root, ".thermal-home/runtime/gmsh/gmsh-env.sh");
assert.ok(existsSync(env), "STEP preview tests need the installed gmsh runtime.");
const dir = mkdtempSync(join(tmpdir(), "thermal-step-preview-"));
const file = join(dir, "named.step");
try {
	execFileSync("bash", ["-c", '. "$1"; exec "${GMSH_PYTHON:-python3}" -I -B "$2" "$3"', "fixture", env, join(root, "scripts/dev/step-preview-fixtures.py"), file], { stdio: "pipe" });
	const hash = () => createHash("sha256").update(readFileSync(file)).digest("hex");
	const before = hash();
	const worker = new GeometryWorker(env);
	const first = await worker.preview(file, dir);
	const inspected = await worker.inspect(file, dir);
	assert.deepEqual(inspected.bodies.map(b => b.cadName), ["铜基板", "Pin", "Pin_2", "body4"]);
	const second = await worker.preview(file, dir);
	assert.deepEqual(first.patches.map(p => p.displayName), ["铜基板", "Pin", "Pin", "Body 4"]);
	assert.deepEqual(second.patches.map(p => p.displayName), first.patches.map(p => p.displayName));
	assert.deepEqual(first.patches.map(p => p.name), inspected.bodies.map(b => b.cadName));
	assert.equal(first.tessellation, "cad");
	assert.equal(first.faceCoverage!.withTriangles, first.faceCoverage!.total);
	assert.deepEqual(first.previewWarnings, []);
	assert.equal(hash(), before);
	console.log("ok  real STEP names retain UTF-8, duplicate labels, unnamed fallback and CAD selector names across BREP caching; source unchanged");
	const coarse = await worker.preview(file, dir, { previewDetail: "coarse", timeoutMs: 240_000 });
	assert.equal(coarse.previewDetail, "coarse");
	assert.equal(coarse.faceCoverage!.withTriangles, coarse.faceCoverage!.total);
	assert.deepEqual(coarse.patches.map(p => p.name), first.patches.map(p => p.name));
	assert.ok(coarse.patches.every(p => p.triangles.length > 0));
	assert.ok(coarse.patches.reduce((sum, p) => sum + p.triangles.length, 0) <= first.patches.reduce((sum, p) => sum + p.triangles.length, 0));
	const coarseBundle = previewBundle(coarse, "geometry");
	assert.match(coarseBundle.previewNote!, /Display-only coarse CAD/);
	assert.match(coarseBundle.previewWarnings!.join(" "), /not an accepted simulation mesh/);
	assert.equal(hash(), before);

	const bundle = previewBundle(first, "geometry");
	assert.equal(bundle.patches.length, 1, "large assemblies share one render surface");
	assert.equal(bundle.geometryParts?.length, 4);
	assert.equal(bundle.fields, undefined); assert.equal(bundle.preview, "geometry");
	assert.deepEqual(bundle.previewWarnings, []);
	assert.equal(new Set(bundle.geometryParts!.map(p => p.id)).size, 4);
	const surface = bundle.patches[0];
	for (const part of bundle.geometryParts!) {
		const original = first.patches[part.bodyIndex];
		assert.equal(part.triangleCount, original.triangles.length / 3);
		assert.equal(part.pointCount, original.positionsMm.length / 3);
		const tri = surface.triangles.slice(part.firstTriangle * 3, (part.firstTriangle + part.triangleCount) * 3);
		assert.ok([...tri].every(index => index >= part.firstPoint && index < part.firstPoint + part.pointCount));
		assert.deepEqual([...tri].map(index => index - part.firstPoint), original.triangles);
		// Native curve facets are inscribed. The conical body's radius is 5 mm;
		// 0.35-radian angular deflection allows this maximum chord sag.
		const facetTolerance = part.bodyIndex === 3 ? 5 * (1 - Math.cos(0.35 / 2)) + 1e-3 : 1e-3;
		assert.ok(Math.abs(part.boundsMm![0] - part.bodyIndex * 20) < facetTolerance, "body row must correspond to its actual geometry within display deflection");
		assert.ok(Math.abs(part.boundsMm![3] - (part.bodyIndex * 20 + 10)) < facetTolerance);
	}
	const total = bundle.geometryParts!.reduce((sum, part) => sum + part.triangleCount, 0);
	assert.equal(total, surface.triangles.length / 3);
	console.log("ok  display rows map exactly to the correct merged surface point/triangle ranges and physical positions");

	const triangle = { name: "Pin", displayName: "Pin", positionsMm: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: [0, 1, 2] };
	const assembly = previewBundle({ bodies: 1192, patches: Array.from({ length: 1192 }, (_, bodyIndex) => ({ ...triangle, bodyIndex })) }, "geometry");
	assert.equal(assembly.patches.length, 1); assert.equal(assembly.geometryParts!.length, 1192);
	assert.equal(new Set(assembly.geometryParts!.map(p => p.id)).size, 1192);
	const large = previewBundle({ patches: [{ ...triangle, triangles: Array.from({ length: 300_000 }, (_, i) => i % 3) }, triangle] }, "geometry");
	assert.equal(large.patches[0].triangles.length, 300_003);
	const missing = previewBundle({ patches: [{ name: "", positionsMm: [], triangles: [] }, triangle] }, "geometry");
	assert.equal(missing.geometryParts![0].name, "Body 1"); assert.equal(missing.geometryParts![0].triangleCount, 0);
	assert.equal(missing.geometryParts![0].boundsMm, undefined);
	const partial = previewBundle({ patches: [triangle], previewWarnings: ["Display tessellation is missing 1 CAD face."] }, "geometry");
	assert.deepEqual(partial.previewWarnings, ["Display tessellation is missing 1 CAD face."]);
	assert.throws(() => previewBundle({ patches: [{ ...triangle, triangles: [0, 1, 9] }] }, "geometry"), /missing point/);
	const mesh = previewBundle({ patches: [triangle, { ...triangle, name: "base" }], cells: 42 }, "mesh");
	assert.equal(mesh.geometryParts, undefined); assert.equal(mesh.patches.length, 2); assert.equal(mesh.preview, "mesh");
	assert.deepEqual(mesh.patches.map(p => p.region), ["Pin", "base"]);
	console.log("ok  1192-part identity and large triangle buffers stay in one surface; missing geometry is explicit and mesh previews retain existing regions");

	const fallbackScript = join(dir, "no-native.py");
	writeFileSync(fallbackScript, `import importlib.util,json,sys\nspec=importlib.util.spec_from_file_location("geometry_worker",sys.argv[1])\nworker=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(worker)\ngmsh=worker.gmsh\ngmsh.initialize(readConfigFiles=False)\ngmsh.option.setNumber("General.Terminal",0)\ngmsh.option.setNumber("Geometry.OCCDisableStl",1)\ntry:\n result=worker.preview({"file":sys.argv[2]})\n json.dump({"method":result["tessellation"],"coverage":result["faceCoverage"],"bodyCount":result["bodies"],"allVisible":all(p["triangles"] for p in result["patches"])},open(sys.argv[3],"w"))\nfinally:\n gmsh.finalize()\n`);
	const fallbackOutput = join(dir, "fallback.json");
	execFileSync("bash", ["-c", '. "$1"; exec "${GMSH_PYTHON:-python3}" -I -B "$2" "$3" "$4" "$5"', "fallback", env, fallbackScript, join(root, "src/engine/cad/worker.py"), file, fallbackOutput], { stdio: "pipe" });
	const fallback = JSON.parse(readFileSync(fallbackOutput, "utf8"));
	assert.equal(fallback.method, "surface"); assert.equal(fallback.bodyCount, 4); assert.equal(fallback.allVisible, true);
	assert.equal(fallback.coverage.withTriangles, fallback.coverage.total); assert.equal(hash(), before);
	console.log("ok  OCC without native display facets falls back once to the surface preview path with complete coverage and unchanged source");
	writeFileSync(fallbackScript, readFileSync(fallbackScript, "utf8").replace('worker.preview({"file":sys.argv[2]})', 'worker.preview({"file":sys.argv[2],"previewDetail":"coarse"})'));
	execFileSync("bash", ["-c", '. "$1"; exec "${GMSH_PYTHON:-python3}" -I -B "$2" "$3" "$4" "$5"', "fallback", env, fallbackScript, join(root, "src/engine/cad/worker.py"), file, fallbackOutput], { stdio: "pipe" });
	const coarseSurface = JSON.parse(readFileSync(fallbackOutput, "utf8"));
	assert.equal(coarseSurface.method, "surface"); assert.equal(coarseSurface.bodyCount, 4); assert.equal(coarseSurface.allVisible, true);
	assert.equal(coarseSurface.coverage.withTriangles, coarseSurface.coverage.total); assert.equal(hash(), before);
	console.log("ok  display-only coarse mode also preserves complete coverage when native CAD facets are unavailable");
} finally { rmSync(dir, { recursive: true, force: true }); }
