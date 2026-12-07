/** Verified exact junction -> whole source CAD graft -> ordinary engineering mesh acceptance. No solver. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { reviewGeometrySpec } from "../src/app/main/simulation-workflow/model-review-spec.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { appNumericEnvironment } from "../src/engine/topology/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const root = resolve(import.meta.dirname, ".."), work = await realpath(await mkdtemp(join(tmpdir(), "thermal-junction-graft-")));
const home = homeLayout(join(work, "home")); ensureHome(home);
await symlink(join(process.env.THERMAL_HOME ?? join(root, ".thermal-home"), "runtime"), home.runtime);
const env = appNumericEnvironment(home, appCadEnvironment(home, childEnv(home)));
const project = join(work, "project"); await mkdir(project);
const source = join(project, "fixture.step"), gmshEnv = join(home.runtime, "gmsh/gmsh-env.sh");
const overlap = process.argv.includes("--overlap");
const verifiedFixture = join(root, "qa/measured-29-body/junction-repair-20261202", overlap ? "graft-overlap-verified" : "graft-verified");
await copyFile(join(verifiedFixture, "fixture-source.step"), source);
const worker = new GeometryWorker(gmshEnv, { env, script: join(root, "src/engine/cad/worker.py") });
const inventory = await worker.inspect(source, join(work, "inspect"));
const sourceSha256 = createHash("sha256").update(await readFile(source)).digest("hex");
const spec: SimulationSpec = { schemaVersion: "0.1", title: "Verified junction graft", scale: "device", runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "fixture.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: inventory.bodies.map((body, i) => ({ id: i ? "polymer" : "metal", cadName: body.cadName, role: "solid", material: "al" })) },
	materials: { al: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900, conductivity: { kind: "isotropic", wPerMK: 200 }, source: { kind: "library", libraryId: "al6063" } }, air: { kind: "fluid", name: "Air", preset: "air" } },
	fluidDomain: { kind: "enclosure", material: "air", paddingMm: { xMin: 1, xMax: 1, yMin: 1, yMax: 1, zMin: 1, zMax: 1 } },
	heatSources: [], boundaries: (["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] as const).map(face => ({ id: `wall_${face}`, where: { kind: "domainFace", face }, condition: { kind: "fixedTemperature", temperatureC: 25 } })),
	interfaces: [{ between: ["metal", "polymer"], resistance: { kind: "perfectContact" } }],
	physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
	mesh: { mesher: "gmsh", resolution: "coarse", cellSizeMm: .3, maxCells: 300000, boundaryLayers: false,
		cadBoundaryRefinement: { sourceSha256, scopes: [{ regions: ["metal", "polymer"], min: [-.0008, -.0008, -.0008], max: [.0008, .0008, .0008], size: .00015, thickness: .0004 }], acceptance: { volumeRelativeTolerance: .001, interfaceAreaRelativeTolerance: .001 } } },
	outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
if (process.argv.includes("--source-shells")) {
 spec.mesh.cadBoundaryRefinement!.partitionMethod = "source-shells";
 spec.mesh.cadBoundaryRefinement!.partitionWitnesses = [
  { label: "original air", point: [-.0005,0,.00065], sourceRegions: [], expectedRegion: "air" },
  ...(overlap ? [{ label: "approved original overlap", point: [.00002,0,0] as [number,number,number], sourceRegions: ["metal","polymer"], expectedRegion: "metal" }] : []),
 ];
}
const folder = join(project, "engineering-inputs", "junction"); await mkdir(folder, { recursive: true });
await cp(verifiedFixture, join(folder, "candidate"), { recursive: true });
const repaired = { file: join(folder, "candidate/junction-result.json"), result: JSON.parse(await readFile(join(folder, "candidate/junction-result.json"), "utf8")) };
assert.equal(repaired.result.source.sha256, sourceSha256);
assert.equal(repaired.result.status, "verified", JSON.stringify(repaired.result.blockers));
const receiptSha256 = createHash("sha256").update(await readFile(repaired.file)).digest("hex");
spec.mesh.junctionRepairs = [{ receiptFile: "engineering-inputs/junction/candidate/junction-result.json", receiptSha256 }];
const native = findRuntime(home); assert.ok(native);
const engine = new LocalEngine({ projectDir: project, geometry: worker, runtime: { description: native.description, run(command, opts) { assert.ok(/^(gmshToFoam|splitMeshRegions|checkMesh)\b/.test(command)||command==="wmake"||command.includes("/nativeMaterialPoints' -regions")); return native.run(command, opts); }, start() { throw new Error("No thermal solver is authorized."); } }, calibrationFile: join(work, "no-calibration.json"), localModelBytes: async () => 0 });
const review = reviewGeometrySpec({...spec}, "fixture.step")!;
assert.deepEqual(review.mesh.junctionRepairs,spec.mesh.junctionRepairs);
const phases:string[] = [];
const preview = await engine.previewThermalDomains(review,{onProgress:e=>phases.push(e.phase)});
assert.ok(phases.includes("junction-graft"));
assert.equal(preview.volumeMeshGenerated,false);
if (overlap) assert.ok(Math.abs(preview.regions.find(r=>r.id==="polymer")!.volumeMm3-.456)<1e-7);
const generated = await engine.generateCase(spec, { skipCalibration: true, strictMesh: true, caseKey: randomUUID() });
const evidence = JSON.parse(await readFile(join(generated.caseDir, ".thermal/cad-material-mesh.json"), "utf8"));
assert.equal(evidence.junctionGrafts.length, 1); assert.equal(evidence.junctionGrafts[0].boundarySamples, 150);
assert.equal(evidence.junctionGrafts[0].outsideBoundarySamples, 150);
if (overlap) {
	const polymer = evidence.regions.find((row: {region:string}) => row.region === "polymer");
	assert.ok(Math.abs(polymer.originalSourceVolumeMm3-.48)<1e-9);
	assert.ok(Math.abs(polymer.approvedVolumeAdjustmentMm3+.024)<1e-9);
	assert.ok(Math.abs(polymer.sourceVolumeMm3-.456)<1e-9);
}
const report = await engine.mesh(generated.caseDir, undefined, undefined, { strictMesh: true });
assert.ok(report.checkMeshPassed, report.problems.join("\n")); assert.ok(report.materialMeshAcceptance?.passed);
const blocked = structuredClone(repaired.result); blocked.status = "blocked";
const rejectedFile = join(folder, "candidate/blocked.json"); await writeFile(rejectedFile, JSON.stringify(blocked));
const rejected = structuredClone(spec); rejected.mesh.junctionRepairs = [{ receiptFile: "engineering-inputs/junction/candidate/blocked.json", receiptSha256: createHash("sha256").update(await readFile(rejectedFile)).digest("hex") }];
await assert.rejects(engine.previewThermalDomains(rejected), /Only an exact, source-bound junction/);
await assert.rejects(engine.generateCase(rejected, { skipCalibration: true, caseKey: randomUUID() }), /Only an exact, source-bound junction/);
const shifted = structuredClone(repaired.result);
shifted.candidate.originMm[0] += .1; shifted.scope.boundsMm[0] += .1; shifted.scope.boundsMm[3] += .1;
const shiftedMap = JSON.parse(await readFile(join(folder, "candidate/region-map.json"), "utf8")); shiftedMap.originMm[0] += .1;
const shiftedMapPath = join(folder, "candidate/shifted-region-map.json"); await writeFile(shiftedMapPath, JSON.stringify(shiftedMap));
shifted.candidate.regionMap = { path: shiftedMapPath, sha256: createHash("sha256").update(await readFile(shiftedMapPath)).digest("hex") };
const shiftedReceipt = join(folder, "candidate/shifted.json"); await writeFile(shiftedReceipt, JSON.stringify(shifted));
const mismatch = structuredClone(spec); mismatch.mesh.junctionRepairs = [{ receiptFile: "engineering-inputs/junction/candidate/shifted.json", receiptSha256: createHash("sha256").update(await readFile(shiftedReceipt)).digest("hex") }];
await assert.rejects(engine.generateCase(mismatch, { skipCalibration: true, caseKey: randomUUID() }), overlap ? /changes source volume beyond the explicit ideal-contact ownership/ : /Junction seam or positive-gap material mismatch/);
console.log(JSON.stringify({ passed: true, overlap, caseDir: generated.caseDir, cells: report.cells, sourceSha256, receiptSha256 }));
