/** Real source CAD -> local shared-surface remesh -> native strict acceptance. Mesh utilities only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { inspectedSource } from "../src/engine/cad/inspection-cache.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import { assessMaterialMesh, type CadMaterialMesh, type MaterialMeshAcceptance } from "../src/engine/cad/material-mesh-acceptance.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { validateSpec } from "../src/spec/validate.ts";
import { appCadEnvironment } from "../src/engine/cad/runtime.ts";
import { buildSolverExport } from "../src/engine/export/solver-case.ts";

const root = resolve(import.meta.dirname, ".."), runtimeRoot = process.env.THERMAL_HOME ?? join(root, ".thermal-home");
const work = realpathSync(mkdtempSync(join(tmpdir(), "thermal-cad-boundary-remesh-")));
const home = homeLayout(join(work, "home")); ensureHome(home); symlinkSync(join(runtimeRoot, "runtime"), home.runtime);
const project = join(work, "project"); mkdirSync(project);
const source = join(project, "fixture.step"), gmshEnv = join(home.runtime, "gmsh/gmsh-env.sh");
execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv, `
import sys,os
sys.path.insert(0,os.environ['GMSH_PYTHON_DIR'])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber('General.Terminal',0)
gmsh.model.add('touch-and-positive-gap')
for x in [0,4,8.05]: gmsh.model.occ.addBox(x,0,0,4,4,4)
gmsh.model.occ.synchronize()
gmsh.write(sys.argv[1])
gmsh.finalize()
`, source], { env: childEnv(home), stdio: "pipe" });
const worker = new GeometryWorker(gmshEnv, { env: appCadEnvironment(home,childEnv(home)), script: join(root, "src/engine/cad/worker.py") });
const inventory = await worker.inspect(source, join(work, "inspect"));
const sourceSha256 = (await inspectedSource(source)).sha256;
const native = findRuntime(home); assert.ok(native, "Install the native OpenFOAM runtime.");
const commands: string[] = [];
const runtime: RuntimeAdapter = { description: native.description, run(command, opts) {
	assert.ok(/^(gmshToFoam|splitMeshRegions|checkMesh)\b/.test(command)||command==="wmake"||command.includes("/nativeMaterialPoints' -regions")); commands.push(command); return native.run(command, opts);
}, start() { throw new Error("A CAD remesh test must not start a solver."); } };
const engine = new LocalEngine({ projectDir: project, runtime, geometry: worker, calibrationFile: join(work, "no-calibration.json"), localModelBytes: async () => 0 });
const spec: SimulationSpec = { schemaVersion: "0.1", title: "CAD touch and gap remesh", scale: "device", runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "fixture.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: inventory.bodies.map((body, i) => ({ id: `part${i}`, cadName: body.cadName, role: "solid", material: "al" })) },
	materials: { al: { kind: "solid", name: "Aluminium", densityKgPerM3: 2700, specificHeatJPerKgK: 900,
		conductivity: { kind: "isotropic", wPerMK: 200 }, source: { kind: "library", libraryId: "al6063" } } },
	heatSources: [], interfaces: [{ between: ["part0", "part1"], resistance: { kind: "perfectContact" } }],
	boundaries: [{ id: "hot", where: { kind: "bodyFace", body: "part0", side: "xMin" }, condition: { kind: "fixedTemperature", temperatureC: 50 } }],
	physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
	mesh: { mesher: "gmsh", resolution: "coarse", cellSizeMm: 1.2, maxCells: 100000, boundaryLayers: false,
		cadBoundaryRefinement: { sourceSha256, scopes: [{ regions: ["part0", "part1"], min: [.0035, 0, 0], max: [.0045, .002, .002], size: .0003, thickness: .002 }],
			acceptance: { volumeRelativeTolerance: .001, interfaceAreaRelativeTolerance: .001 } } },
	outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
assert.deepEqual(validateSpec(spec).filter(issue => issue.level === "error"), []);
const invalid = structuredClone(spec); invalid.mesh.cadBoundaryRefinement!.scopes[0].max[0] = 0;
assert.ok(validateSpec(invalid).some(issue => issue.path.includes("cadBoundaryRefinement")));
const wrong = structuredClone(spec); wrong.mesh.cadBoundaryRefinement!.sourceSha256 = "0".repeat(64);
await assert.rejects(engine.generateCase(wrong, { skipCalibration: true, caseKey: randomUUID() }), /frozen current STEP/);
const { caseDir } = await engine.generateCase(spec, { skipCalibration: true, caseKey: randomUUID() });
const baseline = structuredClone(spec); delete baseline.mesh.cadBoundaryRefinement;
const baselineCase = await engine.generateCase(baseline, { skipCalibration: true, strictMesh: true, caseKey: randomUUID() });
const baselineMeta = JSON.parse(readFileSync(join(baselineCase.caseDir, ".thermal/case.json"), "utf8"));
const refinedMeta = JSON.parse(readFileSync(join(caseDir, ".thermal/case.json"), "utf8"));
assert.ok(refinedMeta.plan.cells > baselineMeta.plan.cells, "local CAD sizing must generate additional real mesh cells");
const steep = structuredClone(spec); steep.mesh.cadBoundaryRefinement!.scopes[0].thickness = .0002;
const steepCase = await engine.generateCase(steep, { skipCalibration: true, caseKey: randomUUID() });
const steepEvidence = JSON.parse(readFileSync(join(steepCase.caseDir, ".thermal/cad-material-mesh.json"), "utf8"));
assert.equal(steepEvidence.refinement[0].transitionMm, .2, "retain the requested continuous transition even when its slope exceeds one");
assert.ok(steepEvidence.refinement[0].sizeGrowthPerDistance > 1);
const evidence = JSON.parse(readFileSync(join(caseDir, ".thermal/cad-material-mesh.json"), "utf8")) as CadMaterialMesh;
assert.equal(evidence.method, "cad-shared-surface-tetrahedra");
assert.deepEqual(evidence.regions.flatMap(row => row.sourceBodyIndices).sort(), [0, 1, 2]);
assert.ok(evidence.regions.every(row => Math.abs(row.meshVolumeMm3 - 64) < 1e-7));
assert.equal(evidence.interfaces.length, 1, "the positive gap must not become a direct material contact");
assert.deepEqual(evidence.interfaces[0].regions, ["part0", "part1"]);
assert.ok(Math.abs(evidence.interfaces[0].meshAreaMm2 - 16) < 1e-7);
await assert.rejects(engine.startRun(caseDir), /no readable strict material acceptance receipt/);
assert.ok((await buildSolverExport({ projectDir: project, caseDir, start: "fresh" })).findings.some(row => row.level === "error"));
const report = await engine.mesh(caseDir, undefined, undefined, { strictMesh: true });
assert.equal(report.checkMeshPassed, true, report.problems.join("\n"));
assert.ok(report.materialMeshAcceptance?.passed);
assert.ok(report.materialOwnership?.passed);assert.equal(report.materialOwnership?.coverage.omittedCellCentres,0);assert.equal(report.materialOwnership?.coverage.checkedCellCentres,report.cells);
assert.ok(report.quality?.regions.every(region => region.status === "passed"));
const receipt = JSON.parse(readFileSync(join(caseDir, ".thermal/material-mesh-acceptance.json"), "utf8")) as MaterialMeshAcceptance;
assert.equal(receipt.sourceSha256, sourceSha256); assert.match(receipt.nativeMeshSha256, /^[a-f0-9]{64}$/);
assert.deepEqual((await buildSolverExport({ projectDir: project, caseDir, start: "fresh" })).findings.filter(row => row.level === "error"), []);
const changed = structuredClone(evidence); changed.regions[0].meshVolumeMm3 *= .95;
assert.equal(assessMaterialMesh(spec, changed, report.quality, receipt.nativeMeshSha256, evidence.mshSha256).passed, false);
const changedArea = structuredClone(evidence); changedArea.interfaces[0].meshAreaMm2 *= .95;
assert.equal(assessMaterialMesh(spec, changedArea, report.quality, receipt.nativeMeshSha256, evidence.mshSha256).passed, false);
appendFileSync(join(caseDir, "constant/part0/polyMesh/points"), "\n");
await assert.rejects(engine.startRun(caseDir), /needs current source, volume, contact-area and strict acceptance/);
assert.ok((await buildSolverExport({ projectDir: project, caseDir, start: "fresh" })).findings.some(row => row.level === "error" && row.message.includes("strict acceptance")));
assert.ok(commands.some(command => command.includes("-allTopology -allGeometry")));
assert.equal((await inspectedSource(source)).sha256, sourceSha256);
console.log(JSON.stringify({ passed: true, caseDir, cells: report.cells, regions: report.regions.length, sourceSha256, maxRelativeVolumeError: receipt.maxRelativeVolumeError, maxRelativeInterfaceAreaError: receipt.maxRelativeInterfaceAreaError }));
