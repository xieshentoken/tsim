/** Real OCC/STEP and OpenFOAM mesh-only regression. Use the already configured runtime environment. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GeometryWorker } from "../src/engine/cad/worker.ts";
import { GeometryWorkerError } from "../src/engine/cad/worker-process.ts";
import { prepareConformalMesh } from "../src/engine/cad/mesh-preparation.ts";
import { LocalEngine } from "../src/engine/local-engine.ts";
import { parseStrictMeshQuality, STRICT_CHECK_MESH } from "../src/engine/foam/mesh-quality.ts";
import { EnvScriptRuntime, type RuntimeAdapter } from "../src/engine/runtime.ts";
import { childEnv, ensureHome, homeLayout } from "../src/platform/home.ts";
import type { CadGeometry, SimulationSpec } from "../src/spec/schema.ts";

const gmshEnv = process.env.THERMAL_GMSH_ENV ?? resolve(import.meta.dirname, "../.thermal-home/runtime/gmsh/gmsh-env.sh");
const foamEnv = process.env.THERMAL_OPENFOAM_ENV;
assert.ok(existsSync(gmshEnv) && foamEnv && existsSync(foamEnv), "Set THERMAL_OPENFOAM_ENV to an installed OpenFOAM environment.");
const gaps = [0, 0.0324, 0.100, 0.201, 0.3638]; // µm
const work = mkdtempSync(join(tmpdir(), "thermal-cad-precision-"));
const project = join(work, "project");
const inspection = join(work, "inspect");
mkdirSync(project);
mkdirSync(inspection);
const home = homeLayout(join(work, "home"));
ensureHome(home);
const env = childEnv(home);
const foam = new EnvScriptRuntime(foamEnv, env);
const commands: string[] = [];
const runtime: RuntimeAdapter = {
	description: foam.description,
	run(command, opts) {
		assert.match(command, /^(gmshToFoam|splitMeshRegions|checkMesh|blockMesh)\b/, "Only mesh utilities may run.");
		commands.push(command);
		return foam.run(command, opts);
	},
	start() { throw new Error("The solver must not start."); },
};
const geometry = new GeometryWorker(gmshEnv, { env });
const createEngine = (projectDir: string) => new LocalEngine({
	projectDir, runtime, geometry, calibrationFile: join(work, "must-not-calibrate.json"), localModelBytes: async () => 0,
});
const engine = createEngine(project);
const fixtureScript = `
import os, sys
sys.path.insert(0, os.environ["GMSH_PYTHON_DIR"])
import gmsh
gmsh.initialize(readConfigFiles=False)
gmsh.option.setNumber("General.Terminal", 0)
gaps_um = [float(v) for v in sys.argv[2:]]
for filename, additional_boxes in [("single", []), ("overlap-2", [81.995]), ("overlap-3", [81.995, 1000]),
                                    ("separated", [84])] + [(f"gap-{i}", [82 + gap / 1000]) for i, gap in enumerate(gaps_um)]:
    gmsh.model.add(filename)
    for x in [62] + additional_boxes:
        gmsh.model.occ.addBox(x, 40, 230, 20, 20, 20)
    gmsh.model.occ.synchronize()
    gmsh.write(os.path.join(sys.argv[1], filename + ".step"))
gmsh.finalize()
`;
const solid = (name: string, wPerMK: number) => ({ kind: "solid" as const, name, densityKgPerM3: 2700,
	specificHeatJPerKgK: 900, conductivity: { kind: "isotropic" as const, wPerMK }, source: { kind: "library" as const, libraryId: name } });
const inventory = (name: string) => geometry.inspect(join(project, name + ".step"), inspection);
async function makeSpec(name: string, mesher: "gmsh" | "rectilinear", contact = false): Promise<SimulationSpec & { geometry: CadGeometry }> {
	const cad = await inventory(name);
	assert.equal(cad.overlapCheck?.complete, true);
	assert.deepEqual(cad.overlaps, []);
	const bodies = cad.bodies.toSorted((a, b) => a.minMm[0] - b.minMm[0]);
	return { schemaVersion: "0.1", title: name, scale: "device", runtime: { distribution: "esi", version: "v2512" },
		geometry: { kind: "cad", file: name + ".step", format: "step", units: "mm", unitsConfirmedByUser: true,
			bodies: bodies.map((body, index) => ({ cadName: body.cadName, id: index ? "right" : "left", role: "solid", material: index ? "pc" : "al" })) },
		materials: { al: solid("Aluminium", 205), pc: solid("Polycarbonate", 0.2) },
		heatSources: [{ id: "power", body: "left", powerW: 1 }],
		boundaries: [{ id: "sink", where: { kind: "bodyFace", body: bodies.length === 1 ? "left" : "right", side: "xMax" }, condition: { kind: "fixedTemperature", temperatureC: 25 } }],
		interfaces: contact ? [{ between: ["left", "right"], resistance: { kind: "perfectContact" } }] : [],
		physics: { time: { kind: "steady" }, flowRegime: "laminar", gravity: { kind: "off" }, radiation: "none", initialTemperatureC: 25 },
		mesh: { mesher, resolution: "medium", cellSizeMm: 5, maxCells: 20_000, boundaryLayers: false },
		outputs: { metrics: ["maxTemperature"], probes: [] }, assumptions: [] };
}

function xCoordinates(caseDir: string, region: string): number[] {
	const raw = readFileSync(join(caseDir, "constant", region, "polyMesh", "points"), "utf8");
	const coordinates = [...raw.matchAll(/^\s*\(([0-9.e+-]+) [0-9.e+-]+ [0-9.e+-]+\)\s*$/gim)].map(match => Number(match[1]));
	assert.ok(coordinates.length > 0 && coordinates.every(Number.isFinite), `No usable point coordinates in ${region}.`);
	return coordinates;
}

/** Independently compare faces and oriented tetrahedron volumes in the exported SI mesh. */
function meshTopology(caseDir: string) {
	const mesh = readFileSync(join(caseDir, "mesh.msh"), "utf8");
	const section = (name: string) => {
		const lines = mesh.split(`$${name}\n`)[1].split(`$End${name}\n`)[0].trim().split("\n");
		const count = Number(lines.shift());
		assert.equal(lines.length, count);
		return lines;
	};
	const nodes = new Map(section("Nodes").map(line => {
		const [tag, ...point] = line.trim().split(/\s+/);
		assert.equal(point.length, 3);
		return [Number(tag), point.join(" ")] as const;
	}));
	const faceKey = (tags: number[]) => tags.map(tag => {
		const point = nodes.get(tag);
		assert.ok(point);
		return point;
	}).sort().join("|");
	const patches: string[] = [];
	const faces = new Map<string, number>();
	const volumeByRegion = new Map<number, number>();
	for (const line of section("Elements")) {
		const [, type, tagCount, physical, geometric] = line.trim().split(/\s+/).map(Number);
		const vertices = line.trim().split(/\s+/).slice(tagCount + 3).map(Number);
		if (type === 2) patches.push(`${physical}:${geometric}:${faceKey(vertices)}`);
		if (type !== 4) continue;
		const points = vertices.map(n => nodes.get(n)!.split(" ").map(Number));
		const [a, b, c] = points.slice(1).map(p => p.map((v, d) => v - points[0][d]));
		const determinant = a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
		assert.ok(Number.isFinite(determinant) && determinant > 0, `Nonpositive signed tetrahedron volume in ${line}`);
		volumeByRegion.set(physical, (volumeByRegion.get(physical) ?? 0) + determinant / 6);
		for (let face = 0; face < 4; face++) {
			const key = `${physical}:${faceKey(vertices.filter((_, i) => i !== face))}`;
			const count = (faces.get(key) ?? 0) + 1;
			assert.ok(count <= 2, "Non-manifold face inside a material");
			faces.set(key, count);
		}
	}
	return { points: new Set(nodes.values()), patches: patches.sort(),
		regionBoundary: [...faces].flatMap(([face, degree]) => degree === 1 ? [face] : []).sort(), volumeByRegion };
}

