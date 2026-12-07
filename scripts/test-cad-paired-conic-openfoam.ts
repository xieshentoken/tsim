/** Mesh-only OpenFOAM check of a scoped CAD candidate's original Gmsh mesh. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import type { MeshPlan } from "../src/engine/templates/blockmesh.ts";
import { buildCase } from "../src/engine/templates/case.ts";
import type { MeshInterfaceEvidence } from "../src/engine/types.ts";
import { homeLayout } from "../src/platform/home.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";

const [meshPath, workerResultPath, outputDir, runtimeDir] = process.argv.slice(2);
assert.ok(meshPath && workerResultPath && outputDir && runtimeDir,
	"Usage: test-cad-paired-conic-openfoam.ts mesh.msh worker-result.json new-case-directory ThermalSim-runtime");
const caseDir = resolve(outputDir);
const runtime = findRuntime({ ...homeLayout(caseDir), runtime: resolve(runtimeDir) });
assert.ok(runtime, "The installed OpenFOAM v2512 runtime is required.");
const worker = JSON.parse(readFileSync(workerResultPath, "utf8")) as {
	ok: boolean;
	result: { cells: Record<string, number>; interfaces: [string, string][];
		interfaceFaces: MeshInterfaceEvidence[] };
};
assert.equal(worker.ok, true);
const { cells, interfaces, interfaceFaces } = worker.result;
const names = Object.keys(cells).sort();
assert.deepEqual(names, ["cavity", "inner", "protected"]);
assert.deepEqual(interfaces, [["cavity", "inner"]]);
const plan: MeshPlan = { mesher: "gmshToFoam", mshFile: "fixture.msh", patchTypes: { exterior: "wall" },
	regions: names.map(name => ({ name, kind: "solid", material: name, cells: cells[name], patches: ["exterior"] })),
	interfaces, interfaceFaces, cells: Object.values(cells).reduce((a, b) => a + b, 0) };
const fixtureMaterial = (name: string, wPerMK: number) => ({
	kind: "solid" as const, name, densityKgPerM3: 2000, specificHeatJPerKgK: 900,
	conductivity: { kind: "isotropic" as const, wPerMK }, source: { kind: "measured" as const, method: "Synthetic fixture" },
});
const spec: SimulationSpec = {
	schemaVersion: "0.1", title: "Scoped conic mesh verification", scale: "device",
	runtime: { distribution: "esi", version: "v2512" },
	geometry: { kind: "cad", file: "candidate.step", format: "step", units: "mm", unitsConfirmedByUser: true,
		bodies: names.map(name => ({ cadName: name, id: name, role: "solid", material: name })) },
	materials: { inner: fixtureMaterial("Inner", 15), cavity: fixtureMaterial("Cavity", 25),
		protected: fixtureMaterial("Protected", 2) },
	heatSources: [], boundaries: [], interfaces: [],
	physics: { time: { kind: "steady" }, initialTemperatureC: 25, flowRegime: "laminar",
		gravity: { kind: "off" }, radiation: "none" },
	mesh: { mesher: "gmsh", resolution: "coarse", maxCells: 50_000, boundaryLayers: false },
	outputs: { metrics: [], probes: [] }, assumptions: [],
};
const { files, monitors, maxIterations } = buildCase(spec, plan, { strictMesh: true });
mkdirSync(caseDir);
copyFileSync(meshPath, join(caseDir, "fixture.msh"));
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const sha256 = digest(meshPath);
assert.equal(digest(join(caseDir, "fixture.msh")), sha256);
for (const [file, content] of Object.entries(files)) {
	const path = join(caseDir, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}
mkdirSync(join(caseDir, ".thermal"));
writeFileSync(join(caseDir, ".thermal", "case.json"), JSON.stringify({ spec, plan, monitors, maxIterations }));
const commands: Array<{ command: string; code: number }> = [];
const allow = new Set(["gmshToFoam fixture.msh", "splitMeshRegions -cellZonesOnly -overwrite",
	"checkMesh -allRegions", "checkMesh -allRegions -allTopology -allGeometry"]);
const run: typeof runtime.run = async (command, options) => {
	assert.ok(allow.has(command));
	const result = await runtime.run(command, options);
	commands.push({ command, code: result.code });
	return result;
};
const engine = new LocalEngine({ projectDir: caseDir, runtime: { description: runtime.description, run,
	start() { throw new Error("Solver start is outside this regression."); } },
	localModelBytes: async () => 0, calibrate: false, secondsPerCellIteration: { fluid: 1e-6, solid: 1e-6 } });
const strict = await engine.mesh(caseDir, undefined, undefined, { strictMesh: true });
const ordinaryResult = await run("checkMesh -allRegions", { cwd: caseDir, logFile: join(caseDir, "log.checkMesh.ordinary") });
const ordinaryRegions = ordinaryResult.output.split(/^Mesh stats\s+(\S+)\s*$/m).slice(1);
const ordinary = Object.fromEntries(Array.from({ length: ordinaryRegions.length / 2 }, (_, i) => {
	const [name, report] = ordinaryRegions.slice(2 * i, 2 * i + 2);
	return [name, { cells: Number(report.match(/^\s*cells:\s+(\d+)\s*$/m)?.[1]),
		passed: /^\s*Mesh OK\.\s*$/m.test(report) && !report.includes("***") }];
}));
const result = { inputMeshSha256: sha256, commands, strict, ordinary, runtime: runtime.description };
writeFileSync(join(caseDir, "openfoam-acceptance.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
assert.equal(digest(join(caseDir, "fixture.msh")), sha256);
const version = /^Build {2}: .*OPENFOAM=2512 version=v2512$/m;
assert.match(ordinaryResult.output, version);
assert.match(readFileSync(join(caseDir, "log.checkMesh"), "utf8"), version);
assert.equal(ordinaryResult.code, 0);
assert.deepEqual(ordinary, Object.fromEntries(names.map(name => [name, { cells: cells[name], passed: true }])));
assert.deepEqual(strict.conformalInterfaces, interfaceFaces);
assert.deepEqual(Object.fromEntries(strict.regions.map(region => [region.name, region.cells])), cells);
assert.equal(strict.cells, plan.cells);
assert.equal(strict.checkMeshPassed, true, strict.problems.join("\n"));
