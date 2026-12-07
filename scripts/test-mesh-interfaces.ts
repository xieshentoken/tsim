/** Native mesh checks on isolated analytic solids. No solver is started. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findGeometryWorker } from "../src/engine/cad/worker.ts";
import { verifySplitInterfaces } from "../src/engine/foam/mesh-interfaces.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { findRuntime } from "../src/engine/runtime.ts";
import type { MeshPlan } from "../src/engine/templates/blockmesh.ts";
import type { SimulationSpec } from "../src/spec/schema.ts";
import { ensureHome, homeLayout } from "../src/platform/home.ts";

const projectDir = mkdtempSync(join(tmpdir(), "thermal-mesh-interfaces-"));
try {
	const home = { ...homeLayout(projectDir), runtime: homeLayout(join(import.meta.dirname, "..", ".thermal-home")).runtime };
	const geometry = findGeometryWorker(home);
	const runtime = findRuntime(home);
	if (!geometry || !runtime) {
		console.log("SKIP: Gmsh and OpenFOAM are required");
	} else {
		ensureHome(home);
		await checkRealMesh(geometry, runtime, projectDir);
	}
} finally {
	rmSync(projectDir, { recursive: true, force: true });
}

async function checkRealMesh(
	geometry: NonNullable<ReturnType<typeof findGeometryWorker>>,
	runtime: NonNullable<ReturnType<typeof findRuntime>>,
	projectDir: string,
) {
	const cad = join(projectDir, "cad");
	mkdirSync(cad);
	const workerDir = join(projectDir, ".thermal", "geometry");
	const touch = join(cad, "touch.step");
	const overlap = join(cad, "overlap.step");
	const one = join(cad, "one.step");
	const fixture = `
import os
import sys
sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber("General.Terminal", 0)
try:
    for distance, path in zip((10, 8, None), sys.argv[1:]):
        gmsh.clear()
        gmsh.model.add("fixture")
        gmsh.model.occ.addBox(0, 0, 0, 10, 10, 10)
        if distance is not None:
            gmsh.model.occ.addBox(distance, 0, 0, 10, 10, 10)
        gmsh.model.occ.synchronize()
        gmsh.write(path)
finally:
    gmsh.finalize()
`;
	execFileSync("bash", ["-c", '. "$1"; shift; exec "${GMSH_PYTHON:-python3}" -I -B -c "$@"', "fixture", geometry.envScript, fixture, touch, overlap, one]);
	const bodies = [{ index: 0, region: "left" }, { index: 1, region: "right" }];
	const job = { bodies, patches: [], sizes: { left: 0.004, right: 0.004 }, curvatureElements: 0 };
	await assert.rejects(geometry.mesh({ ...job, file: overlap, msh: join(projectDir, "ambiguous.msh") }, workerDir),
		/ambiguous ownership.*left.*right/);
	const sharedRegion = await geometry.mesh({
		...job, bodies: bodies.map(body => ({ ...body, region: "left" })), file: overlap, msh: join(projectDir, "one-region.msh"),
	}, workerDir);
	assert.deepEqual(Object.keys(sharedRegion.cells), ["left"]);
	assert.deepEqual(sharedRegion.interfaceFaces, []);
	const box = { min: [-0.001, -0.001, -0.001], max: [0.021, 0.011, 0.011] } as const;
	const enclosedJob = {
		...job, enclosure: { min: [...box.min], max: [...box.max] } as { min: [number, number, number]; max: [number, number, number] },
		fluidRegion: "air", sizes: { ...job.sizes, air: 0.004 }, file: touch, msh: join(projectDir, "enclosed.msh"),
	};
	const enclosed = await geometry.mesh(enclosedJob, workerDir);
	assert.deepEqual(Object.keys(enclosed.cells).sort(), ["air", "left", "right"]);
	assert.equal(enclosed.interfaceFaces?.length, 3);
	await assert.rejects(geometry.mesh({
		...enclosedJob, file: one, bodies: bodies.slice(0, 1),
		enclosure: { min: [0, 0, 0], max: [0.01, 0.01, 0.01] }, msh: join(projectDir, "filled.msh"),
	}, workerDir), /no volume for region\(s\) air/);
	console.log("ok  foreign-region overlap is blocked; same-region sources and explicit enclosures retain their intended region mapping");

	const inspected = await geometry.inspect(touch, workerDir);
	const solid = (name: string, wPerMK: number) => ({
		kind: "solid" as const, name, densityKgPerM3: 2600, specificHeatJPerKgK: 900,
		conductivity: { kind: "isotropic" as const, wPerMK }, source: { kind: "measured" as const, method: "Synthetic fixture" },
	});
	const spec: SimulationSpec = {
		schemaVersion: "0.1", title: "Interface check", scale: "device",
		runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: "cad/touch.step", format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: bodies.map(({ index, region }) => ({ cadName: inspected.bodies[index].cadName, id: region, role: "solid", material: region })) },
		materials: { left: solid("Left", 200), right: solid("Right", 2) },
		heatSources: [], boundaries: [], interfaces: [],
		physics: { time: { kind: "steady" }, initialTemperatureC: 25, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none" },
		mesh: { mesher: "gmsh", resolution: "coarse", cellSizeMm: 3, maxCells: 50_000, boundaryLayers: false },
		outputs: { metrics: [], probes: [] }, assumptions: [],
	};
	const engine = new LocalEngine({
		projectDir, runtime: {
			description: runtime.description,
			run: (cmd, opts) => {
				assert.match(cmd, /^(gmshToFoam|splitMeshRegions|checkMesh) /);
				return runtime.run(cmd, opts);
			},
			start() { throw new Error("The solver must stay stopped."); },
		},
		geometry, localModelBytes: async () => 0, calibrate: false,
		secondsPerCellIteration: { fluid: 1e-6, solid: 1e-6 },
	});
	const stages: string[] = [];
	const generated = await engine.generateCase(spec, { onProgress: event => stages.push(event.phase) });
	assert.deepEqual(stages.filter(phase => phase.startsWith("mesh-")), [
		"mesh-plan", "mesh-partition", "mesh-region-mapping", "mesh-interfaces", "mesh-generate", "mesh-conformity", "mesh-write",
	]);
	stages.length = 0;
	const report = await engine.mesh(generated.caseDir, undefined, event => stages.push(event.phase));
	assert.deepEqual(stages, ["mesh-convert", "mesh-region-split", "mesh-check", "mesh-conformity"]);
	assert.equal(report.checkMeshPassed, true, JSON.stringify(report.problems));
	assert.ok(report.conformalInterfaces?.[0].faces);
	assert.deepEqual(report.conformalInterfaces[0].regions, ["left", "right"]);
	const meta = JSON.parse(readFileSync(join(generated.caseDir, ".thermal", "case.json"), "utf8")) as { plan: MeshPlan };
	assert.deepEqual(report.conformalInterfaces, meta.plan.interfaceFaces);
	const n = report.conformalInterfaces[0].faces;
	console.log(`ok  actual Gmsh + OpenFOAM touch case: ${n} shared oriented faces, ${report.cells} cells, checkMesh passed`);

	const address = join(generated.caseDir, "constant", "right", "polyMesh", "faceRegionAddressing");
	const original = readFileSync(address, "utf8");
	writeFileSync(address, original.replace(/(^|\n)(-\d+)(?=\n)/g, (_all, prefix: string, label: string) => `${prefix}${label.slice(1)}`));
	await assert.rejects(verifySplitInterfaces(generated.caseDir, meta.plan), /does not pair the same shared faces/);
	console.log("ok  same face counts with wrong orientations fail verification");
}