try {
	execFileSync("bash", ["-c", '. "$1"; shift; exec "$GMSH_PYTHON" -I -B -c "$@"', "fixture", gmshEnv, fixtureScript, project, ...gaps.map(String)], { env, stdio: "pipe" });
	for (const name of ["overlap-2", "overlap-3"]) {
		const inspected = await inventory(name);
		assert.deepEqual(inspected.overlapCheck, { complete: true, testedPairs: 1, candidatePairs: 1 });
		assert.equal(inspected.bodies.length, name === "overlap-2" ? 2 : 3);
		assert.equal(inspected.overlaps.length, 1);
		assert.ok(Math.abs(inspected.overlaps[0].volumeMm3 - 2) < 1e-8);
		console.log(`PASS ${name}: ${inspected.overlaps[0].volumeMm3} mm³ through OCC Common`);
	}
	const contact = await inventory("gap-0");
	assert.deepEqual(contact.overlapCheck, { complete: true, testedPairs: 1, candidatePairs: 1 });
	assert.deepEqual(contact.overlaps, []);

	for (const [i, nominal] of gaps.entries()) {
		const spec = await makeSpec(`gap-${i}`, "gmsh", nominal === 0);
		const { caseDir } = await engine.generateCase(spec, { skipCalibration: true });
		assert.match(readFileSync(join(caseDir, "system/controlDict"), "utf8"), /\bwritePrecision\s+10;/);
		const mesh = await engine.mesh(caseDir, undefined, undefined, { strictMesh: true });
		const left = xCoordinates(caseDir, "left"), right = xCoordinates(caseDir, "right");
		const gap = (Math.min(...right) - Math.max(...left)) * 1e6;
		assert.ok(Math.abs(Math.min(...left) - 0.062) < 1e-10 && Math.abs(Math.max(...right) - (0.102 + nominal / 1e6)) < 1e-10,
			"Single mm-to-m conversion must keep absolute SI coordinates.");
		assert.ok(Math.abs(gap - nominal) < 1e-4, `OpenFOAM gap: expected ${nominal} µm, got ${gap} µm`);
		assert.ok(mesh.conformalInterfaces);
		if (nominal > 0) assert.deepEqual(mesh.conformalInterfaces, []);
		else assert.ok(mesh.conformalInterfaces.some(item => item.faces > 0 && item.regions.includes("left") && item.regions.includes("right")));
		const boundary = readFileSync(join(caseDir, "constant/right/polyMesh/boundary"), "utf8");
		assert.match(boundary, /\bsink\b/);
		assert.equal(mesh.quality?.mode, "strict");
		assert.equal(mesh.quality.exitCode, 0);
		if (i === 1) {
			const basic = await runtime.run("checkMesh -allRegions", { cwd: caseDir });
			assert.equal(basic.code, 0);
			assert.equal((basic.output.match(/^\s*Mesh OK\./gm) ?? []).length, 2);
			assert.equal(parseStrictMeshQuality(basic, ["left", "right"]).passed, false);
			assert.equal(mesh.checkMeshPassed, false);
			assert.equal(mesh.quality.passed, false);
			assert.ok(mesh.quality.regions.every(region => region.status === "failed" && (region.failedChecks ?? 0) > 0));
			assert.ok(mesh.quality.regions.some(region => region.findings.some(line => /small determinant/.test(line))), JSON.stringify(mesh.quality));
		}
		const prepared = await prepareConformalMesh(project, spec, createEngine,
			{ strictMesh: true, ...(nominal ? { separatedRegions: ["left", "right"] } : {}) });
		assert.equal(prepared.status, "mesh_verified", JSON.stringify(prepared));
		assert.equal(prepared.mesh?.quality?.passed, true);
		assert.ok(prepared.mesh.cells > mesh.cells);
		assert.deepEqual(prepared.mesh.conformalInterfaces, mesh.conformalInterfaces);
		const strictDir = join(project, prepared.caseDir!);
		assert.match(readFileSync(join(strictDir, "system/controlDict"), "utf8"), /\bwritePrecision\s+17;/);
		const actual = meshTopology(strictDir), baseline = meshTopology(caseDir);
		const sourceX = new Set([...actual.points].map(point => Number(point.split(" ")[0])));
		const strictX = [...xCoordinates(strictDir, "left"), ...xCoordinates(strictDir, "right")];
		assert.ok(strictX.every(value => sourceX.has(value)), "OpenFOAM mesh writers must round-trip the transported STEP coordinates.");
		assert.ok([...baseline.points].every(point => actual.points.has(point)), "Original node coordinates must stay in place");
		assert.deepEqual(actual.patches, baseline.patches, "Existing physical patch triangles must stay in place");
		assert.deepEqual(actual.regionBoundary, baseline.regionBoundary, "Exterior and interface triangles must stay in place by material");
		assert.deepEqual([...actual.volumeByRegion.keys()].sort(), [...baseline.volumeByRegion.keys()].sort());
		for (const [region, volume] of baseline.volumeByRegion)
			assert.ok(Math.abs(actual.volumeByRegion.get(region)! - volume) <= 1e-10 * volume, "Material volume must be conserved");
		const strictGap = (Math.min(...xCoordinates(strictDir, "right")) - Math.max(...xCoordinates(strictDir, "left"))) * 1e6;
		assert.ok(Math.abs(strictGap - nominal) < 1e-4);
		console.log(`PASS gap ${nominal} µm → ${strictGap.toPrecision(8)} µm with ${prepared.mesh.conformalInterfaces!.reduce((n, item) => n + item.faces, 0)} shared faces and strict quality pass`);
	}

	const limitedJob = {
		file: join(project, "gap-0.step"),
		bodies: contact.bodies.map((body, i) => ({ index: body.index, region: i === 0 ? "left" : "right" })),
		patches: [], sizes: { left: 0.005, right: 0.005 }, curvatureElements: 30,
		msh: join(work, "limited.msh"),
	};
	const ordinary = await geometry.mesh({ ...limitedJob, msh: join(work, "ordinary.msh") }, inspection);
	const baselineCells = Object.values(ordinary.cells).reduce((sum, n) => sum + n, 0);
	await assert.rejects(geometry.mesh({ ...limitedJob, strictMesh: { maxCells: baselineCells } }, inspection),
		(error: unknown) => error instanceof GeometryWorkerError && error.code === "resource" && error.phase === "strict-mesh-cell-limit");
	assert.equal(existsSync(limitedJob.msh), false);
	const controller = new AbortController();
	await assert.rejects(geometry.mesh({ ...limitedJob, strictMesh: { maxCells: 20_000 } }, inspection, {
		signal: controller.signal, onProgress(event) { if (event.phase === "mesh-refine-boundary") controller.abort(); },
	}), (error: unknown) => error instanceof GeometryWorkerError && error.code === "aborted");
	assert.equal(existsSync(limitedJob.msh), false);
	assert.ok(!readdirSync(work).some(name => name.startsWith("limited.msh.")));
	console.log("PASS actual maxCells and cancellation block delivery of the strict mesh");

	const enclosed = await geometry.mesh({
		file: join(project, "gap-0.step"),
		bodies: [{ index: contact.bodies.find(b => b.minMm[0] < 80)!.index, region: "solid" }],
		enclosure: { min: [0.059, 0.037, 0.23], max: [0.085, 0.063, 0.253] },
		ports: [{ name: "port", center: [0.075, 0.05], diameter: 0.004 }],
		fluidRegion: "fluid",
		patches: [
			{ name: "solidFloor", kind: "bodyFace", body: "solid", side: "zMin" },
			{ name: "fluidFloor", kind: "domainFace", side: "zMin" },
			{ name: "fluidLidPort", kind: "port", port: "port", center: [0.075, 0.05], radius: 0.002 },
			{ name: "fluidLid", kind: "domainFace", side: "zMax" },
		], sizes: { solid: 0.005, fluid: 0.003 }, minSize: 0.001, curvatureElements: 12, msh: join(work, "enclosure.msh"),
	}, inspection);
	assert.deepEqual(enclosed.patches.solidFloor, ["solid"]);
	assert.deepEqual(enclosed.patches.fluidFloor, ["fluid"]);
	assert.deepEqual(enclosed.patches.fluidLidPort, ["fluid"]);
	assert.deepEqual(enclosed.patches.fluidLid, ["fluid"]);
	assert.ok(enclosed.interfaceFaces?.some(i => i.faces > 0));
	console.log("PASS native-mm enclosure, body/domain planes and imprinted port rules");

	const hex = await makeSpec("gap-0", "rectilinear", true);
	const touching = await prepareConformalMesh(project, hex, createEngine, { strictMesh: true });
	assert.equal(touching.status, "mesh_verified", JSON.stringify(touching));
	assert.ok(touching.mesh?.quality?.passed);
	assert.ok(touching.mesh.conformalInterfaces?.some(item => item.faces > 0));
	const strictCaseLog = readFileSync(join(project, touching.caseDir!, "log.checkMesh"), "utf8");
	assert.equal(parseStrictMeshQuality({ code: 0, output: strictCaseLog.replace(/\nEnd\s*$/, "") }, ["left", "right"]).passed, false);
	assert.equal(parseStrictMeshQuality({ code: 0, output: strictCaseLog }, ["left", "missing"]).passed, false);
	assert.equal(parseStrictMeshQuality({ code: 1, output: strictCaseLog }, ["left", "right"]).passed, false);

	const separated = await makeSpec("separated", "rectilinear");
	const withProof = await prepareConformalMesh(project, separated, createEngine, { strictMesh: true, separatedRegions: ["right", "left"] });
	assert.equal(withProof.status, "mesh_verified", JSON.stringify(withProof));
	assert.deepEqual(withProof.separationEvidence, { regions: ["left", "right"], sharedFaces: 0 });
	assert.ok(withProof.mesh?.quality?.passed);
	assert.deepEqual(withProof.mesh.conformalInterfaces, []);
	const undeclared = await prepareConformalMesh(project, separated, createEngine, { strictMesh: true });
	assert.equal(undeclared.status, "mesh_failed");
	assert.match(undeclared.problems.join(" "), /No verified shared faces/);
	const wrongCoverage = await prepareConformalMesh(project, separated, createEngine, { strictMesh: true, separatedRegions: ["right", "typo"] });
	assert.equal(wrongCoverage.status, "mesh_failed");
	assert.match(wrongCoverage.problems.join(" "), /does not cover exactly/);
	console.log("PASS real extended hex checks and shared-face verification; zero shared faces need an exact, explicit all-separated declaration");

	const single = await makeSpec("single", "rectilinear");
	const oneRegion = await prepareConformalMesh(project, single, createEngine, { strictMesh: true, separatedRegions: ["left"] });
	assert.equal(oneRegion.status, "mesh_verified", JSON.stringify(oneRegion));
	assert.deepEqual(oneRegion.mesh?.quality?.regions.map(region => [region.name, region.status]), [["left", "passed"]]);
	assert.deepEqual(oneRegion.mesh?.conformalInterfaces, []);
	assert.deepEqual(oneRegion.separationEvidence, { regions: ["left"], sharedFaces: 0 });
	const missingDeclaration = await prepareConformalMesh(project, single, createEngine, { strictMesh: true });
	assert.equal(missingDeclaration.status, "mesh_failed");
	assert.equal(missingDeclaration.separationEvidence, undefined);
	assert.match(missingDeclaration.problems.join(" "), /No verified shared faces/);
	await assert.rejects(prepareConformalMesh(project, single, createEngine, { strictMesh: true, separatedRegions: [] }), /at least one distinct region name/);
	console.log("PASS one checked hex region accepts an explicit zero-contact declaration");

	assert.ok(commands.includes(STRICT_CHECK_MESH));
	assert.equal(existsSync(join(work, "must-not-calibrate.json")), false);
} finally {
	if (process.env.THERMAL_KEEP_TEST_MESH === "1") console.log(`Evidence: ${work}`);
	else rmSync(work, { recursive: true, force: true });
}
