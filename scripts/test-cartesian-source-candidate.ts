/** Exercise the desktop CAD sampler on an actual STEP and verify the source binding. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateCartesianCandidate } from "../src/engine/cad/cartesian-candidate.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import { parseStrictMeshQuality, STRICT_CHECK_MESH } from "../src/engine/foam/mesh-quality.ts";
import { candidateMeshSnapshot } from "../src/engine/foam/candidate-mesh-identity.ts";
import { homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root = resolve(import.meta.dirname, "..");
const project = await mkdtemp(join(tmpdir(), "thermal-cartesian-source-"));
const localFixture = process.argv.includes("--local-refinement");
const solidName = localFixture ? "thin_ring" : "plate";
const filename = localFixture ? "thin-ring.step" : "plate.step";
const sourceFile = join(project, filename);
const home = homeLayout(process.env.THERMAL_HOME || resolve(root, ".thermal-home"));
if (localFixture) execFileSync(join(home.runtime, "python/bin/python3"), ["-I", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
import gmsh
gmsh.initialize()
gmsh.option.setNumber("General.Terminal", 0)
gmsh.model.add("thin-annulus-native-resolution-test")
outer = gmsh.model.occ.addCylinder(0, 0, 0, 0, 0, 2, 5)
inner = gmsh.model.occ.addCylinder(0, 0, 0, 0, 0, 2, 4.3)
gmsh.model.occ.cut([(3, outer)], [(3, inner)])
gmsh.model.occ.synchronize()
gmsh.write(sys.argv[2])
gmsh.finalize()
`, join(home.runtime, "gmsh/python"), sourceFile]);
else await copyFile(join(root, "scripts/fixtures/collaboration/p6-source-plate.step"), sourceFile);
const spec: SimulationSpec = JSON.parse(await readFile(join(root, "examples/heat-sink-forced-air.spec.json"), "utf8"));
spec.geometry = { kind: "cad", format: "step", file: filename, units: "mm", unitsConfirmedByUser: true,
	bodies: [{ id: solidName, cadName: "*", material: "al6063", role: "solid" }] };
spec.fluidDomain = { kind: "enclosure", material: "air", paddingMm: { xMin: 5, xMax: 5, yMin: 5, yMax: 5, zMin: 5, zMax: 5 } };
spec.mesh = { mesher: "gmsh", resolution: "coarse", maxCells: 200_000, boundaryLayers: false };
spec.heatSources = [];
spec.interfaces = [];
spec.boundaries = [{ id: "ambient", where: { kind: "domainFace", face: "xMin" }, condition: { kind: "fixedTemperature", temperatureC: 40 } }];
const sourceSha256 = (await inspectedSource(sourceFile)).sha256;
const opts = { home, projectDir: project,
	outputParent: join(project, "checks"), sourceFile, sourceSha256, spec, spacingMm: localFixture ? 1 : 4, method: process.argv.includes("--adaptive") ? "adaptive" as const : "structured" as const };
await assert.rejects(generateCartesianCandidate({ ...opts, sourceSha256: "0".repeat(64) }), /does not match/);
await assert.rejects(generateCartesianCandidate({ ...opts, spacingMm: -1 }), /spacing/);
const mesh = await generateCartesianCandidate(opts);
assert.deepEqual(mesh.regions, ["air", solidName]);
const record = JSON.parse(await readFile(join(mesh.caseDir, "candidate-mesh.json"), "utf8"));
assert.equal(record.sourceHash, sourceSha256);
assert.deepEqual(record.regions.map((r: { name: string }) => r.name), mesh.regions);
assert.ok(Number.isSafeInteger(record.geometryEvidence.regions[0].components) && record.geometryEvidence.regions[0].components > 0);
// The thin-ring sampling grid deliberately has aliased pieces; the final
// native CAD-classified region below must still be one connected material.
if (!localFixture) assert.equal(record.geometryEvidence.regions[0].components, 1);
assert.ok(mesh.cells > 0 && mesh.cells <= spec.mesh.maxCells);
assert.equal(record.geometryEvidence.doubleOccupiedCells, 0);
if (opts.method === "adaptive") {
	assert.ok(record.regions.every((r: { nativeMm3: number }) => r.nativeMm3 > 0));
	const assigned = JSON.parse(await readFile(join(mesh.caseDir,"native-region-assignment.json"),"utf8"));
	assert.equal(assigned.cadClassificationEvidence.sourceSha256, sourceSha256);
	if (assigned.classificationMethod === "native-refinement-inherited-original-CAD-parent-control-volumes") {
		assert.equal(assigned.childCentroidOwnershipAudit.status, "measured");
		assert.equal(assigned.childCentroidOwnershipAudit.cells, mesh.cells);
		assert.equal(assigned.childCentroidOwnershipAudit.sourceSha256, sourceSha256);
		assert.equal(assigned.childCentroidOwnershipAudit.physicalAdoption, false);
	} else {
		assert.equal(assigned.classificationMethod, "original-CAD-native-cell-centroid");
		assert.equal(assigned.cadClassificationEvidence.cells, mesh.cells);
		assert.equal(assigned.cadClassificationEvidence.labelsSha256, assigned.labelSha256);
	}
	assert.ok(record.nativeResolution.initialAlignment.sourcePlanarFeatures.length > 0);
	if (localFixture) {
		assert.equal(record.nativeResolution.localRefinement.selectedRegion, solidName);
		assert.ok(record.nativeResolution.localRefinement.rounds.length > 0);
		assert.equal(record.nativeResolution.localRefinement.completedTarget, true);
		const solid = record.regions.find((r: { name: string }) => r.name === solidName);
		assert.equal(solid.nativeComponents, 1);
		assert.ok(Math.abs(solid.relative) < .05, `Measured annulus native/CAD volume error ${solid.relative}`);
	}
	const snapshot = await candidateMeshSnapshot(mesh.caseDir, mesh.regions, new AbortController().signal);
	assert.ok(snapshot.files.some(file => file.file === "constant/polyMesh/points"));
	const runtime = findRuntime(opts.home);
	assert.ok(runtime);
	const checked = await runtime.run(STRICT_CHECK_MESH + " -noFunctionObjects", { cwd: mesh.caseDir, logFile: join(project,"native-strict.log") });
	const quality = parseStrictMeshQuality(checked, mesh.regions);
	assert.ok(quality.passed, JSON.stringify(quality.problems));
}
assert.equal((await inspectedSource(sourceFile)).sha256, sourceSha256);
console.log(`Source → sampled solids → region meshes passed: ${mesh.cells} cells; ${mesh.caseDir}`);
